"""Reduce fixed-pin Alcove smoke receipts into a backend release gate."""

import argparse
import json
import math
import re
from pathlib import Path


MODELS = {"gpt-6-luna": 272000, "claude-haiku-5.5": 100000}
BASELINE_COUNT = 60
SMOKE_COUNT = 6
TAIL_ALLOWANCE_MS = 150
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def records(root, prefix, model):
    for file in sorted(root.glob(f"{prefix}-{model}-*.jsonl")):
        for line in file.read_text(encoding="utf-8").splitlines():
            row = json.loads(line)
            require(isinstance(row, dict), "Expected a JSON object for every receipt.")
            yield row


def valid_id(value):
    return isinstance(value, str) and UUID.fullmatch(value) is not None


def measure(root, cohort, model, count):
    reopened = cohort == "resumed"
    rows = list(records(root, "resumed" if reopened else "fresh", model))
    require(
        not any("failure" in row or row.get("cleanup") == "failed" for row in rows),
        "The run recorded a probe or cleanup failure.",
    )
    samples = [row for row in rows if row.get("cohort") == cohort]
    seeds = [row for row in rows if row.get("seed") is True]
    deleted = [
        row.get("chatId")
        for row in rows
        if row.get("cleanup") == 404 and row.get("deleteStatus") == 200
    ]
    require(len(samples) == len(deleted) == count, f"Expected {count} Sends and {count} deletions.")
    require(len(seeds) == (count if reopened else 0), "Incorrect number of seed Sends.")
    require(all(map(valid_id, deleted)), "Invalid deletion chat ID.")

    settings = {
        "provider": "github-copilot",
        "account": "server",
        "model": model,
        "thinking": "medium",
        "contextSize": MODELS[model],
    }
    requests = set()
    for row in seeds + samples:
        request = row.get("requestId")
        require(valid_id(request) and request not in requests, "Invalid or repeated request ID.")
        requests.add(request)
        require(valid_id(row.get("chatId")), "Invalid chat ID.")
        require(
            row.get("http") == 200
            and row.get("done") is True
            and row.get("exactAnswer") is True
            and row.get("selectedModel") is True
            and row.get("fallback") is False
            and not row.get("error"),
            "A Send did not complete with the expected model and reply.",
        )
        require(row.get("settings") == settings, "Model settings differ from the workload.")
        require(row.get("seed") is True or row.get("typingDelayMs") == 1200, "Warm hint differs.")

    deleted_chats = set(deleted)
    require(
        len(deleted_chats) == count
        and {row["chatId"] for row in samples} == deleted_chats
        and (not reopened or {row["chatId"] for row in seeds} == deleted_chats),
        "Seeds, measured Sends, and DELETE-to-404 receipts do not match.",
    )
    gaps = 0
    if reopened:
        cleanup_at = {
            row["chatId"]: index
            for index, row in enumerate(rows)
            if row.get("cleanup") == 404 and row.get("deleteStatus") == 200
        }
        send_at = {}
        seed_by_chat = {}
        history = {}
        exact = {}
        for index, row in enumerate(rows):
            if row.get("seed") is True or row.get("cohort") == cohort:
                send_at[row["requestId"]] = index
                if row.get("seed") is True:
                    seed_by_chat[row["chatId"]] = row["requestId"]
            if "reopenedHistory" in row:
                witness = row["reopenedHistory"]
                require(isinstance(witness, dict), "Invalid reopened history receipt.")
                chat = witness.get("chatId")
                require(valid_id(chat) and chat not in history, "Invalid or repeated reopened chat.")
                history[chat] = (index, witness)
            if "exactTiming" not in row:
                continue
            timing = row["exactTiming"]
            require(isinstance(timing, dict), "Invalid exact timing receipt.")
            request = timing.get("requestId")
            require(valid_id(request) and request not in exact, "Invalid or repeated timing ID.")
            exact[request] = (index, timing)
        require(exact.keys() == requests, "Missing or unexpected exact timing receipt.")
        require(history.keys() == deleted_chats, "Missing or unexpected reopened history receipt.")
        for row in samples:
            chat = row["chatId"]
            index, witness = history[chat]
            seed = seed_by_chat[chat]
            idle_ms = witness.get("idleMs")
            require(
                witness.get("seedRequestId") == seed
                and type(idle_ms) is int
                and idle_ms >= 125_000
                and send_at[seed] < index < send_at[row["requestId"]],
                "Measured Send did not follow the seeded history check after 125 s idle.",
            )
        for row in seeds + samples:
            index, timing = exact[row["requestId"]]
            require(
                timing.get("chatId") == row["chatId"]
                and valid_id(row.get("runId"))
                and timing.get("runId") == row["runId"]
                and timing.get("model") == model
                and timing.get("cohort") == ("seed" if row.get("seed") else cohort)
                and send_at[row["requestId"]] < index < cleanup_at[row["chatId"]],
                "Exact timing receipt does not match its Send before deletion.",
            )
            require(
                (
                    timing.get("outcome") in ("complete", "failed", "interrupted")
                    and "gap" not in timing
                )
                or (
                    "outcome" not in timing and timing.get("gap") == "exact-timing-unavailable"
                ),
                "Unknown timing outcome or missing explicit timing gap.",
            )
            gaps += timing.get("outcome") != "complete"

    latencies = [row.get("firstDeltaMs") for row in samples]
    require(
        all(type(ms) in (int, float) and 0 <= ms < math.inf for ms in latencies),
        "Missing or invalid first-visible latency.",
    )
    latencies.sort()
    return {
        "p50Ms": latencies[math.ceil(count * 0.5) - 1],
        "p95Ms": latencies[math.ceil(count * 0.95) - 1],
        **({"exactTimingGaps": gaps} if reopened else {}),
    }, requests


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fresh-baseline", required=True, type=Path)
    parser.add_argument("--resumed-baseline", required=True, type=Path)
    parser.add_argument("--candidate", required=True, type=Path)
    args = parser.parse_args()
    results = []
    for cohort, baseline_root in (
        ("fresh-draft", args.fresh_baseline),
        ("resumed", args.resumed_baseline),
    ):
        for model in MODELS:
            result = {"cohort": cohort, "model": model, "passed": False}
            identities = {}
            for name, path, count in (
                ("baseline", baseline_root, BASELINE_COUNT),
                ("candidate", args.candidate, SMOKE_COUNT),
            ):
                try:
                    result[name], identities[name] = measure(path, cohort, model, count)
                except (OSError, UnicodeError, json.JSONDecodeError):
                    result["error"] = f"Could not read {name} receipts."
                    break
                except ValueError as error:
                    result["error"] = f"{name}: {error}"
                    break
            else:
                if identities["baseline"] & identities["candidate"]:
                    result["error"] = "Candidate repeats baseline Send identities."
                else:
                    change = result["candidate"]["p95Ms"] - result["baseline"]["p95Ms"]
                    result.update(p95ChangeMs=change, passed=change <= TAIL_ALLOWANCE_MS)
            results.append(result)
    passed = all(row["passed"] for row in results)
    print(json.dumps({
        "passed": passed,
        "baselineSamplesPerGroup": BASELINE_COUNT,
        "smokeSamplesPerGroup": SMOKE_COUNT,
        "smokeP95IsMaximum": True,
        "p95AllowanceMs": TAIL_ALLOWANCE_MS,
        "results": results,
    }))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
