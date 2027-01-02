import { open } from "node:fs/promises";
import path from "node:path";

const uploadSteps = new Set([
  "PUT /model-accounts/github-copilot/token",
  "POST /chat-warm",
  "POST /first-turns",
  "GET /chats/:chatId",
  "GET /chats/:chatId/delete-preview",
  "DELETE /chats/:chatId",
]);
const failureLogLimit = 64;
const failureLineLimit = 16_384;
const diagnosticToken = /^[a-zA-Z][a-zA-Z0-9._-]{0,79}$/u;

/** Failure evidence for the private operator receipt, not the disposable state directory. */
export function createWarmLaneFailureCapture() {
  const upload = [];
  const hostStderr = [];
  const hostTiming = [];
  const omitted = { hostStderr: 0, hostTiming: 0 };
  const keep = (key, rows, value) => {
    if (rows.length === failureLogLimit) {
      rows.shift();
      omitted[key]++;
    }
    rows.push(value);
  };
  return {
    /** @param {() => Promise<void>} send */
    async observeFirstSend(send) {
      const started = performance.now();
      let failure;
      try {
        await send();
      } catch (error) {
        failure = failureKind(error);
        throw error;
      } finally {
        const step = upload.findLast(({ route }) => route === "/first-turns");
        if (step) {
          if (step.status !== undefined) {
            step.headersMs = step.durationMs;
          }
          step.durationMs = Math.round(performance.now() - started);
          if (failure) {
            step.failure = failure;
          }
        }
      }
    },
    /** @param {typeof fetch} request */
    wrapFetch(request) {
      return async (input, init) => {
        const route = new URL(input instanceof Request ? input.url : input).pathname
          .replace(/^\/api\/protected\/v1/u, "")
          .replace(/^\/chats\/[a-f0-9-]{36}(?=\/|$)/u, "/chats/:chatId");
        const method = init?.method ?? "GET";
        const step = `${method} ${route}`;
        if (!uploadSteps.has(step)) {
          return await request(input, init);
        }
        const started = performance.now();
        try {
          const response = await request(input, init);
          upload.push({
            method,
            route,
            status: response.status,
            durationMs: Math.round(performance.now() - started),
          });
          return response;
        } catch (error) {
          upload.push({
            method,
            route,
            failure: failureKind(error),
            durationMs: Math.round(performance.now() - started),
          });
          throw error;
        }
      };
    },
    stderr(line) {
      // Permit only typed diagnostic fields. Raw stderr can include provider or startup details.
      const match = /^\[protected-worker-refusal\] (.+)$/u.exec(line);
      if (!match || match[1].length > failureLineLimit) {
        omitted.hostStderr++;
        return;
      }
      let item;
      try {
        item = JSON.parse(match[1]);
      } catch {
        omitted.hostStderr++;
        return;
      }
      if (!item || typeof item !== "object") {
        omitted.hostStderr++;
        return;
      }
      const fields = {};
      for (const key of [
        "op",
        "owner",
        "reason",
        "workspaceOpenDiagnostic",
        "outcome",
        "errorClass",
        "errorKind",
      ]) {
        if (typeof item[key] === "string" && diagnosticToken.test(item[key])) {
          fields[key] = item[key];
        }
      }
      for (const key of ["refusals", "waitedMs", "exitCode"]) {
        if (Number.isSafeInteger(item[key])) {
          fields[key] = item[key];
        }
      }
      keep("hostStderr", hostStderr, fields);
    },
    timing(observedEpochMs, { requestId, outcome, marks }) {
      keep("hostTiming", hostTiming, { observedEpochMs, requestId, outcome, marks });
    },
    snapshot(phase, error) {
      return { phase, failure: failureKind(error), upload, hostStderr, hostTiming, omitted };
    },
  };
}

function failureKind(error) {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") {
      return "timeout";
    }
    if (error.name === "AbortError") {
      return "aborted";
    }
    if (error.name === "AssertionError") {
      return "assertion";
    }
  }
  return "error";
}

/** @param {string} file A new, operator-private path outside disposable state. */
export async function openCandidateProofEvidence(file) {
  if (!path.isAbsolute(file)) {
    throw new Error("Candidate evidence requires an absolute path.");
  }
  const handle = await open(file, "wx", 0o600);
  let failed = false;

  /** @param {unknown} record Already projected, safe proof evidence. */
  async function recordEvidence(record) {
    try {
      await handle.writeFile(`${JSON.stringify(record)}\n`);
      await handle.sync();
    } catch (error) {
      failed = true;
      throw error;
    }
  }

  return {
    record: recordEvidence,
    /** @template T
     * @param {() => Promise<unknown>} collect
     * @param {() => Promise<T>} cleanup */
    async beforeCleanup(collect, cleanup) {
      if (failed) {
        throw new Error("Candidate state cannot be removed after an evidence export failure.");
      }
      try {
        const record = await collect();
        if (record === undefined) {
          throw new Error("Candidate evidence was not collected.");
        }
        await recordEvidence(record);
      } catch (error) {
        failed = true;
        throw error;
      }
      return await cleanup();
    },
    async close() {
      await handle.close();
    },
  };
}
