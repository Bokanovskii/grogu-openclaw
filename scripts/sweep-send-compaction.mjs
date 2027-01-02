import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { alcoveProofSshArgs } from "./lib/alcove-proof-release.mjs";
import {
  readAlcoveOwnerProofHeaders,
  readAlcoveProofTarget,
} from "./lib/alcove-proof-transport.mjs";
import { summarizeSendCompaction } from "./lib/sweep-send-compaction.mjs";

const [fromText, toText] = process.argv.slice(2);
const from = Number(fromText),
  to = Number(toText);
assert(
  process.argv.length === 4 &&
    /^\d+$/u.test(fromText ?? "") &&
    /^\d+$/u.test(toText ?? "") &&
    Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) &&
    from > 0 &&
    to > from,
  "Usage: node scripts/sweep-send-compaction.mjs FROM_MS TO_MS (Unix milliseconds)",
);
const target = readAlcoveProofTarget();
const headers = readAlcoveOwnerProofHeaders(target);
const reports = fileURLToPath(new URL("./alcove-reports.mjs", import.meta.url));
const runById = new Map();
let cursor;
for (let page = 0; page < 24; page++) {
  const raw = execFileSync(
    process.execPath,
    [
      reports,
      "--origin",
      target.origin,
      "--from",
      fromText,
      "--to",
      toText,
      ...(cursor ? ["--cursor", cursor] : []),
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        CF_ACCESS_CLIENT_ID: headers.get("CF-Access-Client-Id"),
        CF_ACCESS_CLIENT_SECRET: headers.get("CF-Access-Client-Secret"),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 65_000,
      maxBuffer: 24 * 1024 * 1024,
    },
  );
  const data = JSON.parse(raw);
  assert(Array.isArray(data.runs));
  for (const { id, feature } of data.runs) {
    runById.set(id, feature);
  }
  cursor = data.nextCursor;
  if (!cursor) {
    break;
  }
}
assert(!cursor, "The sweep window exceeded the pagination cap; split the window.");

const source = String.raw`
import json
import os
import re
import sys

from_ms, to_ms = map(int, sys.argv[1:])
uuid = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)
marker = "[protected-turn-timing] "
earliest = None
measured = {}
started_unsettled = set()
timed = set()
with open("/Users/groguProtected/state/logs/runtime.stdout.log", encoding="utf-8", errors="replace") as log:
    limit = os.fstat(log.fileno()).st_size
    for line in log:
        if not line.startswith(marker):
            continue
        try:
            row = json.loads(line[len(marker):])
        except json.JSONDecodeError:
            continue
        if not isinstance(row, dict):
            continue
        at = row.get("finishedAtSec")
        key = row.get("evidenceRunId", row.get("requestId"))
        if type(at) is not int or not isinstance(key, str) or not uuid.fullmatch(key):
            continue
        earliest = min(earliest, at) if earliest is not None else at
        if not from_ms - 1000 <= at * 1000 < to_ms + 1000:
            continue
        timed.add(key)
        ms = row.get("sdkCompactionMs")
        if type(ms) is int and ms >= 0:
            if key in measured and measured[key] != ms:
                raise ValueError(f"Conflicting compaction facts for {key}")
            measured[key] = ms
        elif isinstance(row.get("marks"), dict) and "sdkCompactionStarted" in row["marks"]:
            started_unsettled.add(key)
    if os.fstat(log.fileno()).st_size < limit:
        raise ValueError("The live timing log was truncated during the sweep.")
print(json.dumps({"earliest": earliest, "measured": measured, "unsettled": sorted(started_unsettled),
                  "timed": sorted(timed)}))
`;
const timing = JSON.parse(
  execFileSync(
    "/usr/bin/ssh",
    alcoveProofSshArgs(
      target.sshDestination,
      `cd / && /usr/bin/sudo -n -u groguProtected /usr/bin/python3 -B - ${from} ${to}`,
      "root",
    ),
    {
      input: source,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  ),
);
console.log(
  JSON.stringify({
    metric: "sdkCompactionMs",
    from,
    to,
    timingLogCoversStart: timing.earliest !== null && timing.earliest * 1000 <= from,
    ...summarizeSendCompaction(runById, timing),
  }),
);
