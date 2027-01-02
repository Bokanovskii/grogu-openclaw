import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { registerOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  autoMigrateLegacyStateDir,
  confirm,
  createDoctorRuntime,
  mockDoctorConfigSnapshot,
  readConfigFileSnapshot,
} from "./doctor.e2e-harness.js";

let doctorCommand: typeof import("./doctor.js").doctorCommand;

describe("doctor database schema preflight", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ doctorCommand } = await import("./doctor.js"));
    vi.clearAllMocks();
  });

  it("refuses a newer shared database before asking to change state", async () => {
    writeStateSchemaVersion(OPENCLAW_STATE_SCHEMA_VERSION + 1);
    mockDoctorConfigSnapshot();
    const statePath = resolveOpenClawStateSqlitePath(process.env);
    const original = fs.readFileSync(statePath);

    await expect(doctorCommand(createDoctorRuntime())).rejects.toThrow(
      /Doctor refused to continue.*database schema.*newer than this build/iu,
    );

    expect(confirm).not.toHaveBeenCalled();
    expect(autoMigrateLegacyStateDir).not.toHaveBeenCalled();
    expect(readConfigFileSnapshot).not.toHaveBeenCalled();
    expect(fs.readFileSync(statePath)).toEqual(original);
    expect(fs.readdirSync(path.dirname(statePath))).toEqual([path.basename(statePath)]);
  });

  it("refuses newer agent schemas before trying to migrate them", async () => {
    writeNewerAgentSchema();
    mockDoctorConfigSnapshot();

    await expect(doctorCommand(createDoctorRuntime())).rejects.toThrow(
      /Doctor refused to continue.*database schema.*newer than this build/iu,
    );

    expect(confirm).not.toHaveBeenCalled();
    expect(autoMigrateLegacyStateDir).not.toHaveBeenCalled();
    expect(readConfigFileSnapshot).not.toHaveBeenCalled();
  });

  it("diagnoses an unreadable shared state database", async () => {
    const statePath = resolveOpenClawStateSqlitePath(process.env);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "not a sqlite database");
    mockDoctorConfigSnapshot();

    const failure = await doctorCommand(createDoctorRuntime(), { nonInteractive: true }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(statePath);
    expect((failure as Error).message).toMatch(/file is not a database/iu);
    expect((failure as Error).message).toContain("left unchanged");
    expect((failure as Error).message).toContain("restore this file from a verified backup");
    expect((failure as Error).message).toContain("Stop OpenClaw processes");
    expect((failure as Error).message).not.toContain("openclaw doctor --fix");
    expect(fs.readFileSync(statePath, "utf8")).toBe("not a sqlite database");
    expect(autoMigrateLegacyStateDir).not.toHaveBeenCalled();
    expect(readConfigFileSnapshot).not.toHaveBeenCalled();
  });
});

function writeStateSchemaVersion(version: number): void {
  writeSchemaVersion(resolveOpenClawStateSqlitePath(process.env), version);
}

function writeNewerAgentSchema(): void {
  // Establish a fresh installation before adding the incompatible agent database.
  openOpenClawStateDatabase();
  const agentPath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
  writeSchemaVersion(agentPath, OPENCLAW_AGENT_SCHEMA_VERSION + 1);
  registerOpenClawAgentDatabase({ agentId: "main", path: agentPath });
}

function writeSchemaVersion(statePath: string, version: number): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(statePath);
  try {
    database.exec(`PRAGMA user_version = ${version};`);
  } finally {
    database.close();
  }
}
