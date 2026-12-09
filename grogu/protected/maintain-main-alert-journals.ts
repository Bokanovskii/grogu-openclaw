import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { isProtectedAdmissionCurrent, listProtectedAdmissions } from "./admission-store.js";
import { admitProtectedPhysicalAgentStorage } from "./agent-storage.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { createProtectedChats } from "./chats.js";
import { refuseMaintenance, withOfflineProtectedState } from "./maintain-member.js";
import { protectedMaxFileBytes, type parseRuntimeSettings } from "./settings.js";

const id = Type.String({ pattern: "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$" });
const target = Type.Object(
  { profileId: id, chatId: id, lifecycleRevision: id, generation: id },
  { additionalProperties: false },
);
const inputSchema = Type.Object(
  { apply: Type.Optional(Type.Array(target, { minItems: 1, maxItems: 200 })) },
  { additionalProperties: false },
);

export async function maintainMainAlertJournals(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
) {
  if (!Value.Check(inputSchema, input)) {
    refuseMaintenance(
      "invalid_input",
      "Supply {} to inspect, or apply with exact targets from the inventory.",
    );
  }
  const { stateDir, accessIssuer } = settings;
  return withOfflineProtectedState(
    stateDir,
    "resetting Main alert journals",
    async ({ owner, workerContext, storageEncryption }) => {
      const assertCurrent = () => {
        owner.assertCurrent();
        workerContext.admission.assertCurrent();
      };
      const members = new Map(
        (await listProtectedAdmissions(stateDir)).flatMap((member) =>
          member.status === "approved" &&
          member.issuer === accessIssuer &&
          member.profileId &&
          member.subject
            ? [
                [
                  member.profileId,
                  { ...member, profileId: member.profileId, subject: member.subject },
                ] as const,
              ]
            : [],
        ),
      );
      assertCurrent();
      admitProtectedPhysicalAgentStorage(assertCurrent);
      const usersRoot = await root(path.join(stateDir, "users"));
      const chats = createProtectedChats({
        stateDir,
        agentCatalog: createProtectedAgentCatalog(),
        maxChatsPerUser: 100,
        maxFileBytes: protectedMaxFileBytes,
        usersRoot,
        encryption: storageEncryption,
      });
      if (!input.apply) {
        const affected = [];
        for (const profileId of members.keys()) {
          const record = await chats.inspectMainAlertJournal({ profileId, assertCurrent });
          if (record) {
            affected.push(record);
          }
        }
        return { dryRun: true, affected };
      }
      if (
        new Set(input.apply.map(({ profileId }) => profileId)).size !== input.apply.length ||
        input.apply.some(({ profileId }) => !members.has(profileId))
      ) {
        refuseMaintenance(
          "invalid_target",
          "Apply requires distinct, active members from the inventory.",
        );
      }
      const results = [];
      for (const { profileId, ...plan } of input.apply) {
        const member = members.get(profileId)!;
        const authority = {
          profileId,
          assertCurrent,
          async revalidate() {
            assertCurrent();
            if (!(await isProtectedAdmissionCurrent(stateDir, member))) {
              refuseMaintenance(
                "member_inactive",
                "The member's admission changed. Run the inventory again.",
              );
            }
            assertCurrent();
          },
        };
        const files = await createAuthorizedUserFiles({
          usersRoot,
          profileId,
          assertCurrent,
          maxBytes: protectedMaxFileBytes,
          encryption: storageEncryption,
        });
        try {
          const status = await chats.resetMainAlertJournal(authority, plan, files);
          results.push({ profileId, chatId: plan.chatId, status });
        } finally {
          files.dispose();
        }
      }
      return { dryRun: false, results };
    },
  );
}
