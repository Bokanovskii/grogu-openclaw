import path from "node:path";
import { z } from "zod";
import { resolveRuntimeWorkerThreadExecArgv } from "../../src/infra/runtime-worker-url.js";
import { createOwnedWorkerTaskPool } from "../../src/infra/worker-task-pool.js";

export const healthHourMs = 3_600_000;
const dayMs = 24 * healthHourMs;
const id = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu);
const key = z.string().min(1).max(512);
const timestamp = z.int().nonnegative();
export const healthArea = z.enum(["chat", "side-chat", "automation", "research", "unknown"]);
const scope = {
  modelKey: key.optional(),
  area: healthArea.optional(),
  from: timestamp,
  to: timestamp,
};
const page = z.object({
  startedAtMs: timestamp,
  runId: id,
});
const pageQuery = {
  kind: z.literal("runs"),
  ...scope,
  cursor: page.optional(),
};
export const traceHealthSelection = z
  .union([
    z.strictObject({ kind: z.literal("overview"), from: timestamp, to: timestamp }),
    z.strictObject({ kind: z.literal("breakdown"), ...scope }),
    z.strictObject({ ...pageQuery, causeKey: key }),
    z.strictObject({ ...pageQuery, recoveredCauseKey: key }),
    z.strictObject({ kind: z.literal("run"), runId: id }),
    z.strictObject({ kind: z.literal("request"), requestId: id }),
  ])
  .refine(
    (value) => !("from" in value) || (value.to > value.from && value.to - value.from <= 7 * dayMs),
  );
export type TraceHealthSelection = z.infer<typeof traceHealthSelection>;
export type TraceHealthReply =
  | { kind: "ok"; data: Record<string, unknown> }
  | { kind: "missing" }
  | { kind: "ambiguous"; runIds: string[] };

type Surface = "overview" | "breakdown" | "runs" | "detail" | "operator";
export function readTraceHealthSelection(
  surface: Surface,
  query: URLSearchParams,
  now: number,
  runId?: string,
): TraceHealthSelection | undefined {
  if ([...query.keys()].some((name) => query.getAll(name).length !== 1)) {
    return;
  }
  let raw: unknown;
  const operatorId = surface === "operator" && (query.has("requestId") || query.has("runId"));
  if (surface === "detail") {
    if (query.size !== 0) {
      return;
    }
    raw = { kind: "run", runId };
  } else if (operatorId || (surface === "overview" && query.has("requestId"))) {
    if (query.size !== 1) {
      return;
    }
    const requestId = query.get("requestId");
    raw =
      requestId !== null
        ? { kind: "request", requestId }
        : { kind: "run", runId: query.get("runId") };
  } else {
    const extras = Object.fromEntries(query);
    if (query.has("kind")) {
      return;
    }
    for (const name of ["from", "to"] as const) {
      if (extras[name] !== undefined && !/^\d+$/u.test(extras[name])) {
        return;
      }
    }
    const to = Number(extras.to ?? now);
    const from = Number(extras.from ?? to - dayMs);
    const kind = surface === "operator" ? "overview" : surface;
    if (kind === "breakdown" && Number(query.has("modelKey")) + Number(query.has("area")) !== 1) {
      return;
    }
    if (kind === "runs" && query.has("from") !== query.has("to")) {
      return;
    }
    const cursor = extras.cursor;
    if (kind === "runs" && cursor !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,2048}$/u.test(cursor) || !query.has("from") || !query.has("to")) {
        return;
      }
      const { cursor: _, ...filters } = extras;
      const scopeKey = healthCursorScope({ ...filters, from, to });
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      } catch {
        return;
      }
      const decodedPage = page.extend({ scope: z.literal(scopeKey) }).safeParse(decoded);
      if (!decodedPage.success) {
        return;
      }
      const { startedAtMs, runId: cursorRunId } = decodedPage.data;
      raw = { ...filters, kind, from, to, cursor: { startedAtMs, runId: cursorRunId } };
    } else {
      raw = { ...extras, kind, from, to };
    }
  }
  const parsed = traceHealthSelection.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function healthCursorScope(value: {
  from: number;
  to: number;
  modelKey?: string;
  area?: string;
  causeKey?: string;
  recoveredCauseKey?: string;
}) {
  return JSON.stringify([
    value.from,
    value.to,
    value.modelKey ?? null,
    value.area ?? null,
    value.causeKey ?? null,
    value.recoveredCauseKey ?? null,
  ]);
}

export function createTraceHealthReader(stateDir: string) {
  const workerUrl = new URL("./trace-health.worker.ts", import.meta.url);
  const pool = createOwnedWorkerTaskPool<TraceHealthSelection, TraceHealthReply>({
    workerUrl,
    workerOptions: {
      execArgv: resolveRuntimeWorkerThreadExecArgv(workerUrl),
      workerData: path.resolve(stateDir, "telemetry"),
    },
    workerClass: "singleton",
  });
  return {
    read: (query: TraceHealthSelection) => pool.run(query, { timeoutMs: 30_000 }),
    close: () => pool.close(),
  };
}
