import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  readDatabaseFileIdentity,
  readDatabasePathIdentitySync,
} from "../infra/sqlite-worker-identity.js";

const authoritySchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("recovering"), generation: z.uuid() }),
  z.strictObject({
    state: z.literal("settled"),
    generation: z.uuid(),
    head: z.string().regex(/^[0-9a-f]{64}$/u),
    file: z.string(),
    birthtime: z.string().optional(),
  }),
]);
type Authority = z.infer<typeof authoritySchema>;

export class ProtectedGmailAuthorityError extends Error {
  override name = "ProtectedGmailAuthorityError";
}

export function protectedGmailAuthorityPath(env: NodeJS.ProcessEnv) {
  const keyFile = env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  const stateDir = env.OPENCLAW_STATE_DIR;
  if (!keyFile || !path.isAbsolute(keyFile) || !stateDir || !path.isAbsolute(stateDir)) {
    throw new Error("Protected Gmail requires a private storage key location.");
  }
  const directory = path.dirname(keyFile);
  const location = fs.lstatSync(directory);
  const relative = path.relative(fs.realpathSync(stateDir), fs.realpathSync(directory));
  if (
    !location.isDirectory() ||
    (location.mode & 0o077) !== 0 ||
    location.uid !== process.getuid?.() ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`))
  ) {
    throw new Error("Protected Gmail authority must be private and outside shared state.");
  }
  return path.join(directory, "gmail-recovery-authority.v1");
}

export function readProtectedGmailAuthority(filename: string): Authority {
  try {
    const fd = fs.openSync(
      filename,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const stat = fs.fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 512
      ) {
        throw new Error("Invalid authority file.");
      }
      const buffer = Buffer.alloc(513);
      return authoritySchema.parse(
        JSON.parse(buffer.subarray(0, fs.readSync(fd, buffer)).toString()),
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    throw new ProtectedGmailAuthorityError(
      "Protected Gmail recovery authority is missing or invalid.",
    );
  }
}

export function requireSettledProtectedGmailAuthority(filename: string, databasePath: string) {
  const authority = readProtectedGmailAuthority(filename);
  if (authority.state !== "settled") {
    throw new ProtectedGmailAuthorityError("Protected Gmail recovery has not settled.");
  }
  const expected = readDatabaseFileIdentity({
    key: authority.file,
    birthtime: authority.birthtime,
  });
  const current = readDatabasePathIdentitySync(databasePath);
  // macOS renumbers APFS st_dev across reboots, so the device part of the key is not durable.
  // The inode, birth time and the SQLite head check still pin the same physical file.
  const inode = (key: string) => key.slice(key.lastIndexOf(":") + 1);
  if (
    !current.key.startsWith("file:") ||
    inode(current.key) !== inode(expected.key) ||
    current.birthtime !== expected.birthtime
  ) {
    throw new ProtectedGmailAuthorityError(
      "Protected Gmail shared-state file does not match recovery authority.",
    );
  }
  return authority;
}

export async function createInitialProtectedGmailAuthority(
  filename: string,
  authority: Extract<Authority, { state: "settled" }>,
  assertCurrent: () => void,
) {
  const { root } = await import("../infra/fs-safe.js");
  const directory = path.dirname(filename);
  const secrets = await root(directory, { symlinks: "reject" });
  const fd = fs.openSync(
    directory,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  try {
    await secrets.create(path.basename(filename), JSON.stringify(authority), {
      atomic: true,
      private: true,
      durable: "file",
      assertBeforeMutation: assertCurrent,
    });
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// The worker must publish this witness durably before native COMMIT can make its
// matching SQLite head visible. A crash between the two leaves Gmail closed.
export function publishProtectedGmailAuthority(filename: string, authority: Authority) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(authority));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  const directory = fs.openSync(path.dirname(filename), "r");
  try {
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
}
