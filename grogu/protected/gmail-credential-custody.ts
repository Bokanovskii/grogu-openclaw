import type { executeGmailMcpOperation } from "./gmail-mcp.js";
import type { createGmailOAuthAdmission } from "./gmail-oauth-admission.js";
import type { GmailSearchProgress } from "./gmail-search-diagnostics.js";

type AcceptCredential = Parameters<typeof createGmailOAuthAdmission>[0]["acceptCredential"];
type Credential = Parameters<AcceptCredential>[0]["credential"];
type SignInProof = Parameters<AcceptCredential>[0]["signInProof"];
type Slot = Readonly<{ profileId: string; connectionId: string }>;
type Connection = Slot & Readonly<{ googleAccountId?: string }>;
type PinnedConnection = Slot & Readonly<{ googleAccountId: string }>;
type Authority = Readonly<{
  connection: Connection;
  sessionHash: string;
  signal: AbortSignal;
  assertCurrent: () => undefined;
}>;
type LiveOperation = Pick<Authority, "signal" | "assertCurrent">;
type GrantState =
  | Readonly<{ credential: Credential }>
  | Readonly<{ credential: null; retiredGrantVersion: string | null }>;
type State = Readonly<{ googleAccountId: string }> & GrantState;
type Snapshot = State & Readonly<{ version: string }>;
type AdapterOperation = Parameters<typeof executeGmailMcpOperation>[0];
type AdapterRequest = Omit<
  AdapterOperation,
  keyof LiveOperation | "accessToken" | "diagnostics" | "revalidateCurrent" | "revalidateApproval"
>;
type AdapterResult = Awaited<ReturnType<typeof executeGmailMcpOperation>>;

type EncryptedStore = {
  read: (slot: Slot) => Promise<Snapshot | undefined>;
  // Compare and check authority inside the writer transaction. Null credentials leave a
  // tombstone, even in an empty slot. Never reuse a committed version.
  compareAndSet: (input: {
    slot: Slot;
    expectedVersion: string | null;
    state: State;
    // Owner offline material: undefined keeps the expected grant's, null drops it.
    refreshToken?: string | null;
    assertCurrent: LiveOperation["assertCurrent"];
  }) => Promise<string | null>;
  // The admitted state owner must invalidate old versions at commit, not on the next read.
  assertCurrent: (slot: Slot, version: string | null) => undefined;
  assertGrantRetired: (slot: Slot, retiredGrantVersion: string) => undefined;
};

async function boundary<T>(message: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    // Transport and storage failures may contain bearer material, including in their causes.
    throw new Error(message);
  }
}

function isUsable(credential: Credential) {
  return (
    typeof credential.accessToken === "string" &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(credential.accessToken) &&
    Number.isSafeInteger(credential.expiresAt) &&
    Date.now() < credential.expiresAt
  );
}

function accessGrant({ accessToken, expiresAt }: Credential): Credential {
  return Object.freeze({ accessToken, expiresAt });
}

/** Authority and Google subject verification come from protected server owners. */
export function createGmailCredentialCustody(deps: {
  store: EncryptedStore;
  enrollment?: { expectedGoogleAddress: string };
  verifyGoogleAccount: (
    input: LiveOperation & {
      credential: Credential;
      signInProof?: SignInProof;
      expectedGoogleAddress?: string;
    },
  ) => Promise<string>;
  // The refresh owner verifies the Google subject itself and may rotate its stored material.
  refresh: (
    input: LiveOperation & { connection: PinnedConnection; version: string },
  ) => Promise<Readonly<{ credential: Credential; refreshToken?: string }> | null>;
  // Resolve only after provider acknowledgment; check authority just before sending.
  revoke: (
    input: LiveOperation & {
      connection: PinnedConnection;
      credential: Credential;
      version: string;
    },
  ) => Promise<void>;
  execute: typeof executeGmailMcpOperation;
}) {
  const { store } = deps;
  // One provider refresh per stored grant; concurrent readers share its outcome.
  const renewals = new Map<string, Promise<string | undefined>>();

  function admit(authority: Authority) {
    const { profileId, connectionId, googleAccountId } = authority.connection;
    if (googleAccountId === undefined && !deps.enrollment) {
      throw new Error("Gmail account enrollment is disabled.");
    }
    const slot = Object.freeze({ profileId, connectionId });
    const { signal, assertCurrent: assertAdmission, sessionHash } = authority;
    const assertCurrent = () => {
      try {
        signal.throwIfAborted();
        if (assertAdmission() === undefined) {
          return undefined;
        }
      } catch {
        // Use the fixed error below; admission failures are not public diagnostics.
      }
      throw new Error("Gmail connection is no longer authorized.");
    };
    assertCurrent();
    return { googleAccountId, slot, sessionHash, signal, assertCurrent };
  }

  function assertReadAdmission(
    admission: ReturnType<typeof admit>,
    diagnostics?: GmailSearchProgress,
  ) {
    try {
      admission.assertCurrent();
    } catch (error) {
      diagnostics?.parsed(admission.signal.aborted ? "authority-canceled" : "authority-login");
      throw error;
    }
  }

  async function load(admission: ReturnType<typeof admit>, diagnostics?: GmailSearchProgress) {
    const snapshot = await boundary("Gmail credential storage could not be read.", () =>
      store.read(admission.slot),
    ).catch((error: unknown) => {
      diagnostics?.parsed("authority-grant-read");
      throw error;
    });
    assertReadAdmission(admission, diagnostics);
    if (
      snapshot &&
      admission.googleAccountId !== undefined &&
      snapshot.googleAccountId !== admission.googleAccountId
    ) {
      diagnostics?.parsed("authority-grant-changed");
      throw new Error("Gmail connection does not match the admitted account.");
    }
    return snapshot;
  }

  function fence(
    admission: ReturnType<typeof admit>,
    version: string | null,
    diagnostics?: GmailSearchProgress,
  ) {
    assertReadAdmission(admission, diagnostics);
    try {
      return store.assertCurrent(admission.slot, version);
    } catch {
      diagnostics?.parsed("authority-grant-fence");
      throw new Error("Gmail connection changed. Try again.");
    }
  }

  async function commit(
    admission: ReturnType<typeof admit>,
    expectedVersion: string | null,
    state: State,
    assertCurrent: LiveOperation["assertCurrent"],
    refreshToken?: string | null,
  ) {
    const assertWrite = () => {
      assertCurrent();
      if (state.credential && !isUsable(state.credential)) {
        throw new Error("Gmail access grant is invalid or expired.");
      }
      return undefined;
    };
    assertWrite();
    const version = await boundary("Gmail credential storage could not be updated.", () =>
      store.compareAndSet({
        slot: admission.slot,
        expectedVersion,
        state,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        assertCurrent: assertWrite,
      }),
    );
    if (version === null) {
      throw new Error("Gmail connection changed. Try again.");
    }
    return version;
  }

  async function verify(
    live: LiveOperation,
    credential: Credential,
    pinnedAccount: string | undefined,
    signInProof?: SignInProof,
  ) {
    live.assertCurrent();
    if (!isUsable(credential)) {
      throw new Error("Gmail access grant is invalid or expired.");
    }
    const expectedGoogleAddress =
      pinnedAccount === undefined && signInProof
        ? deps.enrollment?.expectedGoogleAddress
        : undefined;
    if (pinnedAccount === undefined && expectedGoogleAddress === undefined) {
      throw new Error("Gmail account enrollment is disabled.");
    }
    const account = await boundary("Gmail account could not be verified.", () =>
      deps.verifyGoogleAccount({ ...live, credential, signInProof, expectedGoogleAddress }),
    );
    if (pinnedAccount !== undefined && account !== pinnedAccount) {
      throw new Error("Gmail connection does not match the admitted account.");
    }
    return account;
  }

  // Returns the version of a usable grant, renewing an expired one through the refresh owner.
  async function renew(admission: ReturnType<typeof admit>, snapshot: Snapshot | undefined) {
    if (!snapshot?.credential) {
      return undefined;
    }
    if (isUsable(snapshot.credential)) {
      return snapshot.version;
    }
    const { version, googleAccountId } = snapshot;
    let pending = renewals.get(version);
    if (!pending) {
      const assertCurrent = () => fence(admission, version);
      pending = (async () => {
        assertCurrent();
        const next = await boundary("Gmail access could not be refreshed.", () =>
          deps.refresh({
            connection: { ...admission.slot, googleAccountId },
            version,
            signal: admission.signal,
            assertCurrent,
          }),
        );
        assertCurrent();
        if (!next) {
          return undefined;
        }
        return commit(
          admission,
          version,
          { googleAccountId, credential: accessGrant(next.credential) },
          assertCurrent,
          next.refreshToken,
        );
      })().finally(() => renewals.delete(version));
      renewals.set(version, pending);
    }
    const renewed = await pending;
    admission.assertCurrent();
    return renewed;
  }

  return {
    // The usable stored grant version, renewed if expired; undefined when sign-in is needed.
    async currentGrant(authority: Authority) {
      const admission = admit(authority);
      return renew(admission, await load(admission));
    },

    // Only the short-lived access grant, renewed if expired; the refresh material never leaves.
    async readAccessGrant(authority: Authority) {
      const admission = admit(authority);
      const version = await renew(admission, await load(admission));
      const current = version === undefined ? undefined : await load(admission);
      if (current?.version !== version || !current?.credential || !isUsable(current.credential)) {
        return undefined;
      }
      return accessGrant(current.credential);
    },

    async pinAccessGrant(authority: Authority, expectedVersion: string) {
      const admission = admit(authority);
      const snapshot = await load(admission);
      if (
        snapshot?.version !== expectedVersion ||
        !snapshot.credential ||
        !isUsable(snapshot.credential)
      ) {
        return undefined;
      }
      const {
        version,
        credential: { expiresAt },
      } = snapshot;
      const assertCurrent = () => {
        fence(admission, version);
        if (Date.now() >= expiresAt) {
          throw new Error("Gmail access expired. Try again.");
        }
        return undefined;
      };
      assertCurrent();
      return assertCurrent;
    },

    async status(authority: Authority, revalidate: () => Promise<void>) {
      const admission = admit(authority);
      const snapshot = await load(admission);
      await revalidate();
      fence(admission, snapshot?.version ?? null);
      if (!snapshot?.credential) {
        return "disconnected" as const;
      }
      return (await renew(admission, snapshot).catch(() => undefined))
        ? ("connected" as const)
        : ("reauthorization_required" as const);
    },

    // Capture before the OAuth attempt starts. Route its single callback to this exact acceptor.
    async prepareSignIn(
      authority: Authority,
      { replaceConnected = true }: { replaceConnected?: boolean } = {},
    ): Promise<AcceptCredential> {
      const admission = admit(authority);
      const snapshot = await load(admission);
      if (!replaceConnected && snapshot?.credential && isUsable(snapshot.credential)) {
        throw new Error("Gmail is already connected.");
      }
      const version = snapshot?.version ?? null;
      const pinnedAccount = admission.googleAccountId ?? snapshot?.googleAccountId;
      return async ({
        owner,
        signal: callbackSignal,
        assertCurrent: assertCallback,
        credential: received,
        signInProof,
        refreshToken,
      }) => {
        if (
          owner.profileId !== admission.slot.profileId ||
          owner.sessionHash !== admission.sessionHash
        ) {
          throw new Error("Gmail sign-in does not match the admitted session.");
        }
        const credential = accessGrant(received);
        const signal = AbortSignal.any([admission.signal, callbackSignal]);
        const assertCurrent = (checkVersion = true) => {
          try {
            signal.throwIfAborted();
            if (assertCallback() === undefined) {
              return checkVersion ? fence(admission, version) : admission.assertCurrent();
            }
          } catch {
            // Neither callback authority nor its errors cross the custody boundary.
          }
          throw new Error("Gmail sign-in is no longer authorized.");
        };
        assertCurrent(false);
        // The browser round trip can span a shared-state checkpoint. Re-admit the
        // original version through the worker; never substitute a newer grant.
        if (((await load(admission))?.version ?? null) !== version) {
          throw new Error("Gmail sign-in is no longer authorized.");
        }
        const googleAccountId = await verify(
          { signal, assertCurrent },
          credential,
          pinnedAccount,
          signInProof,
        );
        await commit(
          admission,
          version,
          { googleAccountId, credential },
          assertCurrent,
          refreshToken ?? null,
        );
      };
    },

    async execute(
      authority: Authority,
      request: AdapterRequest,
      privateDelivery?: {
        pinnedVersion?: string;
        diagnostics?: GmailSearchProgress;
        revalidate: () => Promise<void>;
        release: (result: AdapterResult) => undefined;
      },
    ): Promise<
      | { kind: "disconnected" | "reauthorization-required" }
      | { kind: "completed"; result: AdapterResult }
    > {
      const admission = admit(authority);
      const diagnostics = privateDelivery?.diagnostics;
      const snapshot = await load(admission, diagnostics);
      diagnostics?.stage("custody-credential-read");
      const pinnedVersion = privateDelivery?.pinnedVersion;
      if (
        pinnedVersion !== undefined &&
        (snapshot?.version !== pinnedVersion || !snapshot.credential)
      ) {
        diagnostics?.parsed("authority-grant-changed");
        throw new Error("The approved Gmail access grant is no longer current.");
      }
      if (!snapshot?.credential) {
        return { kind: "disconnected" };
      }
      let { version, credential } = snapshot;
      const { googleAccountId } = snapshot;
      if (!isUsable(credential)) {
        if (pinnedVersion !== undefined) {
          diagnostics?.parsed("authority-credential-expired");
          throw new Error("The approved Gmail access grant has expired.");
        }
        const renewed = await renew(admission, snapshot);
        const current = renewed === undefined ? undefined : await load(admission);
        if (renewed === undefined || !current?.credential || current.version !== renewed) {
          return { kind: "reauthorization-required" };
        }
        version = renewed;
        credential = current.credential;
      }
      const assertCurrent = () => {
        fence(admission, version, diagnostics);
        if (!isUsable(credential)) {
          diagnostics?.parsed("authority-credential-expired");
          throw new Error("Gmail access expired. Try again.");
        }
        return undefined;
      };
      const revalidateLogin = privateDelivery
        ? async () => {
            try {
              await privateDelivery.revalidate();
            } catch (error) {
              diagnostics?.parsed(
                admission.signal.aborted ? "authority-canceled" : "authority-login",
              );
              throw error;
            }
          }
        : undefined;
      const revalidateGrant = revalidateLogin
        ? async () => {
            await revalidateLogin();
            // Unrelated SQLite checkpoints can stale the cached observation.
            // Read it again, but never substitute a newer credential.
            const current = await load(admission, diagnostics);
            if (
              current?.version !== version ||
              current.googleAccountId !== googleAccountId ||
              current.credential?.accessToken !== credential.accessToken ||
              current.credential.expiresAt !== credential.expiresAt
            ) {
              diagnostics?.parsed("authority-grant-changed");
              throw new Error("The approved Gmail access grant is no longer current.");
            }
            assertCurrent();
          }
        : undefined;
      const revalidatePinned = pinnedVersion === undefined ? undefined : revalidateGrant;
      assertCurrent();
      diagnostics?.stage("access-token-available");
      const result = await boundary("Gmail read could not finish.", () =>
        deps.execute({
          ...request,
          accessToken: credential.accessToken,
          signal: admission.signal,
          assertCurrent,
          ...(revalidateGrant ? { revalidateApproval: revalidateGrant } : {}),
          ...(revalidatePinned ? { revalidateCurrent: revalidatePinned } : {}),
          ...(diagnostics ? { diagnostics } : {}),
        }),
      );
      assertCurrent();
      if (privateDelivery && revalidateLogin) {
        await boundary(
          "Gmail read result could not be released.",
          revalidatePinned ?? revalidateLogin,
        );
        // Revalidation may yield to grant changes. Release under the same grant fence as both sends.
        assertCurrent();
        try {
          privateDelivery.release(result);
        } catch {
          throw new Error("Gmail read result could not be released.");
        }
      }
      return { kind: "completed", result };
    },

    async disconnect(authority: Authority): Promise<{
      kind: "disconnected";
      providerRevocation: "not-attempted" | "confirmed" | "unconfirmed";
    }> {
      const admission = admit(authority);
      const snapshot = await load(admission);
      const googleAccountId = admission.googleAccountId ?? snapshot?.googleAccountId;
      if (googleAccountId === undefined) {
        // The owner drains pending callbacks before disconnect. There is no pin to retire yet.
        fence(admission, null);
        return { kind: "disconnected", providerRevocation: "not-attempted" };
      }
      // Repeated disconnects fence pending sign-ins without canceling this grant's revocation.
      const retiredGrantVersion = snapshot?.credential
        ? snapshot.version
        : (snapshot?.retiredGrantVersion ?? null);
      await commit(
        admission,
        snapshot?.version ?? null,
        { googleAccountId, credential: null, retiredGrantVersion },
        admission.assertCurrent,
      );
      if (!snapshot?.credential) {
        return { kind: "disconnected", providerRevocation: "not-attempted" };
      }
      const assertCurrent = () => {
        admission.assertCurrent();
        try {
          return store.assertGrantRetired(admission.slot, snapshot.version);
        } catch {
          throw new Error("Gmail connection changed. Try again.");
        }
      };
      try {
        assertCurrent();
        await deps.revoke({
          connection: { ...admission.slot, googleAccountId },
          credential: snapshot.credential,
          version: snapshot.version,
          signal: admission.signal,
          assertCurrent,
        });
        return { kind: "disconnected", providerRevocation: "confirmed" };
      } catch {
        return { kind: "disconnected", providerRevocation: "unconfirmed" };
      }
    },
  };
}
