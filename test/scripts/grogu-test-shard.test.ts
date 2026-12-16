// The sharded sharing-http contract must run every test in exactly one CI job.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTestShard, shardTests } from "../../grogu/protected/test-shard.test-support.ts";

function ciTestShards() {
  const workflow = fs.readFileSync(".github/workflows/grogu-ci.yml", "utf8");
  const job = workflow.slice(workflow.indexOf("\n  offline-sharing-http:\n"));
  const list = /\n\s+test-shard: \[([^\]]*)\]/u.exec(job)?.[1] ?? "";
  return { job, shards: [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1] ?? "") };
}

describe("sharing-http test shards", () => {
  it("parses shard selectors and rejects malformed ones", () => {
    expect(parseTestShard(undefined)).toBeUndefined();
    expect(parseTestShard("")).toBeUndefined();
    expect(parseTestShard("2/6")).toEqual({ index: 2, count: 6 });
    for (const value of ["0/6", "7/6", "1", "a/b", "1/0"]) {
      expect(() => parseTestShard(value)).toThrow(/GROGU_TEST_SHARD/u);
    }
  });

  it("gives every CI shard index a job, so each test runs exactly once", async () => {
    const { job, shards } = ciTestShards();
    expect(job).toContain("GROGU_TEST_SHARD: ${{ matrix.test-shard }}");
    expect(job).toContain("grogu/protected/sharing-http.test.ts");
    const parsed = shards.map((value) => parseTestShard(value));
    const count = parsed[0]?.count ?? 0;
    expect(count).toBeGreaterThan(1);
    expect(parsed.map((shard) => shard?.count)).toEqual(Array(count).fill(count));
    expect(parsed.map((shard) => shard?.index)).toEqual(
      Array.from({ length: count }, (_, i) => i + 1),
    );

    const names = Array.from({ length: 53 }, (_, i) => `test ${i}`);
    const ran: string[] = [];
    for (const shard of parsed) {
      const test = shardTests(async (name: string) => {
        ran.push(name);
      }, shard);
      for (const name of names) {
        await test(name, () => {});
      }
    }
    expect(ran.toSorted()).toEqual(names.toSorted());
  });
});
