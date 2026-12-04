import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";

const clientFields = {
  profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u),
  clientId: z.string().regex(/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/u),
  clientSecret: z.string().regex(/^[\x21-\x7e]{1,512}$/u),
};
const pinnedOperator = z.strictObject({
  ...clientFields,
  googleAccountId: z.string().regex(/^[a-zA-Z0-9_-]{1,255}$/u),
});
const enrollingOperator = z.strictObject({
  ...clientFields,
  enrollOnFirstSignIn: z.literal(true),
  expectedGoogleAddress: z.email().max(254),
});
const operatorSchema = z.union([pinnedOperator, enrollingOperator]);
export type OwnerGmailOperator = Readonly<
  | (z.infer<typeof pinnedOperator> & { enrollOnFirstSignIn?: never })
  | (z.infer<typeof enrollingOperator> & { googleAccountId?: never })
>;

/** Read the fixed service-held credential file, not a Gateway or member credential. */
export async function readOwnerGmailOperator(
  storageKeyPath: string,
): Promise<OwnerGmailOperator | undefined> {
  const unavailable = () => new Error("Owner Gmail operator configuration is unavailable.");
  let handle: FileHandle;
  try {
    handle = await open(
      path.join(path.dirname(storageKeyPath), "owner-gmail-oauth.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw unavailable();
  }
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o7777) !== 0o600 ||
      info.size > 4096
    ) {
      throw unavailable();
    }
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) {
      throw unavailable();
    }
    return Object.freeze(operatorSchema.parse(JSON.parse(buffer.toString("utf8", 0, bytesRead))));
  } catch {
    throw unavailable();
  } finally {
    await handle.close();
  }
}
