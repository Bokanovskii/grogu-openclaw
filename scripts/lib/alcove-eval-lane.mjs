import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { alcoveProofSshArgs, verifyAlcoveProofRelease } from "./alcove-proof-release.mjs";
import { readAlcoveOwnerProofHeaders, readAlcoveProofTarget } from "./alcove-proof-transport.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const revision = /^[0-9a-f]{40}$/u;
const selectedProfileResearchFix = "017629624925e21aad06bbf66c46c3b170b6368d";
const prefix = "/api/protected/v1";
const telemetryDb = "/Users/groguProtected/state/telemetry/telemetry.sqlite";
const sqliteRead = "/usr/bin/sqlite3 -readonly -json";
const telemetry = `
SELECT e.type, json_object(
  'tool', json_extract(e.facts_json, '$.tool'),
  'reason', coalesce(json_extract(e.facts_json, '$.research_failure_code'), e.reason),
  'status', json_extract(e.facts_json, '$.status'),
  'outcome', json_extract(e.facts_json, '$.outcome'),
  'observation', json_extract(e.facts_json, '$.observation'),
  'input_tokens', json_extract(e.facts_json, '$.input_tokens'),
  'output_tokens', json_extract(e.facts_json, '$.output_tokens')
) AS facts
FROM traces t JOIN events e ON e.trace_id = t.trace_id
WHERE (t.request_id = ?1 OR t.trace_id = ?1) AND t.ended_at_ms IS NOT NULL
AND e.type IN ('tool.call', 'model.request')
`;

function ssh(destination, command, input) {
  return execFileSync("/usr/bin/ssh", alcoveProofSshArgs(destination, command, "root"), {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["pipe", "pipe", "pipe"],
    input,
  }).trim();
}

export function queryLiveTelemetry(run, sql) {
  const read = `${sqliteRead} ${telemetryDb}`;
  try {
    return run(read, sql);
  } catch (error) {
    if (error.status !== 1 || !/\bunable to open database file \(14\)$/mu.test(error.stderr)) {
      throw error;
    }
  }
  // An idle WAL database can have no sidecars for SQLite to open read-only.
  return run(
    `if test -e ${telemetryDb}-wal; then exec ${read}; else exec ${sqliteRead} 'file:${telemetryDb}?mode=ro&immutable=1'; fi`,
    sql,
  );
}

export function assertSupportedModel(kind, provider) {
  assert(
    provider === "github-copilot" || (kind === "live" && provider === "sparky"),
    "Sparky runs only on the installed owner-test host.",
  );
}

export async function openLiveLane(config) {
  assert.equal(config.kind, "live");
  assert(revision.test(config.commit), "Pin the target to a full host SHA.");
  const cutoff = Date.parse(config.until);
  assert(
    cutoff > Date.now() + 60_000 && cutoff <= Date.now() + 30 * 60_000,
    "An authorized live window of at most 30 minutes is required.",
  );
  const identity = { kind: "live", hostCommit: config.commit };
  const target = readAlcoveProofTarget();
  const verify = () =>
    verifyAlcoveProofRelease(config.commit, {
      destination: target.sshDestination,
      user: "root",
      readRevision:
        "/usr/bin/plutil -extract commit raw /Users/groguProtected/service/dist/build-info.json",
    });
  const base = `${target.origin}${prefix}`;
  const headers = readAlcoveOwnerProofHeaders(target);
  const readMetrics = (requestId) => {
    assert(uuid.test(requestId));
    const sql = telemetry.replaceAll("?1", `'${requestId}'`);
    const rows = queryLiveTelemetry(
      (command, input) => ssh(target.sshDestination, command, input),
      sql,
    );
    return rows ? JSON.parse(rows) : [];
  };
  await verify();
  assert(Date.now() < cutoff, "The authorized live window ended.");

  async function request(
    route,
    { method = "GET", body, version, allowMissing, cleanup, admit } = {},
  ) {
    if (method !== "GET") {
      await verify();
      assert(cleanup || Date.now() < cutoff, "The authorized live window ended.");
      admit?.();
    }
    const time = AbortSignal.timeout(
      allowMissing || method === "GET" || method === "DELETE" ? 15_000 : 300_000,
    );
    const init = new Headers(headers);
    if (body !== undefined) {
      init.set("Content-Type", "application/json");
    }
    if (version !== undefined) {
      init.set("If-Match", String(version));
    }
    const response = await target
      .fetch(`${base}${route}`, {
        method,
        headers: init,
        signal: time,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      .catch((error) => {
        time.throwIfAborted();
        throw error;
      });
    return requireResponse(response, route, method, allowMissing);
  }

  async function json(route, init) {
    const response = await request(route, init);
    return response === undefined || response.status === 204 ? undefined : await response.json();
  }

  async function readReceipt(route, init) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await json(route, init);
      } catch (error) {
        if (error.status !== 409 || attempt === 9) {
          throw error;
        }
        await sleep(500);
      }
    }
  }

  const me = await json("/me");
  assert(me.capabilities?.admin && uuid.test(me.user?.id), "No admitted owner-test profile.");
  const grant = headers.get("X-Grogu-Owner-Test-Token");
  headers.delete("X-Grogu-Owner-Test-Token");
  const ordinary = await json("/me");
  assert(
    !ordinary.capabilities?.admin && ordinary.user?.id === me.user.id,
    "Owner-test authority must point to isolated test-member storage.",
  );
  headers.set("X-Grogu-Owner-Test-Token", grant);
  headers.set("X-Grogu-Profile", me.user.id);
  let chatRevisionVerified = false;

  function verifyChatRevision() {
    if (!chatRevisionVerified) {
      try {
        execFileSync(
          "git",
          ["merge-base", "--is-ancestor", selectedProfileResearchFix, config.commit],
          {
            stdio: "ignore",
          },
        );
      } catch {
        throw new Error(
          "Live chats require a locally verified host revision with the selected-profile Research fix.",
        );
      }
      chatRevisionVerified = true;
    }
  }

  return {
    live: true,
    identity,
    verify,
    admitTrial(spec) {
      assert(Date.now() + 360_000 < cutoff, "The authorized live window is ending.");
      if (
        [...(spec.setup ?? []), ...spec.steps].some(({ operation }) =>
          ["automation.draft", "chat.turn", "topic.addFromChat", "topic.seed"].includes(operation),
        )
      ) {
        verifyChatRevision();
      }
    },
    json,
    admitAutomationRun() {
      assert(Date.now() + 540_000 < cutoff, "Not enough time remains to settle an automation run.");
    },
    async turn({ chatId, requestId, text, setup, selection, onSend, onChat }) {
      verifyChatRevision();
      const route = chatId ? `/chats/${chatId}/turns` : "/first-turns";
      if (!chatId) {
        const { provider, model } = selection;
        await request("/chat-warm", {
          method: "POST",
          body: { provider, model, draftRequestId: requestId },
        });
      }
      let activeChatId = chatId;
      let activeRunId;
      const admitTurn = () =>
        assert(Date.now() + 360_000 < cutoff, "Not enough time remains to settle a chat turn.");
      try {
        admitTurn();
        await onSend();
        const response = await request(route, {
          method: "POST",
          body: { ...selection, text, setup, requestId },
          admit: admitTurn,
        });
        return await readEvalTurn(response, async (id, runId) => {
          assert(!activeChatId || id === activeChatId, "The stream changed chats.");
          activeChatId = id;
          activeRunId = runId;
          if (!chatId) {
            await onChat(id);
          }
        });
      } catch (error) {
        if (error?.name !== "TimeoutError") {
          throw error;
        }
        if (!activeChatId) {
          activeChatId = (await readReceipt(`/first-turns/${requestId}`, { allowMissing: true }))
            ?.chat.id;
          if (activeChatId) {
            assert(uuid.test(activeChatId), "Invalid recovered chat ID.");
            await onChat(activeChatId);
          }
        }
        if (!activeChatId) {
          throw error;
        }
        const receiptPath = `/chats/${activeChatId}/turns/${requestId}`;
        if (!activeRunId) {
          const receipt = await readReceipt(receiptPath);
          activeRunId = receipt.state === "running" ? receipt.runId : undefined;
        }
        if (activeRunId) {
          assert(uuid.test(activeChatId) && uuid.test(activeRunId), "Invalid Stop target.");
          const stop = await json(`/chats/${activeChatId}/runs/${activeRunId}/stop`, {
            method: "POST",
            allowMissing: true,
            cleanup: true,
          });
          assert(!stop || stop.stopped === true, "Stop was not accepted.");
        }
        for (let attempt = 0; attempt < 10; attempt++) {
          const receipt = await readReceipt(receiptPath);
          if (receipt.state === "saved" || receipt.state === "not-admitted") {
            return { outcome: "error", reply: "", failure: "live chat timed out" };
          }
          await sleep(500);
        }
        throw new Error("Live chat timed out and its receipt did not settle.", { cause: error });
      }
    },
    async evidence(requestId) {
      assert(uuid.test(requestId));
      for (let attempt = 0; attempt < 5; attempt++) {
        const rows = readMetrics(requestId);
        if (rows.length) {
          return rows.map(({ type, facts }) => ({ type, facts: JSON.parse(facts) }));
        }
        await sleep(200);
      }
      return undefined;
    },
  };
}

export async function requireResponse(response, route, method, allowMissing = false) {
  if (allowMissing && response.status === 404) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(
      new Error(`${method} ${route.split("?")[0]} returned HTTP ${response.status}.`),
      { status: response.status },
    );
  }
  return response;
}

export async function readEvalTurn(response, onChat) {
  const result = { outcome: "incomplete", reply: "" };
  let buffer = "";
  let admitted = false;
  const line = async (raw) => {
    if (!raw.trim()) {
      return;
    }
    const event = JSON.parse(raw);
    switch (event.type) {
      case "start":
        if (!admitted && onChat && event.chatId) {
          admitted = true;
          await onChat(event.chatId, event.runId);
        }
        break;
      case "automation-proposal":
        result.proposal = event.receipt;
        break;
      case "delta":
        result.reply += event.text;
        break;
      case "done":
      case "error":
        result.outcome = event.type;
        break;
    }
  };
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const rows = (buffer + chunk).split("\n");
    buffer = rows.pop();
    for (const row of rows) {
      await line(row);
    }
  }
  await line(buffer);
  return result;
}
