import { z } from "zod";
import { protectedTelemetryRetentionMs, type TelemetryWrite } from "./telemetry-contract.js";

const counter = z.int().nonnegative();
const sample = z
  .strictObject({
    sampleId: z.uuid(),
    sampledAtMs: counter,
    boot: z.boolean(),
    anonymousBytes: counter,
    kernelBytes: counter,
    pressureSomeBasisPoints: counter.max(10_000),
    pressureFullBasisPoints: counter.max(10_000),
    oomKills: counter,
    sampleSeriesId: z.uuid(),
    openWorkspaces: counter,
    idleWorkspaces: counter,
    balloonTargetBytes: counter.nullable(),
    hostFreeBytes: counter.nullable(),
  })
  .refine((value) => value.idleWorkspaces <= value.openWorkspaces);
const samples = z.array(sample).max(2);

export function createWorkerMemoryRecorder(write: (batch: TelemetryWrite) => Promise<void>) {
  let writing = false;
  let recorded = new Set<string>();
  return async (input: unknown) => {
    if (writing) {
      return;
    }
    const observed = samples.safeParse(input);
    if (!observed.success) {
      console.warn("[protected-telemetry] invalid worker memory sample");
      return;
    }
    const batch: TelemetryWrite = { traces: [], spans: [], events: [] };
    const now = Date.now();
    const current = new Set<string>();
    for (const value of observed.data) {
      const { sampleId: id, sampledAtMs: at } = value;
      if (current.has(id)) {
        continue;
      }
      current.add(id);
      if (recorded.has(id) || at < now - protectedTelemetryRetentionMs) {
        continue;
      }
      batch.traces.push({
        trace_id: id,
        request_id: null,
        feature: "worker.memory",
        trigger: null,
        started_at_ms: at,
        ended_at_ms: at,
        outcome: "complete",
      });
      batch.events.push({
        event_id: id,
        trace_id: id,
        span_id: null,
        at_ms: at,
        recorded_at_ms: now,
        source: "worker",
        type: "worker.memory",
        schema_version: 1,
        phase: null,
        reason: null,
        http_status: null,
        facts: {
          boot: value.boot,
          anonymous_bytes: value.anonymousBytes,
          kernel_bytes: value.kernelBytes,
          pressure_some_basis_points: value.pressureSomeBasisPoints,
          pressure_full_basis_points: value.pressureFullBasisPoints,
          oom_kills_since_boot: value.oomKills,
          sample_series_id: value.sampleSeriesId,
          open_workspaces: value.openWorkspaces,
          idle_workspaces: value.idleWorkspaces,
          balloon_target_bytes: value.balloonTargetBytes,
          host_free_bytes: value.hostFreeBytes,
        },
      });
    }
    if (!batch.events.length) {
      return;
    }
    writing = true;
    // The writer owns replay once it accepts the batch, even when the write rejects.
    recorded = current;
    try {
      await write(batch);
    } finally {
      writing = false;
    }
  };
}
