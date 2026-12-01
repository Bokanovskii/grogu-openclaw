import assert from "node:assert/strict";
import { createSqliteWorkerOperationAdmission } from "../../src/infra/sqlite-worker-operation-admission.js";
import type { OpenClawStateWorkerContext } from "../../src/state/openclaw-state-worker-context.types.js";
import type { OpenClawStateWorkerOperations } from "../../src/state/openclaw-state-worker-contract.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";

export function bindProtectedAutomationJobWithAdmission(
  context: OpenClawStateWorkerContext,
  input: OpenClawStateWorkerOperations["protectedAutomations.bindJob"]["input"],
  authority: { profileId: string; assertCurrent: () => void },
) {
  const captured = structuredClone(input);
  assert.equal(captured.profileId, authority.profileId);
  const { profileId, automationId, jobId, definitionRevision } = captured;
  const facts = {
    kind: "protected-automation",
    action: "bind-job",
    profileId,
    automationId,
    jobId,
    definitionRevision,
  };
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "protectedAutomations.bindJob", input: captured }),
    {
      assertCurrent: () => authority.assertCurrent(),
      createAdmission: () => ({
        nativeLocations: [context.admission.databasePath],
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          context.admission.assertCurrent();
          authority.assertCurrent();
          assert.ok(request.stage === "transaction" || request.stage === "commit");
          assert.deepEqual(request.facts, facts);
          assert.ok(grant());
        }),
      }),
    },
  );
}
