#!/usr/bin/env python3
"""Join warm-lane Sends to the request-bound SDK Send/continuation RPC landmark."""

import argparse
import json
import math
import re
import sys
from pathlib import Path


METRIC = "Send → nativeSdk.sdkSendStartMs"
TIMING = re.compile(r"^\d+ \[protected-turn-timing\] (.+)$")
HTTP_DISPATCH = "session.timing.model_http_to_response_headers"
ROUNDING_MS = 3


def milliseconds(value):
    return type(value) in (float, int) and math.isfinite(value) and value >= 0


def sdk_send(row, timing):
    marks = timing.get("marks", {})
    sdk = timing.get("nativeSdk", {})
    if timing.get("nativeSdkModel") != {"provider": "github-copilot", "model": row["model"]}:
        return "missing-or-mismatched-sdk-model", {}
    if timing.get("outcome") != "complete" or row.get("terminal") != "done":
        return "incomplete-send", {}
    start, first_token = row["sendEpochMs"], row.get("firstTokenMs")
    admission, completion = timing.get("admissionMs"), timing.get("completionMs")
    ready = marks.get("nativeHotClaimed")
    dispatch = timing.get("providerRequestStartMs")
    worker_send, sdk_send_start = sdk.get("sendMs"), sdk.get("sdkSendStartMs")
    if not all(milliseconds(value) for value in (
        start, first_token, admission, completion, ready, dispatch, worker_send, sdk_send_start,
    )):
        return "missing-sdk-send-boundary", {}

    elapsed = admission + completion
    dispatch += admission
    worker_wait = sdk_send_start - worker_send
    if dispatch + ROUNDING_MS < ready or worker_wait < 0:
        return "inconsistent-sdk-send-order", {}

    # Joining elapsed intervals excludes stdout delivery lag from the score.
    sdk_rpc = max(ready, dispatch) + worker_wait
    if sdk_rpc > elapsed or sdk_rpc > first_token + ROUNDING_MS:
        return "sdk-send-outside-turn", {}

    http_starts = [
        span["startMs"] for span in sdk.get("spans", [])
        if span.get("phase") == HTTP_DISPATCH
        and milliseconds(span.get("startMs")) and span["startMs"] >= sdk_send_start
        and span.get("stage") != "warm"
    ]
    return None, {
        "sdkSendStartProxyMs": sdk_rpc,
        "sdkSendStartToHttpDispatchMs": min(http_starts) - sdk_send_start if http_starts else None,
    }


def quantile(values, q):
    return values[math.ceil(len(values) * q) - 1] if values else None


def collect(rows, host_timing):
    timing_by_id = {}
    for line in host_timing.splitlines():
        match = TIMING.match(line)
        if not match:
            continue
        timing = json.loads(match[1])
        if request := timing.get("requestId"):
            if request in timing_by_id:
                raise ValueError(f"Duplicate timing receipt for request {request}")
            timing_by_id[request] = timing
    sends = [row for row in rows if "sendEpochMs" in row]
    if not sends or len({row["requestId"] for row in sends}) != len(sends):
        raise ValueError("Expected distinct Send requests")

    output = []
    for row in sends:
        timing = timing_by_id.get(row["requestId"], {})
        marks = timing.get("marks", {})
        failure, score = (
            sdk_send(row, timing) if timing else ("missing-request-receipt", {})
        )
        output.append({
            **{name: row.get(name) for name in (
                "group", "cycle", "warmup", "model", "requestId", "warmHttp",
                "sendHttp", "terminal", "firstTokenMs",
            )},
            "sdkSendStartProxyMs": None,
            "sdkSendStartToHttpDispatchMs": None,
            **score,
            **({"attributionFailure": failure} if failure else {}),
            "hostTiming": bool(timing),
            "hotClaimed": "nativeHotClaimed" in marks,
            "hotMiss": sorted(key for key in marks if key.startswith("nativeHotMiss")),
            "outcome": timing.get("outcome"),
        })

    cells = {}
    for row in output:
        if not row["warmup"]:
            cells.setdefault(f'{row["model"]}/{row["group"]}', []).append(row)
    summary = {}
    for cell, measured in sorted(cells.items()):
        scores = sorted(row["sdkSendStartProxyMs"] for row in measured
                        if row["sdkSendStartProxyMs"] is not None)
        http = sorted(row["sdkSendStartToHttpDispatchMs"] for row in measured
                      if row["sdkSendStartToHttpDispatchMs"] is not None)
        summary[cell] = {
            "missing": len(measured) - len(scores),
            "notHot": sum(not row["hotClaimed"] for row in measured),
            "hotMiss": sum(bool(row["hotMiss"]) for row in measured),
            "failed": sum(row["terminal"] != "done" for row in measured),
            "n": len(scores),
            "p50Ms": quantile(scores, 0.5),
            "p95Ms": quantile(scores, 0.95),
            "maxMs": quantile(scores, 1),
            "httpDispatchTelemetry": {"n": len(http), "p95Ms": quantile(http, 0.95)},
        }
    return {"metric": METRIC, "summary": summary, "rows": output}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rows", type=Path)
    parser.add_argument("host_timing", type=Path)
    args = parser.parse_args()
    evidence = collect(
        [json.loads(line) for line in args.rows.read_text().splitlines() if line.strip()],
        args.host_timing.read_text(),
    )
    json.dump(evidence, sys.stdout, indent=1)
    print()
    if any(row["sdkSendStartProxyMs"] is None for row in evidence["rows"]):
        print("Warm Send gate rejected: missing or inconsistent SDK Send boundary.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
