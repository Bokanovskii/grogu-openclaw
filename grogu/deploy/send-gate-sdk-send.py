#!/usr/bin/env python3
"""Compare matched warm-lane Sends using request-bound SQLite timing spans."""

import argparse
import json
import math
import re
import sqlite3
import sys
from contextlib import closing
from pathlib import Path


METRIC = "Send → nativeSdk.sdkSendStartMs"
DERIVED_METRIC = "Send to model call start (derived)"
TURN_TIMING = re.compile(r"^\d+ \[protected-turn-timing\] (.+)$")
ROUNDING_MS = 3
GUEST_ROUNDING_MS = 5
MAX_SDK_INCREASE_MS = 150
MAX_TRANSIT_INCREASE_MS = 150
MAX_FRAME_NS = 5_000_000_000
UUID = r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
HOST_RECEIPT = re.compile(
    rf"GROGU_SEND_TRANSIT_HOST:({UUID}):({UUID}):({UUID}):([0-9]{{1,10}}):([0-9]{{1,10}})"
)
GUEST_RECEIPT = re.compile(
    rf"Guest diagnostic: GROGU_SEND_TRANSIT_GUEST:({UUID}):({UUID}):([0-9]{{1,10}})"
)
GROUPS = {"fresh", "reopened", "fresh-after-reopen"}
CONTEXT_BY_MODEL = {"gpt-6-luna": 272000, "claude-haiku-5.5": 100000}
MEASURED_CYCLES = 20


def milliseconds(value):
    return type(value) in (float, int) and math.isfinite(value) and value >= 0


def sdk_send(row, trace, spans):
    if (trace["outcome"] != "complete" or row.get("terminal") != "done"
            or row.get("warmHttp") != 204 or row.get("sendHttp") != 200):
        return "incomplete-send", None
    rpc = spans.get("send_to_sdk_rpc")
    if not rpc:
        return "missing-sdk-send-boundary", None
    if rpc["provider"] != "github-copilot" or rpc["model"] != row["model"]:
        return "missing-or-mismatched-sdk-model", None
    first_token = row.get("firstTokenMs")
    sdk_rpc = rpc["duration_ms"]
    if not all(milliseconds(value) for value in (first_token, sdk_rpc, trace["duration_ms"])):
        return "missing-sdk-send-boundary", None
    if sdk_rpc > trace["duration_ms"] or sdk_rpc > first_token + ROUNDING_MS:
        return "sdk-send-outside-turn", None
    return None, sdk_rpc


def quantile(values, q):
    return values[math.ceil(len(values) * q) - 1] if values else None


def transit_bounds(logs, request_ids):
    hosts, guests = {}, {}
    for row in logs:
        message = row.get("eventMessage", "")
        host = HOST_RECEIPT.fullmatch(message)
        if host:
            boot, exchange, request_id, frame_mark, ready_rtt = host.groups()
            if request_id in request_ids:
                hosts.setdefault(request_id, []).append((boot, exchange, int(frame_mark), int(ready_rtt)))
        guest = GUEST_RECEIPT.fullmatch(message)
        if guest:
            boot, exchange, received = guest.groups()
            guests.setdefault((boot, exchange), []).append(int(received))
    bounds = {}
    for request_id, attempts in hosts.items():
        if len(attempts) != 1:
            continue
        boot, exchange, frame_mark, ready_rtt = attempts[0]
        observations = guests.get((boot, exchange), [])
        if len(observations) != 1 or not 0 < ready_rtt <= frame_mark < MAX_FRAME_NS:
            continue
        elapsed = observations[0]
        if not 0 < elapsed < MAX_FRAME_NS:
            continue
        # The guest's ready-send mark falls somewhere within the host's ready round trip.
        # Both intervals use monotonic clocks. Allow the boot contract's 100 ppm guest drift.
        drift = (elapsed + 9998) // 9999
        lower = elapsed - frame_mark - drift
        upper = elapsed - frame_mark + ready_rtt + drift
        if upper >= 0:
            bounds[request_id] = (boot, (max(0, lower) / 1e6, upper / 1e6))
    return bounds


def derived_start(row, timing, trace):
    sdk = timing.get("nativeSdk", {})
    if (not trace or trace["outcome"] != "complete" or timing.get("outcome") != "complete"
            or row.get("terminal") != "done" or row.get("warmHttp") != 204
            or row.get("sendHttp") != 200
            or timing.get("nativeSdkModel") != {"provider": "github-copilot", "model": row["model"]}
            or sdk.get("status") not in {"recorded", "boundaries"}):
        return "missing-or-inconsistent-sdk-timing", None, None
    if (type(timing.get("modelRequests")) is not int or timing["modelRequests"] != 1
            or row.get("toolOrFallback") is not False or timing.get("toolCalls", 0) != 0
            or "toolStarted" in timing.get("marks", {})
            or timing.get("nativeGithubSearchStartupTimeouts")
            or timing.get("nativeFirstRequestStartedWsFallback")):
        return "not-a-single-tool-free-model-call", None, None
    ttft = timing.get("modelFirstOutputMs")
    client_output = row.get("firstTokenMs")
    host_output = timing.get("firstProviderOutputMs")
    worker_send, sdk_send_start, worker_output = (
        sdk.get(field) for field in ("sendMs", "sdkSendStartMs", "firstPublicDeltaMs")
    )
    if not all(milliseconds(value) for value in (
        ttft, client_output, host_output, worker_send, sdk_send_start, worker_output,
    )):
        return "missing-model-first-output-timing", None, None
    client_start = client_output - ttft
    if client_start < 0:
        return "client-output-precedes-model-ttft", None, None
    if sdk_send_start < worker_send or worker_output - ttft < sdk_send_start - GUEST_ROUNDING_MS:
        return "derived-model-start-precedes-sdk-send", None, None
    # The host output mark is relative to admission; it is not the client score.
    return None, client_start, host_output - ttft


def collect(rows, database, worker_logs, host_timings=None):
    starts = [row for row in rows if row.get("start") is True]
    if len(starts) != 1 or sum(row.get("done") is True for row in rows) != 1 or any(
        "failure" in row or "cleanupFailed" in row for row in rows
    ):
        raise ValueError("Expected one completed probe with no fixture or cleanup failure.")
    if starts[0].get("target") != "lane" or starts[0].get("selections") != {
        model: {"model": model, "thinking": "medium", "contextSize": size}
        for model, size in CONTEXT_BY_MODEL.items()
    }:
        raise ValueError("Expected a loopback lane probe with the fixed model settings.")
    sends = [row for row in rows if "sendEpochMs" in row]
    if not sends or any(not re.fullmatch(UUID, row["requestId"]) for row in sends) or len(
        {row["requestId"] for row in sends}
    ) != len(sends):
        raise ValueError("Expected distinct Send requests")
    expected_slots = sorted(
        (model, group, cycle, cycle == 0) for model in CONTEXT_BY_MODEL for group in GROUPS
        for cycle in range(1 + MEASURED_CYCLES)
    )
    if sorted((row["model"], row["group"], row["cycle"], row["warmup"]) for row in sends) != expected_slots:
        raise ValueError("Expected one warmup and 20 measured cycles in each of the six Send groups.")

    transit_by_request = transit_bounds(worker_logs, {row["requestId"] for row in sends})
    output = []
    for row in sends:
        traces = database.execute("""
            SELECT trace_id, outcome, ended_at_ms - started_at_ms AS duration_ms
            FROM traces WHERE request_id = ?
        """, (row["requestId"],)).fetchall()
        if len(traces) > 1:
            raise ValueError("Multiple traces for one qualification Send.")
        spans = {}
        if traces:
            for span in database.execute("""
                SELECT kind, provider, model, ended_at_ms - started_at_ms AS duration_ms
                FROM spans WHERE trace_id = ? AND outcome = 'complete' AND kind IN (
                  'send_to_sdk_rpc', 'sdk_rpc_to_provider_dispatch'
                )
            """, (traces[0]["trace_id"],)):
                if span["kind"] in spans:
                    raise ValueError(f"Multiple {span['kind']} spans for one qualification Send.")
                if milliseconds(span["duration_ms"]):
                    spans[span["kind"]] = span
        failure, score = sdk_send(row, traces[0], spans) if traces else ("missing-request-receipt", None)
        dispatch = spans.get("sdk_rpc_to_provider_dispatch")
        if host_timings is not None:
            failure, call_start, host_call_start = derived_start(
                row, host_timings.get(row["requestId"], {}), traces[0] if traces else None)
        boot, transit = transit_by_request.get(row["requestId"], (None, None))
        output.append({
            **{name: row.get(name) for name in (
                "group", "cycle", "warmup", "model", "requestId", "warmHttp",
                "sendHttp", "terminal", "firstTokenMs",
            )},
            "sdkSendStartProxyMs": score,
            "sdkSendStartToHttpDispatchMs": dispatch["duration_ms"] if dispatch else None,
            **({"derivedModelCallStartMs": call_start, "derivedHostModelCallStartMs": host_call_start}
               if host_timings is not None else {}),
            "hostToGuestTransitMs": sum(transit) / 2 if transit else None,
            "hostToGuestTransitBoundsMs": transit,
            "workerBootId": boot,
            **({"attributionFailure": failure} if failure else {}),
            "outcome": traces[0]["outcome"] if traces else None,
        })

    cells = {}
    for row in output:
        if not row["warmup"]:
            cells.setdefault(f'{row["model"]}/{row["group"]}', []).append(row)
    summary = {}
    score_key = "derivedModelCallStartMs" if host_timings is not None else "sdkSendStartProxyMs"
    for cell, measured in sorted(cells.items()):
        scores = sorted(row[score_key] for row in measured if row[score_key] is not None)
        http = sorted(row["sdkSendStartToHttpDispatchMs"] for row in measured
                      if row["sdkSendStartToHttpDispatchMs"] is not None)
        transit = sorted(row["hostToGuestTransitMs"] for row in measured
                         if row["hostToGuestTransitMs"] is not None)
        transit_bounds_ms = [row["hostToGuestTransitBoundsMs"] for row in measured
                             if row["hostToGuestTransitBoundsMs"] is not None]
        summary[cell] = {
            "missing": len(measured) - len(scores),
            "failed": sum(row["terminal"] != "done" for row in measured),
            "n": len(scores),
            "p50Ms": quantile(scores, 0.5),
            "p95Ms": quantile(scores, 0.95),
            "maxMs": quantile(scores, 1),
            "httpDispatchTelemetry": {"n": len(http), "p95Ms": quantile(http, 0.95)},
            "hostToGuestTransit": {
                "missing": len(measured) - len(transit),
                "p95Ms": quantile(transit, 0.95),
                "p95LowerMs": quantile(sorted(low for low, _ in transit_bounds_ms), 0.95),
                "p95UpperMs": quantile(sorted(high for _, high in transit_bounds_ms), 0.95),
            },
        }
        if host_timings is not None:
            host = sorted(row["derivedHostModelCallStartMs"] for row in measured
                          if row["derivedHostModelCallStartMs"] is not None)
            summary[cell]["hostDerivedTelemetry"] = {"n": len(host), "p95Ms": quantile(host, 0.95)}
    boots = sorted({row["workerBootId"] for row in output if row["workerBootId"]})
    return {"metric": DERIVED_METRIC if host_timings is not None else METRIC,
            "summary": summary, "rows": output, "workerBootIds": boots}


def read_arm(rows, database, sdk_package, worker_log, lane_evidence, paired=None):
    package = json.loads(sdk_package.read_text())
    version = package.get("version")
    if package.get("name") != "@microsoft/copilot-sdk" or not isinstance(version, str) or not version:
        raise ValueError(f"{sdk_package}: expected the installed Copilot SDK package manifest")
    receipts = [row for row in read_json_lines(lane_evidence) if row.get("kind") == "warm-lane"]
    if len(receipts) != 1:
        raise ValueError(f"{lane_evidence}: expected one completed warm lane receipt")
    receipt = receipts[0]
    media_seal = receipt.get("mediaSeal")
    if (not isinstance(media_seal, str) or re.fullmatch(r"[a-f0-9]{64}", media_seal) is None
            or receipt.get("diskRemoved") is not True or receipt.get("watchdogFailure")
            or {step["name"] for step in receipt["stopped"]} != {"host", "worker", "maintain"}
            or any(step["code"] != 0 for step in receipt["stopped"])):
        raise ValueError(f"{lane_evidence}: warm lane media or cleanup was not confirmed")
    host_timings = None
    if paired is not None:
        expected_seal, timing_path = paired
        if media_seal != expected_seal:
            raise ValueError(f"{lane_evidence}: warm lane used a different seal from its reviewed media")
        host_timings = {}
        with Path(timing_path).open() as lines:
            for line in lines:
                match = TURN_TIMING.match(line)
                if not match:
                    continue
                timing = json.loads(match[1])
                if request := timing.get("requestId"):
                    if request in host_timings:
                        raise ValueError(f"{timing_path}: duplicate timing receipt for {request}")
                    host_timings[request] = timing
    with closing(sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        return collect(
            list(read_json_lines(rows)),
            db,
            read_json_lines(worker_log),
            host_timings,
        ) | {"sdkVersion": version, "mediaSeal": media_seal}


def read_json_lines(path):
    with path.open() as lines:
        yield from (json.loads(line) for line in lines if line.strip())


def compare(baseline, candidate):
    def slots(arm):
        return sorted((row["model"], row["group"], row["cycle"], row["warmup"])
                      for row in arm["rows"])

    if slots(baseline) != slots(candidate) or not baseline["summary"]:
        raise ValueError("Baseline and candidate must have the same measured Sends.")
    if {row["requestId"] for row in baseline["rows"]} & {row["requestId"] for row in candidate["rows"]}:
        raise ValueError("Candidate repeats baseline Send identities.")
    failures = []
    paired = baseline["metric"] == DERIVED_METRIC
    score_key = "derivedModelCallStartMs" if paired else "sdkSendStartProxyMs"
    boundary = "derived model call start" if paired else "SDK Send"
    if baseline["sdkVersion"] != candidate["sdkVersion"]:
        failures.append("Baseline and candidate used different Copilot SDK versions.")
    if not paired and baseline["mediaSeal"] != candidate["mediaSeal"]:
        failures.append("Baseline and candidate used different worker media seals.")
    for label, arm in (("Baseline", baseline), ("Candidate", candidate)):
        if any(row["warmup"] and row[score_key] is None for row in arm["rows"]):
            failures.append(f"{label} warmup lacks a valid {boundary} boundary.")
        if any(row["warmup"] and row["hostToGuestTransitMs"] is None for row in arm["rows"]):
            failures.append(f"{label} warmup lacks a valid host-to-guest transit receipt.")
        if len(arm["workerBootIds"]) > 1:
            failures.append(f"{label} changed worker boots during the probe.")
    if set(baseline["workerBootIds"]) & set(candidate["workerBootIds"]):
        failures.append("Baseline and candidate reused a disposable worker boot.")
    for cell, before in baseline["summary"].items():
        after = candidate["summary"][cell]
        if before["missing"] or after["missing"]:
            failures.append(f"{cell}: missing {boundary} boundary")
        elif after["p95Ms"] - before["p95Ms"] > MAX_SDK_INCREASE_MS:
            failures.append(f"{cell}: {boundary} p95 increased by more than 150 ms")
        before_transit = before["hostToGuestTransit"]
        after_transit = after["hostToGuestTransit"]
        if before_transit["missing"] or after_transit["missing"]:
            failures.append(f"{cell}: host-to-guest transit is unmeasured")
        elif after_transit["p95LowerMs"] - before_transit["p95UpperMs"] > MAX_TRANSIT_INCREASE_MS:
            failures.append(f"{cell}: host-to-guest transit p95 increased by more than 150 ms")
        elif after_transit["p95UpperMs"] - before_transit["p95LowerMs"] > MAX_TRANSIT_INCREASE_MS:
            failures.append(f"{cell}: host-to-guest transit p95 bound does not rule out a 150 ms increase")
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline_rows", type=Path)
    parser.add_argument("baseline_db", type=Path)
    parser.add_argument("candidate_rows", type=Path)
    parser.add_argument("candidate_db", type=Path)
    parser.add_argument("--baseline-sdk-package", type=Path, required=True)
    parser.add_argument("--candidate-sdk-package", type=Path, required=True)
    parser.add_argument("--baseline-worker-log", type=Path, required=True)
    parser.add_argument("--candidate-worker-log", type=Path, required=True)
    parser.add_argument("--baseline-lane-evidence", type=Path, required=True)
    parser.add_argument("--candidate-lane-evidence", type=Path, required=True)
    for label in ("baseline", "candidate"):
        parser.add_argument(f"--{label}-paired-release", nargs=2, metavar=("SEAL", "HOST_TIMING"),
                            help="Reviewed media seal and host timing log for the derived model call start score.")
    args = parser.parse_args()
    if bool(args.baseline_paired_release) != bool(args.candidate_paired_release):
        parser.error("Supply paired-release evidence for both arms or neither.")
    try:
        baseline = read_arm(args.baseline_rows, args.baseline_db, args.baseline_sdk_package,
                            args.baseline_worker_log, args.baseline_lane_evidence,
                            args.baseline_paired_release)
        candidate = read_arm(args.candidate_rows, args.candidate_db, args.candidate_sdk_package,
                             args.candidate_worker_log, args.candidate_lane_evidence,
                             args.candidate_paired_release)
    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError) as error:
        parser.exit(1, f"Warm Send gate rejected: {error}\n")
    failures = compare(baseline, candidate)
    json.dump({"baseline": baseline, "candidate": candidate, "failures": failures}, sys.stdout, indent=1)
    print()
    if failures:
        print("Warm Send gate rejected: " + "; ".join(failures), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
