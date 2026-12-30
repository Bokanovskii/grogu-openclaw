import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { selectActiveProtectedMember } from "./protected-admission-current.js";

export type ShareCardLabelTables = {
  protected_chat_share_card_labels: { share_id: string; label: string };
  protected_artifact_share_card_labels: { artifact_id: string; label: string };
};

export function sanitizeShareCardLabel(title: string): string {
  const clean = title.replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").trim();
  const characters = [...clean];
  return characters.length > 80 ? `${characters.slice(0, 79).join("")}…` : clean;
}

export const shareCardLabelReadOperations = {
  "shareCardLabel.read": (input: { kind: "s" | "f"; id: string }, db: DatabaseSync) => {
    const schema = getAdmittedSqliteSchemaFacts(db);
    if (!schema) {
      throw new Error("Share card labels require an admitted database.");
    }
    const table =
      input.kind === "s"
        ? "protected_chat_share_card_labels"
        : "protected_artifact_share_card_labels";
    const queries = getNodeSqliteKysely<
      ShareCardLabelTables & {
        protected_chat_shares: { share_id: string; owner_profile_id: string };
        protected_artifact_shares: { artifact_id: string; owner_profile_id: string };
        protected_artifacts: { profile_id: string; id: string; current_json: string | null };
      }
    >(db);
    const query =
      input.kind === "s"
        ? queries
            .selectFrom("protected_chat_share_card_labels as card")
            .innerJoin("protected_chat_shares as share", "share.share_id", "card.share_id")
            .select("card.label")
            .where("card.share_id", "=", input.id)
            .where(({ exists, ref }) =>
              exists(selectActiveProtectedMember(db, ref("share.owner_profile_id"))),
            )
        : queries
            .selectFrom("protected_artifact_share_card_labels as card")
            .innerJoin(
              "protected_artifact_shares as share",
              "share.artifact_id",
              "card.artifact_id",
            )
            .innerJoin("protected_artifacts as file", (join) =>
              join
                .onRef("file.profile_id", "=", "share.owner_profile_id")
                .onRef("file.id", "=", "card.artifact_id"),
            )
            .select("card.label")
            .where("card.artifact_id", "=", input.id)
            .where("file.current_json", "is not", null)
            .where(({ exists, ref }) =>
              exists(selectActiveProtectedMember(db, ref("share.owner_profile_id"))),
            );
    return {
      type: "shareCardLabel.read" as const,
      label:
        schema.tables.has(table) && schema.tables.has("protected_admissions")
          ? executeSqliteQuerySync(db, query).rows[0]?.label
          : undefined,
    };
  },
};
