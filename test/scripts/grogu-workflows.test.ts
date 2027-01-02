import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { assertWorkflowIsolation } from "../../grogu/workflows.js";
import { createGroguRuntimeFixture } from "../../src/agents/grogu-runtime.test-support.js";

const fixtures: ReturnType<typeof createGroguRuntimeFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.cleanup()));

function workflowFixture() {
  const fixture = createGroguRuntimeFixture();
  fixtures.push(fixture);
  const active = path.join(fixture.directory, ".github/workflows");
  fs.mkdirSync(active, { recursive: true });
  fs.writeFileSync(path.join(active, "grogu-ci.yml"), "synthetic downstream workflow");
  fs.writeFileSync(path.join(active, "locale-refresh.yml"), "synthetic upstream workflow");
  return { fixture, active };
}

describe("upstream automation quarantine", () => {
  it("routes an explicit nightly dispatch to the scheduled jobs only", () => {
    const { on, jobs } = parse(fs.readFileSync(".github/workflows/grogu-ci.yml", "utf8"));
    expect(on.workflow_dispatch.inputs.nightly).toMatchObject({
      type: "boolean",
      default: false,
    });

    const nightly = "github.event_name == 'schedule' || inputs.nightly == true";
    expect(jobs["portable-tests"].if).toBe(nightly);
    expect(jobs["shipped-test-build"].if).toBe(nightly);
    expect(jobs["shipped-tests"].if).toBe(nightly);
    expect(jobs["daily-tests"].if).toBe(`always() && (${nightly})`);
    expect(jobs["daily-tests"].needs).toEqual(["portable-tests", "shipped-tests"]);
    expect(jobs["portable-tests"].steps[0]).toEqual(jobs["offline-shard"].steps[0]);
    expect(jobs["shipped-test-build"].steps[0]).toEqual(jobs["offline-shard"].steps[0]);
    for (const job of ["offline-shard", "offline-build", "offline-sharing-http", "offline"]) {
      expect(jobs[job].if).toContain("github.event_name != 'schedule' && inputs.nightly != true");
    }
  });

  it("keeps the shipped-test report upload outside the test step's timeout", () => {
    const { jobs } = parse(fs.readFileSync(".github/workflows/grogu-ci.yml", "utf8"));
    const shipped = jobs["shipped-tests"];
    const run = shipped.steps.find((step: { env?: Record<string, string> }) =>
      Boolean(step.env?.ALCOVE_SHIPPED_TEST_FILES_REPORT),
    );
    const upload = shipped.steps.find((step: { with?: { path?: string } }) =>
      Boolean(run && step.with?.path === run.env.ALCOVE_SHIPPED_TEST_FILES_REPORT),
    );
    expect(upload).toMatchObject({
      if: "always()",
      uses: expect.stringMatching(/^actions\/upload-artifact@/u),
    });
    const timeouts = shipped.steps.map(
      (step: { "timeout-minutes"?: number }) => step["timeout-minutes"],
    );
    expect(timeouts.every((timeout: number | undefined) => timeout !== undefined)).toBe(true);
    expect(timeouts.reduce((total: number, timeout: number) => total + timeout, 0)).toBeLessThan(
      shipped["timeout-minutes"],
    );
  });

  it("keeps the full lint stage local while preserving the hosted source gate", () => {
    const workflow = fs.readFileSync(
      path.join(process.cwd(), ".github/workflows/grogu-ci.yml"),
      "utf8",
    );
    expect(workflow).toContain("Run offline guards, format and policy checks");
    expect(workflow).toContain("pnpm check --skip-lint --base");
    expect(workflow).toContain("type-aware Oxlint/tsgolint");
    expect(workflow).toContain("Use full `pnpm check` for broad changes");
    expect(workflow).not.toContain("continue-on-error");
    const shards = workflow.slice(workflow.indexOf("\n  offline-shard:\n"));
    expect(shards).toMatch(/- name: Report runner disk\n\s+if: always\(\)/u);
    const offline = workflow.slice(workflow.indexOf("\n  offline:\n"));
    expect(offline).toContain("needs: [offline-shard, offline-build, offline-sharing-http]");
    expect(offline).toContain('if [[ "$result" != "success" ]]; then');
  });

  it("rejects an inherited workflow in the active directory", async () => {
    const { fixture, active } = workflowFixture();
    await expect(assertWorkflowIsolation(fixture.directory)).rejects.toThrow(/locale-refresh/);
    fs.unlinkSync(path.join(active, "locale-refresh.yml"));
    await expect(assertWorkflowIsolation(fixture.directory)).resolves.toBeUndefined();
  });

  it("requires all protected fixture suites and runs each automation file once", () => {
    const { jobs } = parse(fs.readFileSync(".github/workflows/grogu-ci.yml", "utf8"));
    const gate = jobs["protected-owner-chat"];
    const [requireSuites] = gate.steps;
    const fixtureJobs = [
      "protected-owner-chat-fixtures",
      "protected-automation-fixtures",
      "protected-maintenance-fixtures",
    ];
    expect(gate.needs).toEqual(fixtureJobs);
    for (const job of fixtureJobs) {
      expect(gate.if).toBe(`always() && ${jobs[job].if}`);
      expect(jobs[job].outputs.test).toBe("${{ steps.test.outcome }}");
      expect(requireSuites.env.TESTS_PASSED).toContain(`needs.${job}.outputs.test == 'success'`);
    }
    for (const [results, passed] of [
      ["success success success", "true"],
      ["success success success", "false"],
      ["success success failure", "true"],
      ["success success cancelled", "true"],
      ["success success skipped", "true"],
    ]) {
      const run = () =>
        execFileSync("bash", ["-c", requireSuites.run], {
          env: { ...process.env, RESULTS: results, TESTS_PASSED: passed },
          stdio: "pipe",
        });
      if (results === "success success success" && passed === "true") {
        expect(run).not.toThrow();
      } else {
        expect(run).toThrow();
      }
    }
    const selected = fixtureJobs.flatMap((job) => {
      const { env, steps } = jobs[job];
      const step = steps.find((candidate: { id?: string }) => candidate.id === "test");
      return execFileSync("bash", ["-ec", `node() { printf '%s\\n' "$@"; }\n${step.run}`], {
        env: { ...process.env, SUITE: env.SUITE },
        encoding: "utf8",
      })
        .trim()
        .split("\n")
        .filter((arg) => arg.endsWith(".test.ts"));
    });
    const expected = fs
      .readdirSync("grogu/protected")
      .filter((file) =>
        /^(?:(?:automation|maintain-automation|personal-mcp-scheduled|public-automation).*|owner-copilot-chat|research-lookup-reply|main-connector-tools-packaging)\.test\.ts$/u.test(
          file,
        ),
      )
      .map((file) => `grogu/protected/${file}`);
    expect(selected.toSorted()).toEqual(expected.toSorted());
  });
});
