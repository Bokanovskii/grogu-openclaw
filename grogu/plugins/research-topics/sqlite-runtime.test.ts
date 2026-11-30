import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createSqliteWorkerWriteAdmission,
  observeSqliteWorkerCommittedFacts,
  openSqliteWorkerStore,
  runSqliteWorkerStoreOperation,
  type RetainedWorkerTransactionAdmission,
  type SqliteWorkerAdmissionFactory,
  type SqliteWorkerOperationAdmission,
  type SqliteWorkerStore,
  type SqliteWorkerStoreContextV1,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { EncryptionFixtureOperations } from "./sqlite-runtime.test-support.js";

const stores: SqliteWorkerStore<EncryptionFixtureOperations>[] = [];
const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await Promise.all(stores.map((store) => store.close()));
    vi.unstubAllEnvs();
    cleanup();
  }),
);
let context: SqliteWorkerStoreContextV1;
let filename: string;
let store: SqliteWorkerStore<EncryptionFixtureOperations>;
const open = async (databasePath = filename, selectedContext = context) => {
  const owner = await openSqliteWorkerStore<EncryptionFixtureOperations>(
    {
      databasePath,
      input: {},
      moduleUrl: new URL("./sqlite-runtime.test-support.ts", import.meta.url),
    },
    selectedContext,
  );
  stores.push(owner);
  return owner;
};
const run = <T>(
  operation: (scope: Pick<SqliteWorkerStore<EncryptionFixtureOperations>, "execute">) => Promise<T>,
  createAdmission = createSqliteWorkerWriteAdmission(() => {}, [filename]),
) =>
  runSqliteWorkerStoreOperation(store, operation, context.stateContext, () => {}, createAdmission);

beforeAll(async () => {
  const root = dirs.make("research-sqlite-sdk-", process.cwd());
  const stateDir = path.join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const keyPath = path.join(root, "storage-key");
  writeFileSync(keyPath, Buffer.alloc(32, 83), { mode: 0o600 });
  context = {
    version: 1,
    stateContext: {
      environment: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath },
    },
    assertCurrent: () => {},
  };
  filename = path.join(stateDir, "fixture.sqlite");
  store = await open();
});

it("uses captured key admission, rejects inherited-key fallback, and binds encrypted bytes to context", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", context.stateContext.environment.OPENCLAW_STATE_DIR);
  vi.stubEnv(
    "OPENCLAW_PROTECTED_STORAGE_KEY_FILE",
    context.stateContext.environment.OPENCLAW_PROTECTED_STORAGE_KEY_FILE,
  );
  await expect(
    open(path.join(path.dirname(filename), "missing.sqlite"), {
      ...context,
      stateContext: {
        environment: { OPENCLAW_STATE_DIR: context.stateContext.environment.OPENCLAW_STATE_DIR },
      },
    }),
  ).rejects.toThrow("captured environment");
  vi.unstubAllEnvs();
  await run((scope) =>
    scope.execute({
      type: "write",
      input: { text: "synthetic private bytes", context: "member:one:lane:research" },
    }),
  );
  await expect(
    run((scope) =>
      scope.execute({
        type: "read",
        input: { context: "member:one:lane:research" },
      }),
    ),
  ).resolves.toMatchObject({ text: "synthetic private bytes" });
  await expect(
    run((scope) =>
      scope.execute({
        type: "read",
        input: { context: "member:two:lane:research" },
      }),
    ),
  ).rejects.toThrow();
  for (const name of readdirSync(path.dirname(filename)).filter((name) =>
    name.startsWith("fixture.sqlite"),
  )) {
    expect(
      readFileSync(path.join(path.dirname(filename), name)).includes(
        Buffer.from("synthetic private bytes"),
      ),
    ).toBe(false);
  }
});

it("retains native byte receipts when reply serialization fails after physical commit", async () => {
  const previous = await run((scope) =>
    scope.execute({
      type: "read",
      input: { context: "member:one:lane:research" },
    }),
  );
  const publications: unknown[] = [];
  const owners: {
    admission: SqliteWorkerOperationAdmission;
    retained: RetainedWorkerTransactionAdmission;
  }[] = [];
  const createAdmission: SqliteWorkerAdmissionFactory = (retained) => {
    const owned = createSqliteWorkerWriteAdmission(() => {}, [filename])(retained);
    observeSqliteWorkerCommittedFacts(owned.admission, ({ facts }) => {
      publications.push(facts);
    });
    owners.push({ admission: owned.admission, retained });
    return owned;
  };
  await expect(
    run(
      (scope) =>
        scope.execute({
          type: "write",
          input: {
            text: "durable despite lost reply",
            context: "member:one:lane:research",
            loseReply: true,
          },
        }),
      createAdmission,
    ),
  ).rejects.toThrow();
  await Promise.all(owners.map(({ retained }) => retained.settled));
  expect(publications).toHaveLength(1);
  expect(owners[0]?.admission.committed?.facts).toEqual(publications[0]);
  await store.close();
  store = await open();
  const persisted = await run((scope) =>
    scope.execute({
      type: "read",
      input: { context: "member:one:lane:research" },
    }),
  );
  expect(persisted.text).toBe("durable despite lost reply");
  expect(publications[0]).toEqual({
    kind: "fixture-storage",
    beforeBytes: previous.storedBytes,
    afterBytes: persisted.storedBytes,
  });
});

it("publishes no native byte receipt for commit refusal and preserves the previous ciphertext", async () => {
  const previous = await run((scope) =>
    scope.execute({
      type: "read",
      input: { context: "member:one:lane:research" },
    }),
  );
  const publications: unknown[] = [];
  const createAdmission: SqliteWorkerAdmissionFactory = (retained) => {
    const owned = createSqliteWorkerWriteAdmission(
      (request) => {
        if (request.stage === "commit") {
          throw new Error("Synthetic commit refusal");
        }
      },
      [filename],
    )(retained);
    observeSqliteWorkerCommittedFacts(owned.admission, ({ facts }) => {
      publications.push(facts);
    });
    return owned;
  };
  await expect(
    run(
      (scope) =>
        scope.execute({
          type: "write",
          input: { text: "must roll back", context: "member:one:lane:research" },
        }),
      createAdmission,
    ),
  ).rejects.toThrow("Synthetic commit refusal");
  expect(publications).toEqual([]);
  await expect(
    run((scope) =>
      scope.execute({
        type: "read",
        input: { context: "member:one:lane:research" },
      }),
    ),
  ).resolves.toEqual(previous);
});
