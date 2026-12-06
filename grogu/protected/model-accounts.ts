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
import { ProtectedError } from "./errors.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type StoredCredential = NonNullable<
  Awaited<ReturnType<typeof readSelectedUserModelAccountAsync>>
>["credential"];

export const githubLoginPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;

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
) {
  const updatedLimits = new Map<
    string,
    Parameters<typeof setUserModelAccountGrantLimitsAsync>[0]["limits"]
  >();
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
      const grantCurrent = grantId
        ? captureUserModelAccountGrantAuthority(context.admission, grantId)
        : undefined;
      const grantUnavailable = () =>
        new ProtectedError(
          403,
          "model_account_grant_unavailable",
          "This delegated model access is unavailable. Ask its grantor to restore access or choose another source.",
        );
      const grantorExpired = (name: string) =>
        new ProtectedError(
          403,
          "model_account_grant_unavailable",
          `${name}'s GitHub Copilot access expired. Ask them to replace their token in Model accounts, or choose another model.`,
        );
      // A grant whose grantor's token expired reads as unavailable; name the cause.
      const expiredGrant = async (id: string) => {
        let cursor: string | undefined;
        do {
          const page = await listUserModelAccountGrantsAsync(
            { profileId: authority.profileId, cursor },
            { context },
          );
          const grant = page?.grants.find((item) => item.id === id);
          if (grant) {
            const account = await readSelected(grant.grantor.personId, { context });
            return account && expired(account.credential)
              ? grantorExpired(grant.grantor.displayName)
              : undefined;
          }
          cursor = page?.nextCursor;
        } while (cursor);
        return undefined;
      };
      if (grantId && !selection?.modelId) {
        throw grantUnavailable();
      }
      await authority.revalidate();
      const delegated =
        grantId && selection?.modelId
          ? await readSelectedUserModelAccountGrantAsync(
              {
                profileId: authority.profileId,
                grantId,
                modelId: selection.modelId,
              },
              { context },
            )
          : undefined;
      if (grantId && !delegated) {
        throw (await expiredGrant(grantId)) ?? grantUnavailable();
      }
      const accountProfileId = delegated?.grant.grantor.personId ?? authority.profileId;
      const linksCurrent = captureUserProfileModelAccountLinksAuthority(
        context.admission,
        accountProfileId,
      );
      const account = delegated?.account ?? (await readSelected(authority.profileId, { context }));
      if (!grantId) {
        await authority.revalidate();
      }
      if (account && !delegated && expired(account.credential)) {
        throw new ProtectedError(
          401,
          "model_account_reconnect_required",
          "Your GitHub Copilot access expired. Sign in again or replace your token in Model accounts.",
        );
      }
      if (
        !account ||
        account.credential.type !== "token" ||
        !account.credential.token ||
        expired(account.credential)
      ) {
        throw new ProtectedError(
          401,
          "model_account_reconnect_required",
          "Connect and permit your server GitHub Copilot account in Model accounts.",
        );
      }
      const { token, expires: expiresAt } = account.credential;
      const assertCurrent = () => {
        authority.assertCurrent();
        assertMemberCurrent(accountProfileId);
        if (expiresAt !== undefined && expiresAt <= Date.now()) {
          if (grantCurrent) {
            throw delegated
              ? grantorExpired(delegated.grant.grantor.displayName)
              : grantUnavailable();
          }
          throw new ProtectedError(
            401,
            "model_account_reconnect_required",
            "Your GitHub Copilot access expired. Sign in again or replace your token in Model accounts.",
          );
        }
        if (grantCurrent && (!grantCurrent() || !linksCurrent())) {
          throw grantUnavailable();
        }
        if (!linksCurrent()) {
          throw new ProtectedError(
            401,
            "model_account_reconnect_required",
            "Your server account permission changed. Reconnect or choose another model.",
          );
        }
      };
      const revalidateOwnSelection = async () => {
        assertCurrent();
        const current = await selected(authority);
        assertCurrent();
        if (
          grantId ||
          current?.id !== account.id ||
          current.credential.type !== "token" ||
          current.credential.token !== token ||
          current.credential.expires !== expiresAt
        ) {
          throw new ProtectedError(
            401,
            "model_account_reconnect_required",
            "Your server account changed. Reconnect or choose another model.",
          );
        }
      };
      const revalidate = async () => {
        await authority.revalidate();
        assertCurrent();
        if (grantId && selection?.modelId) {
          const current = await readSelectedUserModelAccountGrantAsync(
            {
              profileId: authority.profileId,
              grantId,
              modelId: selection.modelId,
            },
            { context },
          );
          await authority.revalidate();
          assertCurrent();
          if (
            !current ||
            current.account.id !== account.id ||
            current.grant.grantor.personId !== accountProfileId
          ) {
            throw grantUnavailable();
          }
        }
      };
      if (grantId) {
        await revalidate();
      } else {
        assertCurrent();
      }
      return {
        requestProfileId: authority.profileId,
        authProfileId: account.id,
        grant: delegated?.grant,
        get limits() {
          return grantId ? (updatedLimits.get(grantId) ?? delegated?.limits) : undefined;
        },
        credential: {
          accessToken: account.credential.token,
          ...(account.credential.expires === undefined
            ? {}
            : { expiresAt: account.credential.expires }),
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
              ...(grantId && selection?.modelId
                ? {
                    grantSelection: {
                      grantId,
                      recipientProfileId: authority.profileId,
                      modelId: selection.modelId,
                    },
                  }
                : {}),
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
