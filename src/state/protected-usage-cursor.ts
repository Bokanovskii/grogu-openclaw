import { uuidPattern } from "./protected-feedback-contract.js";

export function parseProtectedUsageCursor(value: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  const split = decoded.indexOf(":");
  const at = Number(decoded.slice(0, split));
  const id = decoded.slice(split + 1);
  return split > 0 &&
    Number.isSafeInteger(at) &&
    at >= 0 &&
    uuidPattern.test(id) &&
    Buffer.from(decoded, "utf8").toString("base64url") === value
    ? { at, id }
    : null;
}
