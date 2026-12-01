import { execFile } from "node:child_process";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  InvitePolicyOperation,
  InvitePolicyOutcome,
} from "../../src/state/protected-access-invites.js";
import type { ProtectedPolicyOperation } from "../../src/state/protected-policy-store.js";
import { protectedInviteOperation } from "./access-invite-store.js";
import {
  beginProtectedPolicy,
  listPendingProtectedPolicy,
  settleProtectedPolicy,
} from "./admission-store.js";

export type ProtectedPolicyResult = "synced" | "failed" | "unknown";
export type ProtectedPolicySynchronizer = (
  operation: ProtectedPolicyOperation,
) => Promise<ProtectedPolicyResult>;

function invokeFixedPolicyHelper(request: object, timeout = 90_000): Promise<unknown> {
  return new Promise((resolve) => {
    let inputFailed = false;
    const child = execFile(
      "/usr/bin/sudo",
      ["-n", "/Library/PrivilegedHelperTools/ai.grogu.protected-policy"],
      {
        encoding: "utf8",
        maxBuffer: 4096,
        timeout,
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      },
      (error, stdout) => {
        if (inputFailed) {
          resolve("unknown");
          return;
        }
        if (error) {
          resolve(error.code === "ENOENT" ? "failed" : "unknown");
          return;
        }
        try {
          resolve(JSON.parse(stdout) as unknown);
          return;
        } catch {
          // A malformed helper response cannot prove the remote write outcome.
        }
        resolve("unknown");
      },
    );
    if (!child.stdin) {
      inputFailed = true;
      return;
    }
    child.stdin.on("error", () => {
      inputFailed = true;
    });
    child.stdin.end(JSON.stringify(request));
  });
}

async function runFixedPolicyHelper(
  operation: ProtectedPolicyOperation,
): Promise<ProtectedPolicyResult> {
  const result = await invokeFixedPolicyHelper({
    revision: operation.revision,
    add: operation.desired === "approved" ? [operation.email] : [],
    remove: operation.desired === "removed" ? [operation.email] : [],
  });
  if (result === "failed") {
    return "failed";
  }
  return isRecord(result) && result.revision === operation.revision && result.status === "synced"
    ? "synced"
    : "unknown";
}

export async function supportsProtectedInvitePolicy() {
  const result = await invokeFixedPolicyHelper({ inviteProtocol: 1 }, 3_000);
  return isRecord(result) && result.inviteProtocol === 1;
}

async function synchronizeInvite(
  operation: InvitePolicyOperation,
): Promise<InvitePolicyOutcome | undefined> {
  if (operation.action === "inspect" || operation.action === "add_in_flight") {
    const result = await invokeFixedPolicyHelper({ inspect: operation.email });
    if (isRecord(result) && result.present === false) {
      return "absent";
    }
    if (operation.action === "inspect") {
      return isRecord(result) && result.present === true ? "present" : "failed";
    }
    return undefined;
  }
  if (operation.action === "adding") {
    const result = await invokeFixedPolicyHelper({ inviteAdd: operation.email });
    return isRecord(result) && (result.invite === "owned" || result.invite === "borrowed")
      ? result.invite
      : undefined;
  }
  const result = await invokeFixedPolicyHelper({
    revision: 0,
    add: [],
    remove: [operation.email],
  });
  return isRecord(result) && result.revision === 0 && result.status === "synced"
    ? "absent"
    : undefined;
}

export function createProtectedPolicySync(
  stateDir: string,
  synchronize: ProtectedPolicySynchronizer = runFixedPolicyHelper,
  invitePolicy?: (operation: InvitePolicyOperation) => Promise<InvitePolicyOutcome | undefined>,
) {
  let running: Promise<void> | undefined;
  let requested = false;
  let closing = false;
  let activeId: string | undefined;
  let activeGeneration = 0;
  let inviteInFlight = false;
  const getStatus = async () => {
    while (true) {
      const generation = activeGeneration;
      const active = activeId;
      const activeInvite = inviteInFlight;
      const queue = await listPendingProtectedPolicy(stateDir);
      if (generation !== activeGeneration) {
        continue;
      }
      if (activeInvite && queue.blocked && queue.blockedPersonId === undefined) {
        return { blocked: false };
      }
      if (
        active &&
        queue.blockedPersonId === active &&
        queue.operations.some(
          (operation) => operation.id === active && operation.state === "pending",
        )
      ) {
        return { blocked: false };
      }
      return { blocked: queue.blocked, blockedPersonId: queue.blockedPersonId };
    }
  };
  const drain = async () => {
    while (requested) {
      if (closing) {
        return;
      }
      requested = false;
      if (invitePolicy) {
        inviteInFlight = true;
        activeGeneration++;
        try {
          const invite = await protectedInviteOperation(stateDir, { kind: "takePolicy" });
          if (invite && typeof invite === "object" && "action" in invite) {
            const outcome = await invitePolicy(invite);
            if (outcome === undefined) {
              return;
            }
            await protectedInviteOperation(stateDir, {
              kind: "settlePolicy",
              operation: invite,
              outcome,
            });
            requested = true;
            continue;
          }
        } finally {
          inviteInFlight = false;
          activeGeneration++;
        }
      }
      const queue = await listPendingProtectedPolicy(stateDir);
      if (queue.blocked || queue.operations.some((operation) => operation.state === "unknown")) {
        requested = false;
        return;
      }

      for (const candidate of queue.operations) {
        if (closing) {
          return;
        }
        const fresh = await listPendingProtectedPolicy(stateDir);
        if (fresh.blocked) {
          requested = false;
          return;
        }
        const current = fresh.operations.find(
          (operation) =>
            operation.id === candidate.id &&
            operation.revision === candidate.revision &&
            operation.state === "pending",
        );
        if (!current) {
          continue;
        }
        activeId = current.id;
        activeGeneration++;
        try {
          if (!(await beginProtectedPolicy(stateDir, current))) {
            continue;
          }
          const state = await synchronize(current);
          await settleProtectedPolicy(stateDir, {
            id: current.id,
            email: current.email,
            revision: current.revision,
            state,
          });
          if (state === "unknown") {
            return;
          }
        } finally {
          activeId = undefined;
          activeGeneration++;
        }
      }
    }
  };
  const trigger = () => {
    if (closing) {
      return;
    }
    requested = true;
    if (!running) {
      running = drain()
        .catch(() => {
          process.stderr.write("Alcove policy synchronization could not finish.\n");
        })
        .finally(() => {
          running = undefined;
          if (requested && !closing) {
            trigger();
          }
        });
    }
    return running;
  };
  const sweep = invitePolicy ? setInterval(trigger, 30_000) : undefined;
  sweep?.unref();
  return {
    trigger,
    isInFlight: (id: string) => activeId === id,
    getStatus,
    stop: async () => {
      closing = true;
      clearInterval(sweep);
      await running;
    },
  };
}

export function createProtectedInviteAwarePolicySync(stateDir: string, enabled: boolean) {
  return createProtectedPolicySync(
    stateDir,
    runFixedPolicyHelper,
    enabled ? synchronizeInvite : undefined,
  );
}
