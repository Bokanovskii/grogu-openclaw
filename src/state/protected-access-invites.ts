import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";
import {
  ensureProtectedAdmissionSchema,
  protectedInvitePolicyRevision,
  type ProtectedAdmissionDatabase,
} from "./protected-admission.js";

const inviteLifetimeMs = 24 * 60 * 60_000;
const setupLifetimeMs = 15 * 60_000;
const maxOpen = 16;
const maxRetained = 64;

type InviteRow = {
  id: string;
  token_hash: string;
  issuer: string;
  created_at: number;
  expires_at: number;
  retention_until: number;
  status: "active" | "claimed" | "revoked";
  setup_hash: string | null;
  setup_email: string | null;
  setup_deadline: number | null;
  setup_state: "inspect" | "adding" | "add_in_flight" | "borrowed" | "owned" | "removing" | null;
  claimed_subject: string | null;
};

const ensureSchema = createOpenClawStateSchemaEnsurer({
  table: "protected_access_invites",
  operationLabel: "protected.access-invite.schema",
});
const queries = (db: DatabaseSync) =>
  getNodeSqliteKysely<ProtectedAdmissionDatabase & { protected_access_invites: InviteRow }>(db);
const noSetup = {
  setup_hash: null,
  setup_email: null,
  setup_deadline: null,
  setup_state: null,
} as const;

type InviteRead = { kind: "list"; issuer: string } | { kind: "status"; hash: string };
type InviteWrite =
  | { kind: "create"; issuer: string; tokenHash: string }
  | { kind: "revoke"; issuer: string; id: string }
  | { kind: "preservePolicyEntry"; issuer: string; id: string }
  | { kind: "start"; issuer: string; tokenHash: string; hash: string; email: string }
  | { kind: "cancel"; hash: string }
  | { kind: "claim"; hash: string; issuer: string; subject: string; email: string }
  | { kind: "takePolicy" }
  | { kind: "settlePolicy"; operation: InvitePolicyOperation; outcome: InvitePolicyOutcome };
export type InviteOperation = (InviteRead | InviteWrite) & { now: number };
export type InvitePolicyOperation = {
  email: string;
  action: "inspect" | "adding" | "add_in_flight" | "removing";
};
export type InvitePolicyOutcome = "absent" | "present" | "owned" | "borrowed" | "failed";

function isSetupLive(row: InviteRow, now: number) {
  return row.status === "active" && now < row.expires_at && now < (row.setup_deadline ?? 0);
}

function view(row: InviteRow, now: number) {
  return {
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    status:
      row.status !== "active"
        ? row.status
        : now >= row.expires_at
          ? ("expired" as const)
          : isSetupLive(row, now)
            ? ("setup_pending" as const)
            : ("active" as const),
  };
}

function setup(row: InviteRow | undefined, now: number) {
  if (!row || !isSetupLive(row, now) || row.setup_deadline === null) {
    return "unavailable" as const;
  }
  return row.setup_state === "owned" || row.setup_state === "borrowed"
    ? ({ status: "ready", expiresAt: row.setup_deadline, signInPath: "/?setup=invite" } as const)
    : ({ status: "preparing", expiresAt: row.setup_deadline } as const);
}

function readInvite(db: DatabaseSync, input: InviteRead & { now: number }) {
  const q = queries(db);
  if (input.kind === "list") {
    const rows = executeSqliteQuerySync(
      db,
      q
        .selectFrom("protected_access_invites")
        .selectAll()
        .where("issuer", "=", input.issuer)
        .orderBy("created_at", "desc")
        .limit(maxRetained),
    ).rows;
    return rows.map((row) => view(row, input.now));
  }
  const row = executeSqliteQuerySync(
    db,
    q.selectFrom("protected_access_invites").selectAll().where("setup_hash", "=", input.hash),
  ).rows[0];
  return setup(row, input.now);
}

function updateInvite(db: DatabaseSync, id: string, values: Partial<InviteRow>) {
  executeSqliteQuerySync(
    db,
    queries(db).updateTable("protected_access_invites").set(values).where("id", "=", id),
  );
}

function membershipUsingEmail(db: DatabaseSync, email: string) {
  return executeSqliteQuerySync(
    db,
    queries(db)
      .selectFrom("protected_admissions")
      .select(["id", "status"])
      .where("email", "=", email),
  ).rows[0];
}

function takeInvitePolicy(db: DatabaseSync, now: number): InvitePolicyOperation | undefined {
  const q = queries(db);
  const barrier = executeSqliteQuerySync(
    db,
    q.selectFrom("protected_policy_barrier").select(["email", "revision"]).where("id", "=", 1),
  ).rows[0];
  if (barrier && barrier.revision !== protectedInvitePolicyRevision) {
    return undefined;
  }
  const candidates = executeSqliteQuerySync(
    db,
    q
      .selectFrom("protected_access_invites")
      .selectAll()
      .where("setup_email", "is not", null)
      .where("status", "!=", "claimed")
      .orderBy("created_at")
      .limit(maxRetained),
  ).rows;
  for (const row of candidates) {
    const email = row.setup_email;
    if (email === null || (barrier && barrier.email !== email)) {
      continue;
    }
    let action: InvitePolicyOperation["action"];
    if (row.setup_state === "adding" && isSetupLive(row, now)) {
      updateInvite(db, row.id, { setup_state: "add_in_flight" });
      action = "adding";
    } else if (row.setup_state === "add_in_flight") {
      // Only a confirmed add receipt establishes ownership of an exact address.
      action = "add_in_flight";
    } else if (row.setup_state === "removing") {
      action = "removing";
    } else if (!isSetupLive(row, now)) {
      if (row.setup_state !== "owned" || membershipUsingEmail(db, email)?.status === "approved") {
        updateInvite(db, row.id, noSetup);
        continue;
      }
      updateInvite(db, row.id, { setup_state: "removing" });
      action = "removing";
    } else if (row.setup_state === "inspect") {
      if (membershipUsingEmail(db, email)) {
        updateInvite(db, row.id, { setup_state: "borrowed" });
        if (barrier) {
          executeSqliteQuerySync(db, q.deleteFrom("protected_policy_barrier").where("id", "=", 1));
        }
        continue;
      }
      action = "inspect";
    } else {
      continue;
    }
    if (!barrier) {
      executeSqliteQuerySync(
        db,
        q.insertInto("protected_policy_barrier").values({
          id: 1,
          email,
          revision: protectedInvitePolicyRevision,
        }),
      );
    }
    return { action, email };
  }
  if (barrier) {
    // An inspect is read-only and the reservation expired while it was fenced.
    executeSqliteQuerySync(
      db,
      q
        .deleteFrom("protected_policy_barrier")
        .where("id", "=", 1)
        .where("revision", "=", protectedInvitePolicyRevision),
    );
  }
  executeSqliteQuerySync(
    db,
    q
      .deleteFrom("protected_access_invites")
      .where("retention_until", "<=", now)
      .where((eb) => eb.or([eb("setup_email", "is", null), eb("status", "=", "claimed")])),
  );
  return undefined;
}

function settleInvitePolicy(
  db: DatabaseSync,
  input: Extract<InviteWrite, { kind: "settlePolicy" }> & { now: number },
) {
  const q = queries(db);
  const { action, email } = input.operation;
  const barrier = executeSqliteQuerySync(
    db,
    q
      .selectFrom("protected_policy_barrier")
      .select("id")
      .where("id", "=", 1)
      .where("revision", "=", protectedInvitePolicyRevision)
      .where("email", "=", email),
  ).rows[0];
  const row = executeSqliteQuerySync(
    db,
    q.selectFrom("protected_access_invites").selectAll().where("setup_email", "=", email),
  ).rows[0];
  const expected = action === "adding" ? "add_in_flight" : action;
  if (!barrier || !row || row.setup_state !== expected) {
    throw new Error("The access invite lost its policy operation.");
  }
  const validOutcome =
    action === "inspect"
      ? input.outcome === "absent" || input.outcome === "present" || input.outcome === "failed"
      : action === "adding"
        ? input.outcome === "owned" || input.outcome === "borrowed"
        : input.outcome === "absent";
  if (!validOutcome) {
    throw new Error("The access invite received invalid policy settlement.");
  }
  if (action === "inspect" && input.outcome === "absent" && isSetupLive(row, input.now)) {
    // The durable absent baseline precedes the external write.
    updateInvite(db, row.id, { setup_state: "adding" });
    return;
  }
  updateInvite(
    db,
    row.id,
    action === "adding" && input.outcome === "owned"
      ? { setup_state: "owned" }
      : (action === "adding" && input.outcome === "borrowed") ||
          (action === "inspect" && input.outcome === "present" && isSetupLive(row, input.now))
        ? { setup_state: "borrowed" }
        : noSetup,
  );
  executeSqliteQuerySync(db, q.deleteFrom("protected_policy_barrier").where("id", "=", 1));
}

function writeInvite(db: DatabaseSync, input: InviteWrite & { now: number }) {
  const q = queries(db);
  const { now } = input;
  if (input.kind === "takePolicy") {
    return takeInvitePolicy(db, now);
  }
  if (input.kind === "settlePolicy") {
    return settleInvitePolicy(db, input);
  }
  if (input.kind === "create") {
    const counts = executeSqliteQuerySync(
      db,
      q.selectFrom("protected_access_invites").select(["status", "expires_at"]).limit(maxRetained),
    ).rows;
    if (
      counts.length >= maxRetained ||
      counts.filter((row) => row.status === "active" && row.expires_at > now).length >= maxOpen
    ) {
      return "limit" as const;
    }
    const row: InviteRow = {
      id: randomUUID(),
      token_hash: input.tokenHash,
      issuer: input.issuer,
      status: "active",
      created_at: now,
      expires_at: now + inviteLifetimeMs,
      retention_until: now + inviteLifetimeMs * 2,
      ...noSetup,
      claimed_subject: null,
    };
    executeSqliteQuerySync(db, q.insertInto("protected_access_invites").values(row));
    return view(row, now);
  }
  if (input.kind === "revoke" || input.kind === "preservePolicyEntry") {
    const row = executeSqliteQuerySync(
      db,
      q
        .selectFrom("protected_access_invites")
        .selectAll()
        .where("id", "=", input.id)
        .where("issuer", "=", input.issuer),
    ).rows[0];
    if (!row) {
      return "unavailable" as const;
    }
    if (input.kind === "preservePolicyEntry") {
      if (row.status !== "revoked" || row.setup_state !== "add_in_flight" || !row.setup_email) {
        return "unavailable" as const;
      }
      const released = executeSqliteQuerySync(
        db,
        q
          .deleteFrom("protected_policy_barrier")
          .where("id", "=", 1)
          .where("revision", "=", protectedInvitePolicyRevision)
          .where("email", "=", row.setup_email),
      );
      if (Number(released.numAffectedRows ?? 0) !== 1) {
        return "unavailable" as const;
      }
      updateInvite(db, row.id, noSetup);
      return "preserved" as const;
    }
    if (row.status === "claimed") {
      return "claimed" as const;
    }
    updateInvite(db, row.id, { status: "revoked" });
    return "revoked" as const;
  }
  if (input.kind === "start") {
    const row = executeSqliteQuerySync(
      db,
      q
        .selectFrom("protected_access_invites")
        .selectAll()
        .where("token_hash", "=", input.tokenHash)
        .where("issuer", "=", input.issuer),
    ).rows[0];
    if (!row || row.status !== "active" || now >= row.expires_at) {
      return "unavailable" as const;
    }
    if (row.setup_hash) {
      return row.setup_hash === input.hash && row.setup_email === input.email
        ? setup(row, now)
        : ("busy" as const);
    }
    if (
      executeSqliteQuerySync(
        db,
        q
          .selectFrom("protected_access_invites")
          .select("id")
          .where((eb) =>
            eb.or([eb("setup_hash", "=", input.hash), eb("setup_email", "=", input.email)]),
          ),
      ).rows[0]
    ) {
      return "unavailable" as const;
    }
    const expiresAt = Math.min(row.expires_at, now + setupLifetimeMs);
    updateInvite(db, row.id, {
      setup_hash: input.hash,
      setup_email: input.email,
      setup_deadline: expiresAt,
      setup_state: "inspect",
    });
    return { status: "preparing", expiresAt } as const;
  }
  const row = executeSqliteQuerySync(
    db,
    q.selectFrom("protected_access_invites").selectAll().where("setup_hash", "=", input.hash),
  ).rows[0];
  if (input.kind === "cancel") {
    if (row?.status === "active") {
      updateInvite(db, row.id, { setup_deadline: now });
    }
    return "canceled" as const;
  }
  if (!row || row.issuer !== input.issuer || row.status === "revoked") {
    return "unavailable" as const;
  }
  const bySubject = executeSqliteQuerySync(
    db,
    q
      .selectFrom("protected_admissions")
      .select(["id", "email", "status"])
      .where("issuer", "=", input.issuer)
      .where("subject", "=", input.subject),
  ).rows[0];
  if (row.status === "claimed") {
    return row.claimed_subject === input.subject &&
      bySubject?.email === input.email &&
      now < row.retention_until &&
      bySubject?.id === row.id &&
      bySubject.status === "approved"
      ? ("claimed" as const)
      : ("unavailable" as const);
  }
  if (!isSetupLive(row, now)) {
    return "unavailable" as const;
  }
  if (row.setup_email !== input.email) {
    return "mismatch" as const;
  }
  if (row.setup_state !== "owned" && row.setup_state !== "borrowed") {
    return "pending" as const;
  }
  if (bySubject || membershipUsingEmail(db, input.email)) {
    return "unavailable" as const;
  }
  executeSqliteQuerySync(
    db,
    q.insertInto("protected_admissions").values({
      id: row.id,
      email: input.email,
      issuer: input.issuer,
      subject: input.subject,
      profile_id: null,
      last_active_at: null,
      status: "approved",
      revision: 1,
      created_at: now,
      updated_at: now,
    }),
  );
  executeSqliteQuerySync(
    db,
    q.insertInto("protected_policy_sync").values({
      admission_id: row.id,
      revision: 1,
      state: "synced",
    }),
  );
  updateInvite(db, row.id, {
    status: "claimed",
    claimed_subject: input.subject,
    retention_until: now + inviteLifetimeMs,
    setup_email: null,
    setup_state: null,
    setup_deadline: null,
  });
  return { status: "new-claim", deadline: row.setup_deadline! } as const;
}

export function runProtectedInviteOperation(
  database: OpenClawStateDatabase,
  input: InviteOperation,
) {
  ensureProtectedAdmissionSchema(database);
  ensureSchema({ database, path: database.path });
  if (input.kind === "list" || input.kind === "status") {
    return readInvite(database.db, input);
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: input.kind });
      const current = { ...input, now: Math.max(input.now, Date.now()) };
      const result = writeInvite(db, current);
      requestSqliteWorkerOperationAdmission({
        stage: "commit",
        facts:
          result &&
          typeof result === "object" &&
          "status" in result &&
          result.status === "new-claim"
            ? result
            : input.kind,
      });
      deferSqliteWorkerCommitReceipt(db, result);
      return result;
    },
    { path: database.path },
    { operationLabel: "protected.access-invite.update" },
  );
}
