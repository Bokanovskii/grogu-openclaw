import type { executeGmailMcpOperation } from "./gmail-mcp.js";
import type { createGmailOAuthAdmission } from "./gmail-oauth-admission.js";

type AcceptCredential = Parameters<typeof createGmailOAuthAdmission>[0]["acceptCredential"];
type Credential = Parameters<AcceptCredential>[0]["credential"];
type SignInProof = Parameters<AcceptCredential>[0]["signInProof"];
type Connection = Readonly<{ profileId: string; connectionId: string; googleAccountId: string }>;
type Slot = Pick<Connection, "profileId" | "connectionId">;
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
type AdapterRequest =
  | Omit<Extract<AdapterOperation, { mode: "foreground" }>, keyof LiveOperation | "accessToken">
  | Omit<Extract<AdapterOperation, { mode: "unattended" }>, keyof LiveOperation | "accessToken">;
type AdapterResult = Awaited<ReturnType<typeof executeGmailMcpOperation>>;

type EncryptedStore = {
  read: (slot: Slot) => Promise<Snapshot | undefined>;
  // Compare and check authority inside the writer transaction. Null credentials leave a
  // tombstone, even in an empty slot. Never reuse a committed version.
  compareAndSet: (input: {
    slot: Slot;
    expectedVersion: string | null;
    state: State;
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
  verifyGoogleAccount: (
    input: LiveOperation & { credential: Credential; signInProof?: SignInProof },
  ) => Promise<string>;
  // No refresh token is accepted here. A future admitted refresh owner supplies only access grants.
  refresh: (input: LiveOperation & { connection: Connection }) => Promise<Credential | null>;
  // Resolve only after provider acknowledgment; check authority just before sending.
  revoke: (
    input: LiveOperation & { connection: Connection; credential: Credential },
  ) => Promise<void>;
  execute: typeof executeGmailMcpOperation;
}) {
  const { store } = deps;

  function admit(authority: Authority) {
    const { profileId, connectionId, googleAccountId } = authority.connection;
    const connection = Object.freeze({ profileId, connectionId, googleAccountId });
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
    return { connection, slot, sessionHash, signal, assertCurrent };
  }

  async function load(admission: ReturnType<typeof admit>) {
    const snapshot = await boundary("Gmail credential storage could not be read.", () =>
      store.read(admission.slot),
    );
    admission.assertCurrent();
    if (snapshot && snapshot.googleAccountId !== admission.connection.googleAccountId) {
      throw new Error("Gmail connection does not match the admitted account.");
    }
    return snapshot;
  }

  function fence(admission: ReturnType<typeof admit>, version: string | null) {
    admission.assertCurrent();
    try {
      return store.assertCurrent(admission.slot, version);
    } catch {
      throw new Error("Gmail connection changed. Try again.");
    }
  }

  async function commit(
    admission: ReturnType<typeof admit>,
    expectedVersion: string | null,
    grant: GrantState,
    assertCurrent: LiveOperation["assertCurrent"],
  ) {
    const assertWrite = () => {
      assertCurrent();
      if (grant.credential && !isUsable(grant.credential)) {
        throw new Error("Gmail access grant is invalid or expired.");
      }
      return undefined;
    };
    assertWrite();
    const version = await boundary("Gmail credential storage could not be updated.", () =>
      store.compareAndSet({
        slot: admission.slot,
        expectedVersion,
        state: { googleAccountId: admission.connection.googleAccountId, ...grant },
        assertCurrent: assertWrite,
      }),
    );
    if (version === null) {
      throw new Error("Gmail connection changed. Try again.");
    }
    return version;
  }

  async function verify(
    admission: ReturnType<typeof admit>,
    live: LiveOperation,
    credential: Credential,
    signInProof?: SignInProof,
  ) {
    live.assertCurrent();
    if (!isUsable(credential)) {
      throw new Error("Gmail access grant is invalid or expired.");
    }
    const account = await boundary("Gmail account could not be verified.", () =>
      deps.verifyGoogleAccount({ ...live, credential, signInProof }),
    );
    if (account !== admission.connection.googleAccountId) {
      throw new Error("Gmail connection does not match the admitted account.");
    }
  }

  return {
    async pinAccessGrant(authority: Authority, expectedVersion: string) {
      const admission = admit(authority);
      const snapshot = await load(admission);
      if (
        snapshot?.version !== expectedVersion ||
        !snapshot.credential ||
        !isUsable(snapshot.credential)
      ) {
        throw new Error("The verified Gmail access grant is no longer current.");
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
      return !snapshot?.credential
        ? ("disconnected" as const)
        : isUsable(snapshot.credential)
          ? ("connected" as const)
          : ("reauthorization_required" as const);
    },

    // Capture before the OAuth attempt starts. Route its single callback to this exact acceptor.
    async prepareSignIn(
      authority: Authority,
      {
        replaceConnected = true,
        onCommitted,
      }: { replaceConnected?: boolean; onCommitted?: (version: string) => void } = {},
    ): Promise<AcceptCredential> {
      const admission = admit(authority);
      const snapshot = await load(admission);
      if (!replaceConnected && snapshot?.credential && isUsable(snapshot.credential)) {
        throw new Error("Gmail is already connected.");
      }
      const version = snapshot?.version ?? null;
      return async ({
        owner,
        signal: callbackSignal,
        assertCurrent: assertCallback,
        credential: received,
        signInProof,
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
        await verify(admission, { signal, assertCurrent }, credential, signInProof);
        const committed = await commit(admission, version, { credential }, assertCurrent);
        onCommitted?.(committed);
      };
    },

    async execute(
      authority: Authority,
      request: AdapterRequest,
      privateDelivery?: {
        pinnedVersion?: string;
        revalidate: () => Promise<void>;
        release: (result: AdapterResult) => undefined;
      },
    ): Promise<
      | { kind: "disconnected" | "reauthorization-required" }
      | { kind: "completed"; result: AdapterResult }
    > {
      const admission = admit(authority);
      const snapshot = await load(admission);
      const pinnedVersion = privateDelivery?.pinnedVersion;
      if (
        pinnedVersion !== undefined &&
        (snapshot?.version !== pinnedVersion || !snapshot.credential)
      ) {
        throw new Error("The approved Gmail access grant is no longer current.");
      }
      if (!snapshot?.credential) {
        return { kind: "disconnected" };
      }
      let { version, credential } = snapshot;
      if (!isUsable(credential)) {
        if (pinnedVersion !== undefined) {
          throw new Error("The approved Gmail access grant has expired.");
        }
        const previousVersion = version;
        const assertCurrent = () => fence(admission, previousVersion);
        assertCurrent();
        const next = await boundary("Gmail access could not be refreshed.", () =>
          deps.refresh({
            connection: admission.connection,
            signal: admission.signal,
            assertCurrent,
          }),
        );
        assertCurrent();
        if (!next) {
          return { kind: "reauthorization-required" };
        }
        credential = accessGrant(next);
        await verify(admission, { signal: admission.signal, assertCurrent }, credential);
        version = await commit(admission, previousVersion, { credential }, assertCurrent);
      }
      const assertCurrent = () => {
        fence(admission, version);
        if (!isUsable(credential)) {
          throw new Error("Gmail access expired. Try again.");
        }
        return undefined;
      };
      const revalidatePinned =
        pinnedVersion !== undefined && privateDelivery
          ? async () => {
              await privateDelivery.revalidate();
              // Unrelated SQLite checkpoints can stale the cached observation.
              // Read it again, but never substitute a newer credential.
              if ((await load(admission))?.version !== pinnedVersion) {
                throw new Error("The approved Gmail access grant is no longer current.");
              }
              assertCurrent();
            }
          : undefined;
      assertCurrent();
      const result = await boundary("Gmail read could not finish.", () =>
        deps.execute({
          ...request,
          accessToken: credential.accessToken,
          signal: admission.signal,
          assertCurrent,
          ...(revalidatePinned ? { revalidateCurrent: revalidatePinned } : {}),
        }),
      );
      assertCurrent();
      if (privateDelivery) {
        await boundary(
          "Gmail read result could not be released.",
          revalidatePinned ?? privateDelivery.revalidate,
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
      // Repeated disconnects fence pending sign-ins without canceling this grant's revocation.
      const retiredGrantVersion = snapshot?.credential
        ? snapshot.version
        : (snapshot?.retiredGrantVersion ?? null);
      await commit(
        admission,
        snapshot?.version ?? null,
        { credential: null, retiredGrantVersion },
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
          connection: admission.connection,
          credential: snapshot.credential,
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
