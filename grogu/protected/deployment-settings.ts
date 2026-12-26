import { lstat, readFile } from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

export async function readSettingsJson(filename: string): Promise<unknown> {
  const info = await lstat(filename);
  if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 || (info.mode & 0o022) !== 0) {
    throw new Error("Unsafe runtime configuration file");
  }
  return JSON.parse(await readFile(filename, "utf8")) as unknown;
}

export function parseDeploySettings(value: unknown) {
  if (!isRecord(value)) {
    throw new Error("Invalid protected deployment settings");
  }
  const { origin, filesOrigin, accessIssuer, accessAudience, port } = value;
  const issuer = typeof accessIssuer === "string" ? URL.parse(accessIssuer) : null;
  if (
    origin !== "https://chat.bokanovski.com" ||
    (filesOrigin !== undefined && filesOrigin !== "https://files.bokanovski.com") ||
    port !== 19789 ||
    typeof accessIssuer !== "string" ||
    issuer?.protocol !== "https:" ||
    issuer.origin !== accessIssuer ||
    !issuer.hostname.endsWith(".cloudflareaccess.com") ||
    typeof accessAudience !== "string" ||
    !/^[a-f0-9]{64}$/iu.test(accessAudience)
  ) {
    throw new Error("Invalid protected deployment settings");
  }
  return { origin, filesOrigin, accessIssuer, accessAudience, port };
}
