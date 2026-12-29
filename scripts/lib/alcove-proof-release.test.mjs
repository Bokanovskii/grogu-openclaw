import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyAlcoveProofRelease } from "./alcove-proof-release.mjs";

const pinned = "a".repeat(40);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "alcove-proof-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock = join(root, "lock");
  const manifest = join(root, "revision");
  writeFileSync(lock, "");
  writeFileSync(manifest, pinned);
  const probes = [];
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const check = (witness = "printf 'ready\\n'") =>
    verifyAlcoveProofRelease(pinned, {
      readRevision: `/bin/cat '${manifest}'`,
      witness,
      run: (_ssh, args, options) => {
        probes.push(Date.now());
        const command = args.at(-1).replaceAll("/var/run/ai.grogu.protected.release", `'${lock}'`);
        return execFileSync("/bin/sh", ["-c", command], options);
      },
    });
  return { check, lock, manifest, probes };
}

test("a brief release lock delays the witness until the same revision is unlocked", async (t) => {
  const { check, lock, probes } = fixture(t);
  const result = check();
  t.mock.timers.tick(4_999);
  assert.deepEqual(probes, [0]);
  unlinkSync(lock);
  t.mock.timers.tick(1);
  assert.deepEqual(await result, ["ready"]);
  assert.deepEqual(probes, [0, 5_000]);
});

test("a changed revision stops the proof even if the release lock remains held", async (t) => {
  const { check, manifest, probes } = fixture(t);
  const result = assert.rejects(check(), /installed Alcove revision changed/u);
  writeFileSync(manifest, "b".repeat(40));
  t.mock.timers.tick(5_000);
  await result;
  assert.deepEqual(probes, [0, 5_000]);
});

test("a persistent lock expires after two minutes without returning a witness", async (t) => {
  const { check, probes } = fixture(t);
  const result = assert.rejects(check(), /release lock did not clear within 2 minutes/u);
  for (let i = 0; i < 24; i++) {
    t.mock.timers.tick(5_000);
    await Promise.resolve();
  }
  await result;
  assert.deepEqual(
    probes,
    Array.from({ length: 24 }, (_, i) => i * 5_000),
  );
});

test("a failed listener witness stops even if a lock appears during the witness", async (t) => {
  const { check, lock, probes } = fixture(t);
  unlinkSync(lock);
  await assert.rejects(check(`touch '${lock}'\nfalse`), /could not be verified/u);
  assert.deepEqual(probes, [0]);
});
