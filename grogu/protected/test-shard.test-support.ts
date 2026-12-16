// Splits a long node:test file across CI jobs. GROGU_TEST_SHARD="<index>/<count>" (1-based)
// keeps every count-th top-level test in registration order; unset keeps them all.
import type { TestContext, TestOptions } from "node:test";

export type TestShard = { index: number; count: number };
type TestBody = (t: TestContext) => void | Promise<void>;
type RegisterTest = {
  (name: string, fn: TestBody): Promise<void>;
  (name: string, options: TestOptions, fn: TestBody): Promise<void>;
};

export function parseTestShard(value: string | undefined): TestShard | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (match === null || index > count) {
    throw new Error(`GROGU_TEST_SHARD must be <index>/<count>, got ${value}`);
  }
  return { index, count };
}

export function shardTests(register: RegisterTest, shard: TestShard | undefined): RegisterTest {
  let position = 0;
  function shardedTest(name: string, fn: TestBody): Promise<void>;
  function shardedTest(name: string, options: TestOptions, fn: TestBody): Promise<void>;
  function shardedTest(name: string, optionsOrFn: TestOptions | TestBody, fn?: TestBody) {
    const selected = shard === undefined || position % shard.count === shard.index - 1;
    position += 1;
    if (!selected) {
      return Promise.resolve();
    }
    if (typeof optionsOrFn === "function") {
      return register(name, optionsOrFn);
    }
    if (fn === undefined) {
      throw new Error(`test ${name} has options but no body`);
    }
    return register(name, optionsOrFn, fn);
  }
  return shardedTest;
}
