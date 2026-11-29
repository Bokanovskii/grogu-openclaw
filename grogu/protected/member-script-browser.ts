import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { hasErrnoCode, isMissingPathError } from "../../src/infra/errno.js";
import { GUEST_BROWSER_MODULE_PATH } from "./browser/guest-mcp.js";
import { ProtectedError } from "./errors.js";

const moduleBytes = 30451;
const moduleSha256 = "385789783b4670fcff2dc50eeb29477316432b25d7958f07c7ebad09eb5ab087";

function unavailable(): never {
  throw new ProtectedError(
    503,
    "script_browser_unavailable",
    "The maintained browser script runtime is unavailable. Ask the operator to build and stage it.",
  );
}

export function validateGuestBrowserModule(bytes: Uint8Array) {
  if (bytes.byteLength !== moduleBytes) {
    unavailable();
  }
  const copy = Buffer.from(bytes);
  if (createHash("sha256").update(copy).digest("hex") !== moduleSha256) {
    unavailable();
  }
  return copy;
}

/** Read only the maintained build artifact; guest code is never imported into the host. */
export async function loadGuestBrowserModule() {
  const path = new URL(
    `../../.artifacts/member-runtime/${GUEST_BROWSER_MODULE_PATH}`,
    import.meta.url,
  );
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (
      isMissingPathError(error) ||
      hasErrnoCode(error, "EACCES") ||
      hasErrnoCode(error, "EPERM") ||
      hasErrnoCode(error, "ELOOP")
    ) {
      unavailable();
    }
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== moduleBytes || (stat.mode & 0o022) !== 0) {
      unavailable();
    }
    const bytes = Buffer.alloc(moduleBytes);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) {
        unavailable();
      }
      offset += result.bytesRead;
    }
    const after = await file.stat();
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    ) {
      unavailable();
    }
    return validateGuestBrowserModule(bytes);
  } finally {
    await file.close();
  }
}

export function guestBrowserLauncher(codePath: string) {
  return [
    'import { readFile } from "node:fs/promises";',
    `import { runGuestBrowserEpisode } from ${JSON.stringify(`../${GUEST_BROWSER_MODULE_PATH}`)};`,
    `const code = await readFile(${JSON.stringify(`/work/${codePath}`)}, "utf8");`,
    'process.stdout.write(await runGuestBrowserEpisode({version:"member-browser-episode-v1",code}));',
  ].join("\n");
}
