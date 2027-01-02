import type { ProtectedServerModelAccount } from "@openclaw/gateway-protocol/protected";
import { parseGithubCopilotBoundToken } from "../../src/plugin-sdk/github-copilot-domain.js";
import {
  clearUserProfileAuthLinkAsync,
  connectUserModelAccountAsync,
  expireSelectedUserModelAccountAsync,
  listUserModelAccountsAsync,
  readSelectedUserModelAccountAsync,
  createUserModelAccountGrantAsync,
  listUserModelAccountGrantsAsync,
  listOutgoingUserModelAccountGrantsAsync,
  readSelectedUserModelAccountGrantAsync,
  readUserModelAccountGrantStorageAsync,
  revokeUserModelAccountGrantAsync,
  setUserModelAccountGrantLimitsAsync,
} from "../../src/state/user-model-account-operations.js";
import {
  captureUserProfileModelAccountLinksAuthority,
  captureUserModelAccountGrantAuthority,
} from "../../src/state/user-profile-events.js";
import type { ModelAccountReconnectReason } from "./api-response-outcomes.js";
import { ProtectedError } from "./errors.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type StoredCredential = NonNullable<
  Awaited<ReturnType<typeof readSelectedUserModelAccountAsync>>
>["credential"];

export const githubLoginPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;

export class ModelAccountReconnectError extends ProtectedError {
  constructor(
    readonly telemetryReason: ModelAccountReconnectReason,
    message: string,
  ) {
    super(401, "model_account_reconnect_required", message);
  }
}

function describeCredential(
  credential: StoredCredential,
): Pick<ProtectedServerModelAccount, "credential" | "expiresAt" | "tokenLastFour" | "githubLogin"> {
  if (credential.type !== "token" || !credential.token) {
    return {};
  }
  let token = credential.token;
  try {
    token = parseGithubCopilotBoundToken(token)?.token ?? token;
  } catch {
    return {};
  }
  const pat = token.startsWith("github_pat_");
  return {
    credential: pat ? ("personal-access-token" as const) : ("github-sign-in" as const),
    ...(credential.expires === undefined ? {} : { expiresAt: credential.expires }),
    ...(pat ? { tokenLastFour: token.slice(-4) } : {}),
    ...(credential.displayName && githubLoginPattern.test(credential.displayName)
      ? { githubLogin: credential.displayName }
      : {}),
  };
}

const expired = (credential: StoredCredential) =>
  credential.type === "token" &&
  credential.expires !== undefined &&
  credential.expires <= Date.now();

type Authority = { profileId: string; assertCurrent: () => void; revalidate: () => Promise<void> };
export function createProtectedModelAccounts(
  stateDir: string,
  assertMemberCurrent: (profileId: string) => void,
  delegation?: {
    token: string;
    resolveOwnerProfileId(): Promise<string | undefined>;
  },
) {
  const updatedLimits = new Map<
    string,
    Parameters<typeof setUserModelAccountGrantLimitsAsync>[0]["limits"]
  >();
  const grantAdditions = new Map<string, object>();
  const available = () => Boolean(process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE);
  const options = () => {
    if (!available()) {
      throw new ProtectedError(
        503,
        "model_account_storage_unavailable",
        "Server model accounts require protected encrypted storage.",
      );
    }
    return { context: captureProtectedStateWorkerContext(stateDir) };
  };
  const readSelected = (profileId: string, storage = options()) =>
    readSelectedUserModelAccountAsync(profileId, "github-copilot", storage, true);
  const selected = async (authority: Authority) => {
    await authority.revalidate();
    const account = await readSelected(authority.profileId);
    await authority.revalidate();
    return account;
  };
  const status = async (authority: Authority): Promise<ProtectedServerModelAccount> => {
    const account = await selected(authority);
    let connected = Boolean(account);
    if (!connected) {
      let cursor: string | undefined;
      do {
        const page = await listUserModelAccountsAsync(
          { profileId: authority.profileId, cursor, requireProtectedStorage: true },
          options(),
        );
        await authority.revalidate();
        connected ||= page.accounts.some((item) => item.provider === "github-copilot");
        cursor = connected ? undefined : page.nextCursor;
      } while (cursor);
    }
    return {
      provider: "github-copilot",
      storage: "server",
      connected,
      permitted: Boolean(account),
      ...(account ? describeCredential(account.credential) : {}),
      status: account
        ? expired(account.credential)
          ? "reconnect-required"
          : "ready"
        : connected
          ? "not-permitted"
          : "not-connected",
    };
  };
  return {
    available,
    status,
    captureCatalogAuthority(profileId: string) {
      const { admission } = options().context;
      const linksCurrent = captureUserProfileModelAccountLinksAuthority(admission, profileId);
      const additions = grantAdditions.get(profileId);
      return (grantIds: readonly string[]) => {
        const grantsCurrent = grantIds.map((id) =>
          captureUserModelAccountGrantAuthority(admission, id),
        );
        return () =>
          linksCurrent() &&
          grantAdditions.get(profileId) === additions &&
          grantsCurrent.every((current) => current());
      };
    },
    async prepareDelegationOwner(authority: Authority) {
      const unavailable = () =>
        new ProtectedError(
          403,
          "model_account_grant_unavailable",
          "Owner model delegation is unavailable.",
        );
      const assertCurrent = () => {
        authority.assertCurrent();
        assertMemberCurrent(authority.profileId);
      };
      const revalidate = async () => {
        await authority.revalidate();
        if ((await delegation?.resolveOwnerProfileId()) !== authority.profileId) {
          throw unavailable();
        }
        assertCurrent();
      };
      if (!delegation) {
        throw unavailable();
      }
      await revalidate();
      return {
        requestProfileId: authority.profileId,
        authProfileId: `owner-copilot-delegation:${authority.profileId}`,
        grant: undefined,
        limits: undefined,
        credential: { accessToken: delegation.token, expiresAt: undefined },
        assertCurrent,
        revalidateOwnSelection: revalidate,
        revalidate,
        invalidate: revalidate,
      };
    },
    /** Expiry of a member's selected token, for owner-side alerts only. */
    async tokenExpiry(profileId: string) {
      const account = await readSelected(profileId);
      const described = account ? describeCredential(account.credential) : undefined;
      return described?.credential && described.expiresAt !== undefined
        ? { credential: described.credential, expiresAt: described.expiresAt }
        : undefined;
    },
    async selectedAccountId(authority: Authority) {
      return (await selected(authority))?.id;
    },
    async listGrants(authority: Authority, cursor?: string) {
      await authority.revalidate();
      const page = await listUserModelAccountGrantsAsync(
        { profileId: authority.profileId, cursor },
        options(),
      );
      await authority.revalidate();
      return page ?? { grants: [], nextCursor: undefined };
    },
    async listOutgoingGrants(authority: Authority) {
      await authority.revalidate();
      const grants = await listOutgoingUserModelAccountGrantsAsync(
        { profileId: authority.profileId },
        options(),
      );
      await authority.revalidate();
      return grants ?? [];
    },
    async setGrantLimits(
      authority: Authority,
      grantId: string,
      limits: Parameters<typeof setUserModelAccountGrantLimitsAsync>[0]["limits"],
    ) {
      await authority.revalidate();
      const grant = await setUserModelAccountGrantLimitsAsync(
        {
          profileId: authority.profileId,
          grantId,
          limits,
          authorityProfileIds: [authority.profileId],
          assertCurrent: authority.assertCurrent,
        },
        options(),
      );
      if (grant) {
        updatedLimits.set(grantId, grant.limits);
      }
      await authority.revalidate();
      return grant;
    },
    async createGrant(
      authority: Authority,
      input: Omit<
        Parameters<typeof createUserModelAccountGrantAsync>[0],
        "profileId" | "assertCurrent" | "authorityProfileIds"
      >,
    ) {
      await authority.revalidate();
      const result = await createUserModelAccountGrantAsync(
        {
          ...input,
          profileId: authority.profileId,
          authorityProfileIds: [authority.profileId, input.recipientProfileId],
          assertCurrent: () => {
            authority.assertCurrent();
            assertMemberCurrent(input.recipientProfileId);
          },
        },
        options(),
      );
      if (result) {
        grantAdditions.set(input.recipientProfileId, {});
      }
      await authority.revalidate();
      return result;
    },
    async revokeGrant(authority: Authority, grantId: string) {
      await authority.revalidate();
      const result = await revokeUserModelAccountGrantAsync(
        {
          profileId: authority.profileId,
          grantId,
          authorityProfileIds: [authority.profileId],
          assertCurrent: authority.assertCurrent,
        },
        options(),
      );
      if (result) {
        updatedLimits.delete(grantId);
      }
      await authority.revalidate();
      return result;
    },
    grantStorage: () => readUserModelAccountGrantStorageAsync(options()),
    async connect(
      authority: Authority,
      credential: { accessToken: string; expiresAt?: number; login?: string },
    ) {
      await authority.revalidate();
      await connectUserModelAccountAsync(
        {
          ownerProfileId: authority.profileId,
          credential: {
            type: "token",
            provider: "github-copilot",
            token: credential.accessToken,
            ...(credential.expiresAt === undefined ? {} : { expires: credential.expiresAt }),
            ...(credential.login ? { displayName: credential.login } : {}),
          },
          // Replacing a member's own Copilot token keeps its profile, so grants to others survive.
          matchesCredential: (existing) =>
            existing.type === "token" && existing.provider === "github-copilot",
          assertCurrent: authority.assertCurrent,
          authorityProfileIds: [authority.profileId],
          requireProtectedStorage: true,
        },
        options(),
      );
      await authority.revalidate();
      return status(authority);
    },
    async revoke(authority: Authority) {
      await authority.revalidate();
      await clearUserProfileAuthLinkAsync(
        {
          profileId: authority.profileId,
          provider: "github-copilot",
          assertCurrent: authority.assertCurrent,
          authorityProfileIds: [authority.profileId],
        },
        options(),
      );
      await authority.revalidate();
    },
    async prepare(authority: Authority, selection?: { accountGrantId?: string; modelId?: string }) {
      const context = options().context;
      const grantId = selection?.accountGrantId;
      const grantUnavailable = () =>
        new ProtectedError(
          403,
          "model_account_grant_unavailable",
          "This delegated model access is unavailable. Ask its grantor to restore access or choose another source.",
        );
      if (grantId) {
        const modelId = selection?.modelId;
        if (!delegation || !modelId) {
          throw grantUnavailable();
        }
        const grantCurrent = captureUserModelAccountGrantAuthority(context.admission, grantId);
        const read = () =>
          readSelectedUserModelAccountGrantAsync(
            { profileId: authority.profileId, grantId, modelId, includeRevoked: true },
            { context },
          );
        const grantRevoked = () =>
          new ProtectedError(
            403,
            "model_account_grant_revoked",
            "Model access was revoked. Ask the owner to restore it.",
          );
        await authority.revalidate();
        const delegated = await read();
        const ownerProfileId = await delegation.resolveOwnerProfileId();
        if (!ownerProfileId || delegated?.grant.grantor.personId !== ownerProfileId) {
          throw grantUnavailable();
        }
        if (delegated.grant.status === "unavailable") {
          throw grantRevoked();
        }
        const assertCurrent = () => {
          authority.assertCurrent();
          assertMemberCurrent(ownerProfileId);
          if (!grantCurrent()) {
            throw grantUnavailable();
          }
        };
        const revalidate = async () => {
          await authority.revalidate();
          assertCurrent();
          const current = await read();
          if (
            current?.grant.grantor.personId !== ownerProfileId ||
            (await delegation.resolveOwnerProfileId()) !== ownerProfileId
          ) {
            throw grantUnavailable();
          }
          if (current.grant.status === "unavailable") {
            throw grantRevoked();
          }
          assertCurrent();
        };
        await revalidate();
        return {
          requestProfileId: authority.profileId,
          authProfileId: `owner-copilot-delegation:${ownerProfileId}`,
          grant: delegated.grant,
          get limits() {
            return updatedLimits.get(grantId) ?? delegated.limits;
          },
          credential: { accessToken: delegation.token, expiresAt: undefined },
          assertCurrent,
          revalidateOwnSelection: revalidate,
          revalidate,
          async invalidate() {
            await revalidate();
          },
        };
      }
      const accountProfileId = authority.profileId;
      const linksCurrent = captureUserProfileModelAccountLinksAuthority(
        context.admission,
        accountProfileId,
      );
      const account = await selected(authority);
      if (account && expired(account.credential)) {
        throw new ModelAccountReconnectError(
          "model_account_expired",
          "Your GitHub Copilot access expired. Sign in again or replace your token in Model accounts.",
        );
      }
      if (!account || account.credential.type !== "token" || !account.credential.token) {
        throw new ModelAccountReconnectError(
          "model_account_not_connected",
          "Connect and permit your server GitHub Copilot account in Model accounts.",
        );
      }
      const { token, expires: expiresAt } = account.credential;
      const assertCurrent = () => {
        authority.assertCurrent();
        assertMemberCurrent(accountProfileId);
        if (expiresAt !== undefined && expiresAt <= Date.now()) {
          throw new ModelAccountReconnectError(
            "model_account_expired",
            "Your GitHub Copilot access expired. Sign in again or replace your token in Model accounts.",
          );
        }
        if (!linksCurrent()) {
          throw new ModelAccountReconnectError(
            "model_account_permission_changed",
            "Your server account permission changed. Reconnect or choose another model.",
          );
        }
      };
      const revalidateOwnSelection = async () => {
        assertCurrent();
        const current = await selected(authority);
        assertCurrent();
        if (
          current?.id !== account.id ||
          current.credential.type !== "token" ||
          current.credential.token !== token ||
          current.credential.expires !== expiresAt
        ) {
          throw new ModelAccountReconnectError(
            "model_account_changed",
            "Your server account changed. Reconnect or choose another model.",
          );
        }
      };
      const revalidate = async () => {
        await authority.revalidate();
        assertCurrent();
      };
      assertCurrent();
      return {
        requestProfileId: authority.profileId,
        authProfileId: account.id,
        grant: undefined,
        limits: undefined,
        credential: {
          accessToken: token,
          expiresAt,
        },
        assertCurrent,
        revalidateOwnSelection,
        async invalidate() {
          await revalidate();
          await expireSelectedUserModelAccountAsync(
            {
              profileId: accountProfileId,
              authProfileId: account.id,
              credential: account.credential,
              assertCurrent,
              authorityProfileIds: [...new Set([accountProfileId, authority.profileId])],
            },
            { context },
          );
          await authority.revalidate();
        },
        revalidate,
      };
    },
  };
}
