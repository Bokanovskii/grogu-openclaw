// The candidate proof lane's HTTP client. It follows the protected Alcove contract, including
// If-Match with the current version on every delete. candidate-proof-lane-client.test.ts runs it
// against the real route handlers.

import { setTimeout as sleep } from "node:timers/promises";

const browserProfileName = "Candidate WebKit proof";

/** @param {import("../../packages/gateway-protocol/src/protected-turn-diagnostics.js").ProtectedTurnIssue} issue */
function candidateIssue({ phase, reason, httpStatus, toolName }) {
  return {
    phase,
    reason,
    ...(httpStatus !== undefined && { httpStatus }),
    ...(["web_search", "web_fetch", "research_topics", "tool_search"].includes(toolName ?? "") && {
      toolName,
    }),
  };
}

/** @param {import("../../packages/gateway-protocol/src/protected-automation-results.js").ProtectedAutomationLifecycleRun} run */
function candidateResearchFailure(run) {
  const { errorCode, providerFailure, diagnostics, startedAtMs, finishedAtMs } = run;
  return {
    errorCode,
    startedAtMs,
    finishedAtMs,
    ...(providerFailure && {
      providerFailure: { reason: providerFailure.reason, httpStatus: providerFailure.httpStatus },
    }),
    ...(diagnostics && {
      issue: candidateIssue(diagnostics.issue),
      attempts: diagnostics.attempts.slice(-4).map(({ provider, durationMs, issue }) => ({
        provider: provider === "sparky" || provider === "github-copilot" ? provider : "other",
        durationMs,
        issue: issue ? candidateIssue(issue) : undefined,
      })),
    }),
  };
}

/** @param {{ base: string; origin: string; token?: string; fetch?: typeof fetch;
 * clock?: { now: () => number; sleep: (ms: number) => Promise<unknown> } }} options */
export function createCandidateLaneClient({
  base,
  origin,
  token,
  fetch: fetchImpl = fetch,
  clock = { now: Date.now, sleep },
}) {
  /** @type {string | undefined} */
  let profile;
  /** @param {string} route @param {RequestInit} [init] */
  async function api(route, init = {}) {
    const headers = new Headers(init.headers);
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    headers.set("Origin", origin);
    if (profile) {
      headers.set("X-Grogu-Profile", profile);
    }
    if (init.body) {
      headers.set("Content-Type", "application/json");
    }
    const response = await fetchImpl(`${base}${route}`, { ...init, headers, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${init.method ?? "GET"} ${route.split("?")[0]} -> HTTP ${response.status}`);
    }
    return response.status === 204 ? undefined : response;
  }
  /** @param {string} route @param {RequestInit} [init] */
  const json = async (route, init) => await (await api(route, init))?.json();
  /** @param {unknown} body */
  const post = (body) => ({ method: "POST", body: JSON.stringify(body) });

  return {
    async signIn() {
      profile = (await json("/me")).user.id;
      return profile;
    },
    async prepareBrowserProfile() {
      if (!profile || !/^http:\/\/127\.0\.0\.1:[0-9]+\/api\/protected\/v1$/u.test(base)) {
        throw new Error("Browser proof setup requires the signed-in loopback profile.");
      }
      const { user } = await json("/account");
      if (user?.id !== profile || typeof user.setupRequired !== "boolean") {
        throw new Error("Browser proof setup could not verify the candidate profile.");
      }
      if (!user.setupRequired) {
        return;
      }
      const saved = await json("/account/name", {
        method: "PUT",
        body: JSON.stringify({ displayName: browserProfileName }),
      });
      if (
        saved?.user?.id !== profile ||
        saved.user.setupRequired !== false ||
        saved.user.displayName !== browserProfileName
      ) {
        throw new Error("Browser proof setup did not save the candidate profile name.");
      }
    },
    /** @param {string} title @returns {Promise<string>} */
    async newChat(title) {
      return (await json("/chats", post({ title }))).chat.id;
    },
    /** @param {string} parentId @returns {Promise<string>} */
    async newSideChat(parentId) {
      return (
        await json(
          `/chats/${parentId}/side`,
          post({ requestId: crypto.randomUUID(), title: "Side" }),
        )
      ).chat.id;
    },
    /** @returns {Promise<string>} */
    async mainChat() {
      return (await json("/conversations/main")).chatId;
    },
    /** @returns {Promise<any[]>} */
    async chats() {
      return (await json("/chats")).chats;
    },
    /** @param {string} id */
    async chat(id) {
      return (await json(`/chats/${id}`)).chat;
    },
    /** Deleting a parent also deletes its side chats. @param {string} id */
    async deleteChat(id) {
      const { version } = (await json(`/chats/${id}`)).chat;
      await api(`/chats/${id}`, { method: "DELETE", headers: { "If-Match": version } });
    },
    /** @param {string} id @param {string} version @param {string} userMessageId @param {string} replyMessageId */
    async deleteTail(id, version, userMessageId, replyMessageId) {
      await api(`/chats/${id}/messages/tail`, {
        method: "DELETE",
        headers: { "If-Match": version },
        body: JSON.stringify({ userMessageId, replyMessageId }),
      });
    },
    /** @param {Record<string, unknown>} definition */
    async createAutomation(definition) {
      return (await json("/automations", post(definition))).automation;
    },
    /** @param {{ id: string; version: string }} automation @returns {Promise<string>} */
    async runAutomation(automation) {
      return (
        await json(`/automations/${automation.id}/run`, {
          method: "POST",
          headers: { "If-Match": automation.version },
        })
      ).runId;
    },
    /** @param {string} id @returns {Promise<any[]>} */
    async automationRuns(id) {
      return (await json(`/automations/${id}/runs`)).runs;
    },
    /** @param {string} id */
    async automationRunHistory(id) {
      return (await json(`/automations/${id}/run-history`)).runs;
    },
    /** Bounded production telemetry from the isolated proof's existing owner grant. @param {string} requestId */
    async runEvidence(requestId) {
      const route = `/admin/health?requestId=${encodeURIComponent(requestId)}`;
      let evidence;
      try {
        evidence = await json(route, { signal: AbortSignal.timeout(10_000) });
      } catch (error) {
        if (error instanceof Error && error.message === "GET /admin/health -> HTTP 404") {
          return { requestId, telemetry: "unavailable" };
        }
        throw error;
      }
      const { runId, at, feature, status, errorCode, phase, reason, diagnostics, landmarks } =
        evidence;
      if (evidence.requestId !== requestId && runId !== requestId) {
        throw new Error("Candidate Health evidence does not match its request.");
      }
      return {
        requestId,
        runId,
        at,
        feature,
        status,
        errorCode,
        phase,
        reason,
        httpStatus: diagnostics?.issue?.httpStatus,
        landmarks,
        modelChain: evidence.modelChain.map(({ provider, outcome, wallDurationMs }) => ({
          provider,
          outcome,
          wallDurationMs,
        })),
        ...(evidence.tools && {
          tools: evidence.tools.map((entry) => ({
            tool: entry.tool,
            status: entry.status,
            durationMs: entry.durationMs,
            httpStatus: entry.httpStatus,
            reason: entry.reason,
          })),
        }),
        ...(evidence.toolReceipts && {
          toolReceipts: {
            truncated: evidence.toolReceipts.truncated,
            calls: evidence.toolReceipts.calls.map(
              ({
                tool,
                operation,
                status: outcome,
                durationMs,
                startedAtMs,
                inputBytes,
                outputBytes,
                httpStatus,
                fetchOutcome,
                failure,
                requestedLimit,
                returnedCount,
                toolFailure,
              }) => ({
                tool,
                operation,
                status: outcome,
                durationMs,
                startedAtMs,
                inputBytes,
                outputBytes,
                httpStatus,
                fetchOutcome,
                failure,
                requestedLimit,
                returnedCount,
                toolFailure: toolFailure
                  ? {
                      stage: toolFailure.stage,
                      errorClass: toolFailure.errorClass,
                      reason: toolFailure.reason,
                    }
                  : undefined,
              }),
            ),
          },
        }),
      };
    },
    /** @param {string} id @param {number} deadlineMs Absolute deadline after reserving cleanup time. */
    async observeScheduledResearch(id, deadlineMs) {
      if (!/^[a-f0-9-]{36}$/u.test(id)) {
        throw new Error("Candidate managed Research requires its exact automation ID.");
      }
      const path = `/automations/${id}`;
      let last = { nextCheckAt: null, status: "not-observed" };
      const deadlineError = () =>
        new Error(`Candidate managed Research missed its deadline: ${JSON.stringify(last)}.`);
      const read = async (/** @type {string} */ route) => {
        const remaining = deadlineMs - clock.now();
        if (!Number.isFinite(remaining) || remaining <= 0) {
          throw deadlineError();
        }
        const signal = AbortSignal.timeout(remaining);
        try {
          const result = await json(route, { signal });
          if (clock.now() >= deadlineMs) {
            throw deadlineError();
          }
          return result;
        } catch (error) {
          if (signal.aborted) {
            throw deadlineError();
          }
          throw error;
        }
      };
      const { automation } = await read(path);
      const nextCheckMs = Date.parse(automation.nextCheckAt ?? "");
      if (
        automation.id !== id ||
        automation.managed !== true ||
        automation.name !== "Research" ||
        !automation.enabled ||
        automation.contextAccess !== "member" ||
        !Number.isFinite(nextCheckMs)
      ) {
        throw new Error("Candidate managed Research is not enabled with an armed member check.");
      }
      // A fresh definition first wakes after its fallback cadence. Reserve run time
      // after that wake rather than spending it waiting for the timer.
      const runBudgetMs = 10 * 60_000;
      if (!(deadlineMs >= Math.max(clock.now(), nextCheckMs) + runBudgetMs)) {
        throw new Error(
          `Candidate slot cannot cover Research due at ${automation.nextCheckAt} and its run budget.`,
        );
      }
      last = { nextCheckAt: automation.nextCheckAt, status: "not-admitted" };
      while (clock.now() < deadlineMs) {
        const { runs } = await read(`${path}/run-history`);
        const matches = runs.filter(
          (run) => run.trigger === "scheduled" && run.scheduledAtMs === nextCheckMs,
        );
        if (matches.length > 1) {
          throw new Error(
            "Candidate managed Research admitted more than one run for its scheduled check.",
          );
        }
        const run = matches[0];
        if (run) {
          last = { nextCheckAt: automation.nextCheckAt, status: run.status };
          if (["succeeded", "failed", "skipped"].includes(run.status)) {
            return {
              automationId: id,
              run,
              ...(run.status !== "succeeded" && { failure: candidateResearchFailure(run) }),
            };
          }
        } else if (clock.now() >= nextCheckMs) {
          const { automation: current } = await read(path);
          if (Date.parse(current.nextCheckAt ?? "") > nextCheckMs) {
            last = { nextCheckAt: current.nextCheckAt, status: "rearmed-without-observed-run" };
          }
        }
        const remaining = deadlineMs - clock.now();
        if (remaining > 0) {
          await clock.sleep(Math.min(2_000, remaining));
        }
      }
      throw deadlineError();
    },
    /** Deletes the automation and its run chats. @param {string} id */
    async deleteAutomation(id) {
      const { version } = (await json(`/automations/${id}`)).automation;
      await api(`/automations/${id}?deleteRunChats=true`, {
        method: "DELETE",
        headers: { "If-Match": version },
      });
    },
    /** Streams one turn and records first-token time, finished tools and the outcome. */
    async turn(
      /** @type {string} */ chatId,
      /** @type {string} */ text,
      /** @type {string} */ model,
      /** @type {string | undefined} */ requestId = undefined,
    ) {
      const started = performance.now();
      const response = await api(`/chats/${chatId}/turns`, {
        ...post({
          provider: "github-copilot",
          model,
          text,
          timeZone: "America/Los_Angeles",
          requestId,
        }),
      });
      /** @type {{ firstDeltaMs?: number; tools: { kind: string; tool?: string; status: string }[]; text: string; outcome: string }} */
      const result = { firstDeltaMs: undefined, tools: [], text: "", outcome: "incomplete" };
      let buffered = "";
      for await (const chunk of /** @type {ReadableStream<Uint8Array>} */ (
        response.body
      ).pipeThrough(new TextDecoderStream())) {
        buffered += chunk;
        let index;
        while ((index = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, index).trim();
          buffered = buffered.slice(index + 1);
          if (!line) {
            continue;
          }
          const event = JSON.parse(line);
          if (event.type === "delta") {
            result.firstDeltaMs ??= Math.round(performance.now() - started);
            result.text += event.text;
          } else if (event.type === "activity" && event.status !== "running") {
            result.tools.push({ kind: event.kind, tool: event.tool, status: event.status });
          } else if (event.type === "done" || event.type === "error") {
            result.outcome = event.type === "done" ? "done" : `error:${event.code ?? "unknown"}`;
          }
        }
      }
      return result;
    },
  };
}
