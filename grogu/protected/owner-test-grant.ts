import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const protectedOwnerTestHeader = "x-grogu-owner-test-token";
/** With the grant, `owner` selects the owner's own storage instead of the test profile. */
export const protectedOwnerStorageHeader = "x-grogu-owner-storage";
export const protectedOwnerTestDigestPattern = /^[a-f0-9]{64}$/u;
const tokenPattern = /^alcove_owner_test_[A-Za-z0-9_-]{43}$/u;

function digest(token: string, ownerSubject: string, testClientId: string): Buffer {
  return createHash("sha256")
    .update(JSON.stringify(["alcove-owner-test-v1", ownerSubject, testClientId, token]))
    .digest();
}

export function issueProtectedOwnerTestGrant(ownerSubject: string, testClientId: string) {
  const token = `alcove_owner_test_${randomBytes(32).toString("base64url")}`;
  return { token, digest: digest(token, ownerSubject, testClientId).toString("hex") };
}

export function createProtectedOwnerTestGrant(
  ownerSubject: string,
  testClientId: string,
  hash: string,
) {
  if (!protectedOwnerTestDigestPattern.test(hash)) {
    throw new Error("Invalid protected owner test grant digest.");
  }
  const expected = Buffer.from(hash, "hex");
  return {
    ownerSubject,
    testClientId,
    digest: hash,
    matches: (token: string) =>
      tokenPattern.test(token) &&
      timingSafeEqual(expected, digest(token, ownerSubject, testClientId)),
  };
}
