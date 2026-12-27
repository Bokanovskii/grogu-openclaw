import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

const matchers = ["equals", "includes", "matches", "absent"];
const metricsKeys = ["refused", "failed", "modelCalls", "inputTokens", "outputTokens", "seconds"];

function get(root, path) {
  return path
    .split(".")
    .reduce((node, key) => (Object.hasOwn(node ?? {}, key) ? node[key] : undefined), root);
}

function resolve(value, saved) {
  if (Array.isArray(value)) {
    return value.map((item) => resolve(item, saved));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Object.keys(value).length === 1 && typeof value.$ref === "string") {
    const result = get(saved, value.$ref);
    assert.notEqual(result, undefined, `Missing saved result: ${value.$ref}`);
    return result;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, resolve(item, saved)]),
  );
}

function check(saved, rule) {
  const operators = matchers.filter((operator) => Object.hasOwn(rule, operator));
  assert.equal(operators.length, 1, `Expected one matcher at ${rule.path}.`);
  const [operator] = operators;
  const expected = resolve(rule[operator], saved);
  const actual = get(saved, rule.path);
  switch (operator) {
    case "equals":
      return isDeepStrictEqual(actual, expected);
    case "includes":
      return Array.isArray(actual)
        ? actual.some((item) => isDeepStrictEqual(item, expected))
        : typeof actual === "string" && actual.includes(String(expected));
    case "matches":
      return typeof actual === "string" && new RegExp(expected, "iu").test(actual);
    case "absent":
      assert.equal(expected, true, `Set absent to true at ${rule.path}.`);
      return actual === undefined || actual === null;
  }
}

function totals(metrics) {
  const summary = Object.fromEntries(
    metricsKeys.map((key) => [
      key,
      metrics.length && metrics.every((value) => Number.isFinite(value?.[key]))
        ? metrics.reduce((sum, value) => sum + value[key], 0)
        : null,
    ]),
  );
  const reasons = new Map();
  for (const metric of metrics) {
    for (const [reason, count] of Object.entries(metric?.researchCallsByReason ?? {})) {
      reasons.set(reason, (reasons.get(reason) ?? 0) + count);
    }
  }
  if (reasons.size > 0) {
    summary.researchCallsByReason = Object.fromEntries(reasons);
  }
  return summary;
}

export async function evaluateCase(spec, operations, record) {
  const saved = Object.create(null);
  const metrics = [];
  const failures = [];
  async function run(steps, scored) {
    for (const { operation, input, save } of steps) {
      assert(Object.hasOwn(operations, operation), `Unknown operation: ${operation}`);
      assert(save && !Object.hasOwn(saved, save), `Invalid or duplicate result name: ${save}`);
      const result = await operations[operation](resolve(input, saved));
      saved[save] = result.value;
      if (scored && result.metrics) {
        metrics.push(result.metrics);
      }
      await record({
        event: "step",
        save,
        operation,
        value: result.value,
        metrics: result.metrics,
      });
      if (result.failure) {
        assert(scored, `Setup did not settle: ${result.failure}`);
        failures.push(`${save}: ${result.failure}`);
        return;
      }
    }
  }
  await run(spec.setup ?? [], false);
  await run(spec.steps, true);
  if (!failures.length) {
    failures.push(...spec.expect.filter((rule) => !check(saved, rule)).map(({ path }) => path));
  }
  return { status: failures.length ? "fail" : "pass", failures, metrics: totals(metrics) };
}

export function compareTrials(trials) {
  const groups = Map.groupBy(trials, ({ variant, model }) => `${variant}\n${model}`);
  return Array.from(groups.values(), (group) => {
    const passed = group.filter(({ status }) => status === "pass").length;
    const failed = group.filter(({ status }) => status === "fail").length;
    const graded = passed + failed;
    const measured = group.flatMap(({ metrics }) =>
      Number.isFinite(metrics?.seconds) ? [metrics] : [],
    );
    return {
      variant: group[0].variant,
      model: group[0].model,
      passed,
      graded,
      ungraded: group.length - graded,
      passRate: graded ? passed / graded : null,
      ...totals(measured),
      ...(measured.length !== group.length && { measuredTrials: measured.length }),
    };
  });
}
