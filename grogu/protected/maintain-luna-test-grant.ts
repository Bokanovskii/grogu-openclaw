import { randomUUID } from "node:crypto";
import { PROTECTED_MODEL_ACCOUNT_TEST_MODEL } from "../../packages/gateway-protocol/src/protected-model-accounts.js";
import { userModelAccountGrantStorageBytes } from "../../src/state/user-model-account-grants.js";
import { isProtectedAdmissionCurrent, listProtectedAdmissions } from "./admission-store.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { storageEntryOverheadBytes } from "./capacity.js";
import { protectedTestClientSubject } from "./identity.js";
import { refuseMaintenance as refuse, withOfflineProtectedMember } from "./maintain-member.js";
import { createProtectedModelAccounts } from "./model-accounts.js";
import { createProtectedCopilotModelLookup } from "./models.js";
import { readOwnerCopilotDelegationCredential, type parseRuntimeSettings } from "./settings.js";

export async function maintainLunaTestGrant(
  settings: ReturnType<typeof parseRuntimeSettings>,
  operation: "grant" | "revoke",
) {
  const { stateDir, testClientId } = settings;
  if (
    !settings.ownerSubject ||
    !testClientId ||
    (operation === "grant" && !settings.memberScripts)
  ) {
    refuse(
      "test_grant_unavailable",
      "Configure the owner, test identity, and confined worker first.",
    );
  }
  const subject = protectedTestClientSubject(testClientId);
  return withOfflineProtectedMember(
    settings,
    { configuredOwner: true },
    "Luna test grant maintenance",
    async ({ authority, openStorage, assertCurrent }) => {
      const ownerCopilotDelegation = await readOwnerCopilotDelegationCredential(
        settings.ownerCopilotDelegationCredentialFile,
      );
      assertCurrent();
      const admission = (await listProtectedAdmissions(stateDir)).find(
        (entry) =>
          entry.issuer === settings.accessIssuer &&
          entry.subject === subject &&
          entry.profileId &&
          (operation === "revoke" || entry.status === "approved"),
      );
      if (!admission?.profileId || admission.profileId === authority.profileId) {
        refuse("test_grant_unavailable", "The configured test identity has no bound test profile.");
      }
      const recipient = { ...admission, subject, profileId: admission.profileId };
      const revalidate = async () => {
        await authority.revalidate();
        if (operation === "grant" && !(await isProtectedAdmissionCurrent(stateDir, recipient))) {
          refuse("test_grant_unavailable", "The approved test profile changed.");
        }
        assertCurrent();
      };
      const scoped = { ...authority, revalidate };
      const accounts = createProtectedModelAccounts(stateDir, () => assertCurrent(), {
        token: ownerCopilotDelegation.token,
        async resolveOwnerProfileId() {
          await authority.revalidate();
          return authority.profileId;
        },
      });
      if (operation === "revoke") {
        let cursor: string | undefined;
        const matches: string[] = [];
        do {
          const page = await accounts.listGrants(scoped, cursor);
          for (const grant of page.grants) {
            if (
              grant.grantor.personId === authority.profileId &&
              grant.recipient.personId === recipient.profileId &&
              grant.modelId === PROTECTED_MODEL_ACCOUNT_TEST_MODEL
            ) {
              matches.push(grant.id);
            }
          }
          cursor = page.nextCursor;
        } while (cursor);
        let revoked = false;
        for (const grantId of matches) {
          if (await accounts.revokeGrant(scoped, grantId)) {
            revoked = true;
          }
        }
        return { operation, status: revoked ? "revoked" : "absent" } as const;
      }
      const account = await accounts.prepareDelegationOwner(scoped);
      const models = await createProtectedCopilotModelLookup()(account.credential, {
        profileId: account.requestProfileId,
        signal: AbortSignal.timeout(60_000),
        assertCurrent: account.assertCurrent,
        revalidate: account.revalidateOwnSelection,
      });
      if (
        !models.some(
          ({ model, definition }) =>
            model.id === PROTECTED_MODEL_ACCOUNT_TEST_MODEL &&
            definition.api === "openai-responses",
        )
      ) {
        refuse(
          "test_grant_unavailable",
          "The owner's delegation account does not offer GPT-6 Luna.",
        );
      }
      const { storage, limit } = await openStorage(createProtectedAgentCatalog());
      const input = {
        profileId: authority.profileId,
        recipientProfileId: recipient.profileId,
        modelId: PROTECTED_MODEL_ACCOUNT_TEST_MODEL,
        grantId: randomUUID(),
        now: Date.now(),
        storageOverheadBytes: storageEntryOverheadBytes,
      };
      const reservation = await storage.reserveStoredData(
        authority.profileId,
        assertCurrent,
        userModelAccountGrantStorageBytes(input),
        await limit(),
      );
      const result = await accounts.createGrant(
        {
          ...scoped,
          assertCurrent: account.assertCurrent,
          revalidate: account.revalidateOwnSelection,
        },
        input,
      );
      if (!result) {
        reservation.release();
        refuse("test_grant_unavailable", "The Luna test grant could not be saved.");
      }
      reservation.settle(result);
      return {
        operation,
        status: result.created || result.regranted ? "granted" : "present",
      } as const;
    },
  );
}
