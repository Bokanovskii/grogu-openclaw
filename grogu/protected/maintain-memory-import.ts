import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  authorizedUserFilesDirectory,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
import { redactSensitiveText } from "../../src/logging/redact.js";
import { createProtectedAgentCatalog } from "./agents.js";
import {
  maintenanceEmail,
  refuseMaintenance as refuse,
  withOfflineProtectedMember,
} from "./maintain-member.js";
import { createProtectedMemberMemory } from "./member-memory.js";
import type { parseRuntimeSettings } from "./settings.js";

const maxExportBytes = 4 * 1024 * 1024;
const maxNoteBytes = 256 * 1024;
const maxNotes = 500;
/** Imported notes stay separate, like Memory Core's own `memory/imports/<source>/` layout. */
const importRoot = "memory/imports/personal-grogu";

const inputSchema = Type.Object(
  {
    email: Type.String({ minLength: 1, maxLength: 254 }),
    sourceExport: Type.String({ minLength: 1, maxLength: 4096 }),
    sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    dryRun: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const exportSchema = Type.Object(
  {
    format: Type.Literal("grogu-personal-memory-export"),
    version: Type.Literal(1),
    notes: Type.Array(
      Type.Object(
        {
          path: Type.String({ minLength: 1, maxLength: 512 }),
          content: Type.String(),
        },
        { additionalProperties: false },
      ),
      { maxItems: maxNotes },
    ),
  },
  { additionalProperties: false },
);

/** Same canonical note paths Memory Core indexes for a workspace. */
function isPersonalMemoryNote(notePath: string) {
  const parts = notePath.split("/");
  return (
    !notePath.includes("\\") &&
    !parts.some((part) => !part || part === "." || part === ".." || part.startsWith(".")) &&
    notePath.endsWith(".md") &&
    (notePath === "MEMORY.md" ||
      notePath === "memory.md" ||
      notePath === "USER.md" ||
      (parts[0] === "memory" && parts.length > 1))
  );
}

function skipReason(note: { path: string; content: string }) {
  if (!isPersonalMemoryNote(note.path)) {
    return "Not a personal memory note path.";
  }
  if (Buffer.byteLength(note.content) > maxNoteBytes) {
    return `Note exceeds ${maxNoteBytes} bytes.`;
  }
  if (!note.content.trim()) {
    return "Note is empty.";
  }
  // Uses the built-in patterns only, so operator log settings cannot weaken this gate.
  if (redactSensitiveText(note.content, { mode: "tools" }) !== note.content) {
    return "Note looks like it contains a credential or secret. Remove it from the export and rerun.";
  }
  return undefined;
}

/** Reads the operator's export only after its bytes match the pinned digest. */
async function readPersonalMemoryExport(sourceExport: string, sha256: string) {
  if (!path.isAbsolute(sourceExport)) {
    refuse("invalid_input", "sourceExport must be an absolute path.");
  }
  let source: string;
  try {
    source = realpathSync.native(sourceExport);
    if (!statSync(source).isFile()) {
      throw new Error("Not a file.");
    }
  } catch {
    refuse("source_unavailable", "The personal memory export is not a readable file.");
  }
  if (statSync(source).size > maxExportBytes) {
    refuse("source_too_large", `The personal memory export exceeds ${maxExportBytes} bytes.`);
  }
  const bytes = await readFile(source);
  if (bytes.length > maxExportBytes) {
    refuse("source_too_large", `The personal memory export exceeds ${maxExportBytes} bytes.`);
  }
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    refuse("source_hash_mismatch", "The personal memory export does not match sha256.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    refuse("source_unsupported", "The personal memory export is not valid JSON.");
  }
  if (!Value.Check(exportSchema, parsed)) {
    refuse(
      "source_unsupported",
      `The personal memory export must be a version 1 export with at most ${maxNotes} notes.`,
    );
  }
  const paths = new Set<string>();
  for (const note of parsed.notes) {
    if (paths.has(note.path)) {
      refuse("source_unsupported", "The personal memory export repeats a note path.");
    }
    paths.add(note.path);
  }
  return parsed.notes.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function readExisting(files: AuthorizedUserFiles, name: string) {
  try {
    return await files.readText(name);
  } catch (error) {
    if (error instanceof FsSafeError && error.code === "not-found") {
      return undefined;
    }
    throw error;
  }
}

/**
 * One-time offline import of the owner's personal Grogu memory notes into that member's own
 * encrypted Alcove memory, under `memory/imports/personal-grogu/`. Existing notes never change.
 */
export async function importProtectedMemoryNotes(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
) {
  if (!Value.Check(inputSchema, input)) {
    refuse("invalid_input", "Supply one { email, sourceExport, sha256, dryRun? } JSON object.");
  }
  const email = maintenanceEmail(input.email);
  const notes = await readPersonalMemoryExport(input.sourceExport, input.sha256);
  const dryRun = input.dryRun === true;
  return withOfflineProtectedMember(
    settings,
    email,
    "Memory import",
    async ({ profileId, owner, assertCurrent, revalidate, openStorage, withFiles }) => {
      if (!owner) {
        refuse("owner_only", "Only the Alcove owner can import personal Grogu memory.");
      }
      const imported: string[] = [];
      const exists: string[] = [];
      const skipped: { path: string; reason: string }[] = [];
      const candidates = notes.filter((note) => {
        const reason = skipReason(note);
        if (reason) {
          skipped.push({ path: note.path, reason });
        }
        return !reason;
      });
      let opened: ReturnType<typeof openStorage> | undefined;
      const importNotes = (files?: AuthorizedUserFiles) => async () => {
        for (const note of candidates) {
          await revalidate();
          const name = `member-memory/${importRoot}/${note.path}`;
          const current = files ? await readExisting(files, name) : undefined;
          if (current === note.content) {
            exists.push(note.path);
            continue;
          }
          if (current !== undefined) {
            skipped.push({ path: note.path, reason: "A different imported note already exists." });
            continue;
          }
          if (!dryRun && files) {
            opened ??= openStorage(createProtectedAgentCatalog());
            const { storage, limit } = await opened;
            const admission = await storage(profileId, assertCurrent, "stored-data", await limit());
            try {
              await admission.files(files).create(name, note.content);
              admission.assertResult();
            } finally {
              admission.release();
            }
          }
          imported.push(note.path);
        }
      };
      const userDirectory = path.join(
        settings.stateDir,
        "users",
        authorizedUserFilesDirectory(profileId),
      );
      if (dryRun && !existsSync(userDirectory)) {
        // Opening member files creates their directory; a dry run must not.
        await importNotes()();
      } else {
        const memberMemory = createProtectedMemberMemory();
        try {
          await withFiles((files) =>
            dryRun
              ? importNotes(files)()
              : memberMemory.mutate(profileId, assertCurrent, importNotes(files)),
          );
        } finally {
          await memberMemory.close();
        }
      }
      assertCurrent();
      return { dryRun, imported, exists, skipped };
    },
  );
}
