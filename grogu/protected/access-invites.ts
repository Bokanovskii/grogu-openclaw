import { createHash, randomBytes } from "node:crypto";
import {
  isProtectedAccessInviteSetup,
  isProtectedAccessInviteStart,
  type ProtectedAccessInviteClaim,
  type ProtectedAccessInviteCreated,
  type ProtectedAccessInviteList,
  type ProtectedAccessInviteSetup,
} from "@openclaw/gateway-protocol/protected";
import { normalizeProtectedEmail } from "../../src/state/protected-admission.js";
import { protectedInviteOperation } from "./access-invite-store.js";
import { ProtectedError } from "./errors.js";
import type { VerifiedProtectedSetupIdentity } from "./identity.js";

const cookie = "__Host-protected_invite_setup";
const secret = /^[A-Za-z0-9_-]{43}$/u;
const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const opaque = () => randomBytes(32).toString("base64url");
const hash = (kind: "link" | "setup", value: string) =>
  createHash("sha256").update(`alcove-invite-${kind}\0`).update(value).digest("hex");

function readCookie(request: Request) {
  const entries = request.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookie}=`));
  const value = entries?.length === 1 ? entries[0]!.slice(cookie.length + 1) : "";
  if (!secret.test(value)) {
    throw new ProtectedError(404, "invite_setup_missing", "Open your invite link to start setup.");
  }
  return hash("setup", value);
}

function unavailable(): never {
  throw new ProtectedError(410, "invite_unavailable", "This invite is no longer available.");
}

function policyUnavailable(): never {
  throw new ProtectedError(
    503,
    "invite_policy_unavailable",
    "Sign-in is not ready. Check setup again shortly.",
  );
}

function response(
  data:
    | ProtectedAccessInviteSetup
    | ProtectedAccessInviteClaim
    | ProtectedAccessInviteList
    | ProtectedAccessInviteCreated,
  status = 200,
  setCookie?: string,
) {
  return Response.json(data, {
    status,
    headers: {
      ...headers,
      ...(setCookie ? { "set-cookie": setCookie } : {}),
    },
  });
}

export function createProtectedAccessInvites(options: {
  stateDir: string;
  accessIssuer: string;
  ownerSubject: string;
  triggerPolicy: () => void;
  policyStatus: () => Promise<{ blocked: boolean }>;
  verifySetupIdentity: (request: Request) => Promise<VerifiedProtectedSetupIdentity>;
  onClaim: (subject: string) => void;
}) {
  const { stateDir, accessIssuer: issuer, triggerPolicy, policyStatus } = options;
  const setupCookie = (key: string, seconds: number) =>
    `${cookie}=${key}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  const setupResponse = (result: unknown) => {
    if (result === "busy") {
      throw new ProtectedError(409, "invite_busy", "This invite is already being set up.");
    }
    return isProtectedAccessInviteSetup(result) ? result : unavailable();
  };
  return {
    async public(request: Request, path: string, readBody: () => Promise<unknown>) {
      const current = () => request.signal.throwIfAborted();
      if (path === "/start" && request.method === "POST") {
        const body = await readBody();
        const invalidEmail = () => {
          throw new ProtectedError(400, "invalid_request", "Enter a valid email address.");
        };
        if (!isProtectedAccessInviteStart(body)) {
          return invalidEmail();
        }
        const email = /^[\x20-\x7e]+$/u.test(body.email) && normalizeProtectedEmail(body.email);
        if (!email) {
          return invalidEmail();
        }
        if ((await policyStatus()).blocked) {
          policyUnavailable();
        }
        const result = await protectedInviteOperation(
          stateDir,
          {
            kind: "start",
            issuer,
            email,
            tokenHash: hash("link", body.token),
            hash: hash("setup", body.attemptKey),
          },
          current,
        );
        const setup = setupResponse(result);
        triggerPolicy();
        return response(
          setup,
          202,
          setupCookie(
            body.attemptKey,
            Math.max(1, Math.ceil((setup.expiresAt - Date.now()) / 1000)),
          ),
        );
      }
      if (path === "/setup" && request.method === "GET") {
        const setup = setupResponse(
          await protectedInviteOperation(stateDir, {
            kind: "status",
            hash: readCookie(request),
          }),
        );
        if (setup.status === "preparing" && (await policyStatus()).blocked) {
          policyUnavailable();
        }
        return response(setup, 202);
      }
      if (path === "/cancel" && request.method === "POST") {
        await protectedInviteOperation(
          stateDir,
          { kind: "cancel", hash: readCookie(request) },
          current,
        );
        triggerPolicy();
        return new Response(null, {
          status: 204,
          headers: { ...headers, "set-cookie": setupCookie("", 0) },
        });
      }
      return undefined;
    },
    async complete(request: Request, assertRequest: (sessionId: string) => void) {
      const setupHash = readCookie(request);
      const identity = await options.verifySetupIdentity(request);
      const email = normalizeProtectedEmail(identity.email);
      if (!email || identity.issuer !== issuer || identity.subject === options.ownerSubject) {
        unavailable();
      }
      const assertCurrent = () => {
        assertRequest(identity.sessionId);
        identity.assertCurrent();
      };
      await identity.revalidate();
      assertCurrent();
      const result = await protectedInviteOperation(
        stateDir,
        {
          kind: "claim",
          hash: setupHash,
          issuer,
          subject: identity.subject,
          email,
        },
        assertCurrent,
        options.onClaim,
      );
      if (
        result &&
        typeof result === "object" &&
        "status" in result &&
        result.status === "new-claim"
      ) {
        return response({ status: "claimed" });
      }
      switch (result) {
        case "claimed":
          return response({ status: "claimed" });
        case "mismatch":
          throw new ProtectedError(
            403,
            "invite_identity_mismatch",
            "Sign in with the email you entered.",
          );
        case "pending":
          return policyUnavailable();
        default:
          return unavailable();
      }
    },
    async admin(
      request: Request,
      id: string | undefined,
      preservePolicy: boolean,
      assertCurrent: () => void,
      readBody: () => Promise<Record<string, unknown>>,
    ) {
      if (id && preservePolicy && request.method === "POST") {
        const data = await readBody();
        if (Object.keys(data).length !== 1 || data.keepPolicyEntry !== true) {
          throw new ProtectedError(
            400,
            "invalid_request",
            "Confirm that the policy entry must stay.",
          );
        }
        if (!(await policyStatus()).blocked) {
          unavailable();
        }
        const result = await protectedInviteOperation(
          stateDir,
          {
            kind: "preservePolicyEntry",
            issuer,
            id,
          },
          assertCurrent,
        );
        if (result !== "preserved") {
          unavailable();
        }
        triggerPolicy();
        return new Response(null, { status: 204, headers });
      }
      if (preservePolicy) {
        return undefined;
      }
      if (!id && request.method === "GET") {
        const result = await protectedInviteOperation(stateDir, { kind: "list", issuer });
        assertCurrent();
        if (!Array.isArray(result)) {
          throw new Error("The access invite list did not settle.");
        }
        return response({ invites: result });
      }
      if (!id && request.method === "POST") {
        const token = opaque();
        const result = await protectedInviteOperation(
          stateDir,
          {
            kind: "create",
            tokenHash: hash("link", token),
            issuer,
          },
          assertCurrent,
        );
        if (result === "limit") {
          throw new ProtectedError(
            429,
            "invite_limit",
            "Revoke an unused invite or wait for old invites to expire.",
          );
        }
        if (!result || typeof result !== "object" || !("createdAt" in result)) {
          throw new Error("The access invite did not settle.");
        }
        return response({ invite: result, url: `/request-access#invite=${token}` }, 201);
      }
      if (id && request.method === "DELETE") {
        const result = await protectedInviteOperation(
          stateDir,
          { kind: "revoke", issuer, id },
          assertCurrent,
        );
        if (result === "claimed") {
          throw new ProtectedError(
            409,
            "invite_claimed",
            "Remove the member in People to revoke their access.",
          );
        }
        if (result !== "revoked") {
          unavailable();
        }
        triggerPolicy();
        return new Response(null, { status: 204, headers });
      }
      return undefined;
    },
  };
}
