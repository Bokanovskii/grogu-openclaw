import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
} from "../../src/infra/sqlite-worker-operation-admission.js";
import {
  executeOpenClawStateWorker,
  runOpenClawStateWorkerOperation,
} from "../../src/state/openclaw-state-worker-store.js";
import type { InviteOperation } from "../../src/state/protected-access-invites.js";
import { ProtectedError } from "./errors.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type WithoutClock<T> = T extends { now: number } ? Omit<T, "now"> : never;
type Operation = WithoutClock<InviteOperation>;

export function protectedInviteOperation(
  stateDir: string,
  input: Operation,
  assertCurrent: () => void = () => {},
  onClaim: (subject: string) => void = () => {},
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const command = { type: "protectedAccess.invite", input: { ...input, now: Date.now() } } as const;
  if (input.kind === "list" || input.kind === "status") {
    return executeOpenClawStateWorker(context, command);
  }
  const assert = () => {
    context.admission.assertCurrent();
    assertCurrent();
  };
  return runOpenClawStateWorkerOperation(context, (scope) => scope.execute(command), {
    assertCurrent: assert,
    createAdmission: () => {
      const admission = createSqliteWorkerOperationAdmission((request, grant) => {
        assert();
        const facts = request.facts;
        if (
          input.kind === "claim" &&
          request.stage === "commit" &&
          typeof facts === "object" &&
          facts !== null &&
          "status" in facts &&
          facts.status === "new-claim" &&
          "deadline" in facts &&
          typeof facts.deadline === "number"
        ) {
          if (Date.now() >= facts.deadline) {
            throw new ProtectedError(
              410,
              "invite_unavailable",
              "This invite is no longer available.",
            );
          }
        } else if (facts !== input.kind) {
          throw new Error("The access invite lost its write authority.");
        }
        grant();
      });
      if (input.kind === "claim") {
        observeSqliteWorkerCommittedFacts(admission, ({ facts }) => {
          if (
            typeof facts === "object" &&
            facts !== null &&
            "status" in facts &&
            facts.status === "new-claim"
          ) {
            onClaim(input.subject);
          }
        });
      }
      return { nativeLocations: [context.admission.databasePath], admission };
    },
  });
}
