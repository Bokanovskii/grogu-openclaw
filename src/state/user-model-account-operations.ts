import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import type { ModelAccountRole } from "../gateway/model-account-authority.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerAdmissionFactory,
} from "../infra/sqlite-worker-operation-admission.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db.js";
import {
  captureOpenClawStateReadWorkerContext,
  captureOpenClawStateWorkerContext,
} from "./openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import type { OpenClawStateWorkerOperations } from "./openclaw-state-worker-contract.js";
import { runOpenClawStateWorkerOperation } from "./openclaw-state-worker-store.js";
import { parseUserModelAuthProfileId } from "./user-model-account-id.js";
import { registerUserModelAuthProfileSecrets } from "./user-model-accounts.js";
import {
  captureUserProfileAuthorityRead,
  fenceUserProfileModelAccountLinks,
  fenceUserModelAccountGrant,
} from "./user-profile-events.js";

type AccountOptions = Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
  context?: OpenClawStateWorkerContext;
};
type Mutation =
  | "userProfiles.modelAccount.connect"
  | "userProfiles.modelAccount.link"
  | "userProfiles.modelAccount.expire"
  | "userProfiles.modelAccount.grant.create"
  | "userProfiles.modelAccount.grant.revoke"
  | "userProfiles.modelAccount.grant.setLimits"
  | "userProfiles.modelAccount.unlink";

function mutationAdmission(
  context: OpenClawStateWorkerContext,
  profileId: string,
  assertCurrent: (roles?: readonly ModelAccountRole[]) => void,
  authorityProfileIds: readonly string[],
  grantId?: string,
  invalidateAccountAuthority = true,
) {
  return {
    createAdmission: ((operation) => {
      let fence: ReturnType<typeof fenceUserProfileModelAccountLinks> | undefined;
      const admission = createSqliteWorkerOperationAdmission((request, grant) => {
        if (
          (request.stage !== "transaction" && request.stage !== "commit") ||
          !isRecord(request.facts) ||
          request.facts.kind !== (grantId ? "model-account-grant" : "model-account-links") ||
          request.facts.grantId !== grantId ||
          request.facts.profileId !== profileId ||
          !Array.isArray(request.facts.roles) ||
          !request.facts.roles.every(
            (role): role is ModelAccountRole =>
              isRecord(role) &&
              typeof role.profileId === "string" &&
              (role.role === null || typeof role.role === "string"),
          ) ||
          request.facts.roles.length !== authorityProfileIds.length ||
          !request.facts.roles.every((role, index) => role.profileId === authorityProfileIds[index])
        ) {
          throw new Error("Personal account mutation requires exact transaction admission");
        }
        context.admission.assertCurrent();
        assertCurrent(request.facts.roles);
        if (request.stage === "commit" && invalidateAccountAuthority) {
          fence ??= grantId
            ? fenceUserModelAccountGrant(context.admission, grantId)
            : fenceUserProfileModelAccountLinks(context.admission, profileId);
        }
        grant();
      });
      void operation.settled.then((outcome) =>
        fence?.settle(outcome.kind !== "unknown" || admission.committed !== undefined),
      );
      return { admission, nativeLocations: [context.admission.databasePath] };
    }) satisfies SqliteWorkerAdmissionFactory,
  };
}

function mutate<Key extends Mutation>(
  type: Key,
  input: OpenClawStateWorkerOperations[Key]["input"],
  assertCurrent: (roles?: readonly ModelAccountRole[]) => void,
  options: AccountOptions,
) {
  const context = options.context ?? captureOpenClawStateWorkerContext(options);
  const captured = structuredClone(input);
  assertCurrent();
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type, input: captured }),
    mutationAdmission(
      context,
      captured.profileId,
      assertCurrent,
      captured.authorityProfileIds ?? [],
      "grantId" in captured ? captured.grantId : undefined,
      type !== "userProfiles.modelAccount.grant.setLimits",
    ),
  );
}

export function expireSelectedUserModelAccountAsync(
  params: {
    profileId: string;
    authProfileId: string;
    credential: AuthProfileCredential;
    assertCurrent: (roles?: readonly ModelAccountRole[]) => void;
    authorityProfileIds?: readonly string[];
    grantSelection?: { grantId: string; recipientProfileId: string; modelId: string };
  },
  options: AccountOptions = {},
) {
  return mutate(
    "userProfiles.modelAccount.expire",
    {
      profileId: params.profileId,
      authProfileId: params.authProfileId,
      credential: params.credential,
      authorityProfileIds: [...(params.authorityProfileIds ?? [])],
      grantSelection: params.grantSelection,
    },
    params.assertCurrent,
    options,
  );
}

/** The provider compares identities before BEGIN; the worker compares the exact current rows. */
export function connectUserModelAccountAsync(
  params: {
    ownerProfileId: string;
    credential: AuthProfileCredential;
    matchesCredential?: (credential: AuthProfileCredential) => boolean;
    assertCurrent: (roles?: readonly ModelAccountRole[]) => void;
    authorityProfileIds?: readonly string[];
    requireProtectedStorage?: boolean;
  },
  options: AccountOptions = {},
) {
  const context = options.context ?? captureOpenClawStateWorkerContext(options);
  const credential = structuredClone(params.credential);
  const { ownerProfileId: profileId, assertCurrent, matchesCredential } = params;
  const authorityProfileIds = [...(params.authorityProfileIds ?? [])];
  assertCurrent();
  return runOpenClawStateWorkerOperation(
    context,
    async (scope) => {
      const candidate = await scope.execute({
        type: "userProfiles.modelAccount.selected",
        input: {
          profileId,
          provider: credential.provider,
          requireProtectedStorage: params.requireProtectedStorage,
        },
      });
      context.admission.assertCurrent();
      assertCurrent();
      if (candidate) {
        registerUserModelAuthProfileSecrets(candidate.credential);
      }
      const replacement =
        candidate && matchesCredential?.(structuredClone(candidate.credential))
          ? candidate
          : undefined;
      return scope.execute({
        type: "userProfiles.modelAccount.connect",
        input: {
          profileId,
          credential,
          replacement,
          authorityProfileIds,
          requireProtectedStorage: params.requireProtectedStorage,
        },
      });
    },
    mutationAdmission(context, profileId, assertCurrent, authorityProfileIds),
  );
}

export function setUserProfileAuthLinkAsync(
  params: {
    profileId: string;
    provider: string;
    authProfileId: string;
    assertCurrent: (roles?: readonly ModelAccountRole[]) => void;
    authorityProfileIds?: readonly string[];
  },
  options: AccountOptions = {},
) {
  const { assertCurrent, ...input } = params;
  return mutate("userProfiles.modelAccount.link", input, assertCurrent, options);
}

export function clearUserProfileAuthLinkAsync(
  params: Omit<Parameters<typeof setUserProfileAuthLinkAsync>[0], "authProfileId">,
  options: AccountOptions = {},
) {
  const { assertCurrent, ...input } = params;
  return mutate("userProfiles.modelAccount.unlink", input, assertCurrent, options);
}

async function read<
  Key extends
    | "userProfiles.modelAccount.list"
    | "userProfiles.modelAccount.selected"
    | "userProfiles.modelAccount.grant.list"
    | "userProfiles.modelAccount.grant.outgoing"
    | "userProfiles.modelAccount.grant.selected"
    | "userProfiles.modelAccount.grant.storage",
>(type: Key, input: OpenClawStateWorkerOperations[Key]["input"], options: AccountOptions) {
  const context = options.context ?? captureOpenClawStateWorkerContext(options);
  const captured = structuredClone(input);
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type, input: captured }),
    { existingOnly: true },
  );
  context.admission.assertCurrent();
  return result;
}

export async function listUserModelAccountsAsync(
  params: { profileId: string; cursor?: string; requireProtectedStorage?: boolean },
  options: AccountOptions = {},
) {
  return (await read("userProfiles.modelAccount.list", params, options)) ?? { accounts: [] };
}

export function createUserModelAccountGrantAsync(
  params: OpenClawStateWorkerOperations["userProfiles.modelAccount.grant.create"]["input"] & {
    assertCurrent: () => void;
  },
  options: AccountOptions = {},
) {
  const { assertCurrent, ...input } = params;
  return mutate("userProfiles.modelAccount.grant.create", input, assertCurrent, options);
}

export function revokeUserModelAccountGrantAsync(
  params: OpenClawStateWorkerOperations["userProfiles.modelAccount.grant.revoke"]["input"] & {
    assertCurrent: () => void;
  },
  options: AccountOptions = {},
) {
  const { assertCurrent, ...input } = params;
  return mutate("userProfiles.modelAccount.grant.revoke", input, assertCurrent, options);
}

export function listUserModelAccountGrantsAsync(
  params: OpenClawStateWorkerOperations["userProfiles.modelAccount.grant.list"]["input"],
  options: AccountOptions = {},
) {
  return read("userProfiles.modelAccount.grant.list", params, options);
}

export function listOutgoingUserModelAccountGrantsAsync(
  params: OpenClawStateWorkerOperations["userProfiles.modelAccount.grant.outgoing"]["input"],
  options: AccountOptions = {},
) {
  return read("userProfiles.modelAccount.grant.outgoing", params, options);
}

export function setUserModelAccountGrantLimitsAsync(
  params: OpenClawStateWorkerOperations["userProfiles.modelAccount.grant.setLimits"]["input"] & {
    assertCurrent: () => void;
  },
  options: AccountOptions = {},
) {
  const { assertCurrent, ...input } = params;
  return mutate("userProfiles.modelAccount.grant.setLimits", input, assertCurrent, options);
}

export async function readSelectedUserModelAccountGrantAsync(
  params: OpenClawStateWorkerOperations["userProfiles.modelAccount.grant.selected"]["input"],
  options: AccountOptions = {},
) {
  const result = await read("userProfiles.modelAccount.grant.selected", params, options);
  if (result) {
    registerUserModelAuthProfileSecrets(result.account.credential);
  }
  return result;
}

export async function readUserModelAccountGrantStorageAsync(options: AccountOptions = {}) {
  return (await read("userProfiles.modelAccount.grant.storage", undefined, options)) ?? [];
}

export async function readUserModelAccountSummaryAsync(
  params: { profileId: string; authProfileId: string },
  options: AccountOptions = {},
) {
  const context = options.context ?? captureOpenClawStateReadWorkerContext(options);
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "userModelAccounts.summary", ...params },
    { context, current: true, preferIndependentWarmRead: true },
  );
  context.admission.assertCurrent();
  if (reply && (!reply.ok || reply.type !== "userModelAccounts.summary")) {
    throw new Error(reply.ok ? "Unexpected personal account summary reply" : reply.message);
  }
  return reply?.account;
}

export async function readUserModelAccountSelectionAsync(
  params: { profileId?: string; authProfileId: string },
  options: AccountOptions = {},
) {
  const context = options.context ?? captureOpenClawStateReadWorkerContext(options);
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "userModelAccounts.selection", ...params },
    { context, current: true, preferIndependentWarmRead: true },
  );
  context.admission.assertCurrent();
  if (reply && (!reply.ok || reply.type !== "userModelAccounts.selection")) {
    throw new Error(reply.ok ? "Unexpected personal account selection reply" : reply.message);
  }
  return reply?.selection;
}

/** Account pins retain the identity writer's authority, independently of default links. */
export async function prepareUserModelAccountAuthority(
  params: { profileId: string; authProfileId: string },
  options: AccountOptions = {},
) {
  const { profileId, authProfileId } = params;
  const locator = parseUserModelAuthProfileId(authProfileId);
  if (!locator) {
    return undefined;
  }
  const context = options.context ?? captureOpenClawStateWorkerContext(options);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const authority = await captureUserProfileAuthorityRead(
      context.admission,
      undefined,
      "identity",
    );
    const account = await readUserModelAccountSummaryAsync(
      { profileId, authProfileId },
      { context },
    );
    if (!account) {
      return undefined;
    }
    // Merge publishes every changed alias; a link edit or reconnect keeps this pin valid.
    const isCurrent = authority.bind([profileId, locator.ownerProfileId]);
    if (isCurrent) {
      return { provider: account.provider, isCurrent };
    }
  }
  throw new Error("Personal model account ownership changed while preparing the selection");
}

/** Only provider preparation consumes the private selected credential, never an RPC reply. */
export async function readSelectedUserModelAccountAsync(
  profileId: string,
  provider: string,
  options: AccountOptions = {},
  requireProtectedStorage = false,
) {
  const result = await read(
    "userProfiles.modelAccount.selected",
    { profileId, provider, requireProtectedStorage },
    options,
  );
  if (result) {
    registerUserModelAuthProfileSecrets(result.credential);
  }
  return result;
}

export { listUserProfileAuthLinksAsync } from "./user-model-accounts.js";
