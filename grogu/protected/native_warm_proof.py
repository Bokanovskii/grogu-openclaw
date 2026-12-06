"""Match a browser fixture to the allowlisted native SDK timing report."""

import json
import sys


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def read_traces(lines):
    traces = {}
    for line in lines:
        record = json.loads(line)
        if "nativeSdk" not in record:
            continue
        ordinal = record["turnOrdinal"]
        require(ordinal not in traces or traces[ordinal] == record,
                "An ordinal changed across snapshots; check whether the host restarted.")
        traces[ordinal] = record
    return traces


def check_trace(row, traces):
    eligible = [record for record in traces.values()
                if record["completionMs"] is not None and record["admissionMs"] is not None
                and abs(record["finishedAtSec"] * 1000 - row["settledAtUnixMs"]) <= 1500
                and abs(record["finishedAtSec"] * 1000 - record["completionMs"]
                        - record["admissionMs"] - row["sentAtUnixMs"]) <= 1500]
    require(len(eligible) == 1, "There is not exactly one traced record in a browser turn window.")
    record, = eligible
    require(record["outcome"] == "complete" and record["nativeSdk"]["status"] == "recorded",
            "The selected SDK turn did not emit a complete trace.")
    require("nativeGithubToolsUnavailable" not in record["marks"],
            "The SDK continued without GitHub tools; this is not a parity sample.")
    warm = row.get("warmHttp") == 204
    require(("nativeHotClaimed" in record["marks"]) == warm,
            "The warm request and actual native promotion disagree.")
    return record


if __name__ == "__main__":
    # The browser waits for this check after cleanup, before opening another composer.
    row = json.loads(sys.stdin.readline())
    require(row.get("warmHttp") == 204, "The browser did not record a warm acknowledgement.")
    check_trace(row, read_traces(sys.stdin))
