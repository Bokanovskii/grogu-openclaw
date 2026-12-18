#!/usr/bin/env python3
"""Join serialized warm-lane Sends to outbound TLS on an admitted provider address."""

import argparse
import bisect
import ipaddress
import json
import math
import re
import sys
from pathlib import Path


PACKET = re.compile(
    r"^(\d+\.\d+) IP (\d+\.\d+\.\d+\.\d+)\.(\d+) > "
    r"(\d+\.\d+\.\d+\.\d+)\.443: .*length (\d+)$"
)
TIMING = re.compile(r"^(\d+) \[protected-turn-timing\] (.+)$")


def milliseconds(value):
    return type(value) in (float, int) and math.isfinite(value) and value >= 0


def admit_receipt(send, observed, timing):
    marks = timing.get("marks", {})
    ready = marks.get("nativeHotClaimed", marks.get("nativeSdkOpenReceipt"))
    admission = timing.get("admissionMs")
    completion = timing.get("completionMs")
    dispatch = timing.get("providerRequestStartMs")
    if not all(milliseconds(value) for value in (ready, admission, completion, dispatch)):
        return None
    dispatch += admission
    elapsed = admission + completion
    if max(ready, dispatch) > elapsed:
        return None
    # The receipt is observed after finish sampled elapsed time. This gives an upper
    # bound on dispatch/claim wall time, with 3 ms for the rounded duration fields.
    earliest = observed - elapsed + max(ready, dispatch) + 3
    if earliest < send + max(ready, dispatch) - 3:
        return None
    return earliest


def collect(rows, capture, host_timing, lane, providers):
    packets = []
    for line in capture.splitlines():
        match = PACKET.match(line)
        if match:
            at, src, port, dest, length = match.groups()
            if src == lane and dest in providers and int(length) > 0:
                packets.append((float(at) * 1000, f"{src}:{port}>{dest}", int(length)))
    packets.sort()
    packet_times = [row[0] for row in packets]

    timing_by_id = {}
    for line in host_timing.splitlines():
        match = TIMING.match(line)
        if not match:
            continue
        observed, body = match.groups()
        timing = json.loads(body)
        if request := timing.get("requestId"):
            if request in timing_by_id:
                raise ValueError(f"Duplicate timing receipt for request {request}")
            timing_by_id[request] = (int(observed), timing)

    sends = [row for row in rows if "sendEpochMs" in row]
    if not sends or len({row["requestId"] for row in sends}) != len(sends):
        raise ValueError("Expected distinct Send requests")
    output = []
    for index, row in enumerate(sends):
        send = row["sendEpochMs"]
        first_token = row.get("firstTokenMs")
        observed, timing = timing_by_id.get(row["requestId"], (0, {}))
        earliest = admit_receipt(send, observed, timing)
        until = send + min(first_token, 60_000) if milliseconds(first_token) else send
        if index + 1 < len(sends):
            next_send = sends[index + 1]["sendEpochMs"]
            if next_send <= send:
                raise ValueError("Send requests must be strictly time-ordered")
            until = min(until, next_send)

        packet = None
        selected = {}
        failure = "missing-causal-receipt" if earliest is None else "missing-provider-burst"
        if earliest is not None and earliest <= until:
            start = bisect.bisect_left(packet_times, earliest)
            end = bisect.bisect_right(packet_times, until)
            eligible = packets[start:end]
            flows = {flow for _, flow, size in eligible if size >= 1000}
            if len(flows) > 1:
                failure = "ambiguous-provider-flows"
            elif flows:
                first = start + next(i for i, (_, _, size) in enumerate(eligible) if size >= 1000)
                at, flow, _ = packets[first]
                for prior_index in range(first - 1, -1, -1):
                    prior, prior_flow, _ = packets[prior_index]
                    if at - prior > 5:
                        break
                    if prior_flow == flow:
                        first = prior_index
                if first < start:
                    failure = "provider-burst-crosses-causal-floor"
                else:
                    packet = packets[first][0]
                    selected = {
                        "flow": flow,
                        "burstBytes": sum(
                            size for stamp, peer, size in packets[first:end]
                            if peer == flow and stamp - packet <= 250
                        ),
                    }
        marks = timing.get("marks", {})
        output.append({
            **{name: row.get(name) for name in (
                "group", "cycle", "warmup", "model", "requestId", "warmHttp",
                "sendHttp", "terminal", "firstTokenMs",
            )},
            **selected,
            "outboundMs": round(packet - send, 1) if packet is not None else None,
            "notBeforeEpochMs": earliest,
            "outboundEpochMs": packet,
            **({"attributionFailure": failure} if packet is None else {}),
            "hostTiming": bool(timing),
            "hotClaimed": "nativeHotClaimed" in marks if timing else None,
            "hotMiss": sorted(key for key in marks if key.startswith("nativeHotMiss")) if timing else None,
            "nativeFirstRequestBytes": timing.get("nativeFirstRequestBytes"),
            "providerRequestStartMs": timing.get("providerRequestStartMs"),
            "firstProviderOutputMs": timing.get("firstProviderOutputMs"),
            "outcome": timing.get("outcome"),
        })

    def quantile(values, fraction):
        return values[math.ceil(len(values) * fraction) - 1] if values else None

    cells = {}
    for row in output:
        if not row["warmup"]:
            cells.setdefault(f'{row["model"]}/{row["group"]}', []).append(row)
    summary = {}
    for cell, measured in sorted(cells.items()):
        scores = sorted(row["outboundMs"] for row in measured if row["outboundMs"] is not None)
        summary[cell] = {
            "missing": len(measured) - len(scores),
            "notHot": sum(row["hotClaimed"] is not True for row in measured),
            "hotMiss": sum(bool(row["hotMiss"]) for row in measured),
            "failed": sum(row["terminal"] != "done" for row in measured),
            "n": len(scores),
            "p50Ms": quantile(scores, 0.5),
            "p95Ms": quantile(scores, 0.95),
            "maxMs": quantile(scores, 1),
        }
    return {"attribution": "provider-post-admission-v1", "summary": summary, "rows": output}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rows", type=Path)
    parser.add_argument("capture", type=Path)
    parser.add_argument("host_timing", type=Path)
    parser.add_argument("--lane-ip", type=ipaddress.IPv4Address, required=True)
    parser.add_argument("--provider-ip", type=ipaddress.IPv4Address, action="append", required=True)
    args = parser.parse_args()
    evidence = collect(
        [json.loads(line) for line in args.rows.read_text().splitlines() if line.strip()],
        args.capture.read_text(),
        args.host_timing.read_text(),
        str(args.lane_ip),
        {str(address) for address in args.provider_ip},
    )
    evidence["providerIPv4"] = sorted({str(address) for address in args.provider_ip})
    json.dump(evidence, sys.stdout, indent=1)
    print()
    if any(row["outboundMs"] is None for row in evidence["rows"]):
        print("Warm Send gate rejected: provider packet attribution missing or ambiguous.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
