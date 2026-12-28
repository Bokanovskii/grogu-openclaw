import path from "node:path";
import { pathToFileURL } from "node:url";
import { withFileLock } from "openclaw/plugin-sdk/file-lock";
import {
  openSqliteWorkerStore,
  runSqliteWorkerStoreWrite,
  runSqliteWorkerStoreOperation,
  createSqliteWorkerWriteAdmission,
  observeSqliteWorkerCommittedFacts,
  type SqliteWorkerStore,
  type SqliteWorkerStoreContextV1,
  type SqliteWorkerAdmissionFactory,
  type SqliteWorkerOperationAdmission,
  type RetainedWorkerTransactionAdmission,
  type SqliteWorkerOperationSettlement,
  type SqliteWorkerNativeSettlement,
} from "openclaw/plugin-sdk/sqlite-runtime";
import type { createDelivery } from "./delivery.ts";
import { isHostResultSource, type HostResultPost } from "./member-publication.schema.ts";
import {
  parseLedgerRequest,
  researchReadActions,
  researchReadResult,
  validatePublicationPage,
} from "./schema.ts";
import type {
  CompletionReceipt,
  LedgerOperations,
  MemberMutationProjection,
  TopicDetailRecord,
  TopicRecord,
  MemberCommittedBytes,
} from "./schema.ts";

type Command<K extends keyof LedgerOperations> = { type: K; input: LedgerOperations[K]["input"] };
type WriteCommand =
  | Command<"request">
  | Command<"hostClose">
  | Command<"hostPrepareClose">
  | Command<"hostStagePublication">
  | Command<"hostBindPublications">
  | Command<"hostDiscardPublications">
  | Command<"hostConfirmPublication">
  | Command<"hostDeferPublication">
  | Command<"hostSetCheckTopics">
  | Command<"hostRetireMember">;
type ExecuteOptions = { signal?: AbortSignal };
type StoreScope = {
  execute(
    command: Command<"memberTopic">,
    options?: ExecuteOptions,
  ): Promise<LedgerOperations["memberTopic"]["output"]>;
  execute(
    command: Command<"memberPublications">,
    options?: ExecuteOptions,
  ): Promise<LedgerOperations["memberPublications"]["output"]>;
  execute(
    command: Command<"memberUsage">,
    options?: ExecuteOptions,
  ): Promise<LedgerOperations["memberUsage"]["output"]>;
  execute(
    command: Command<"publication">,
    options?: ExecuteOptions,
  ): Promise<LedgerOperations["publication"]["output"]>;
  execute(
    command: Command<"matchMessage">,
    options?: ExecuteOptions,
  ): Promise<LedgerOperations["matchMessage"]["output"]>;
  execute(command: WriteCommand, options?: ExecuteOptions): Promise<unknown>;
};
export type MemberNativeSettlement = {
  admission: SqliteWorkerOperationAdmission;
  retained: RetainedWorkerTransactionAdmission;
  operation: SqliteWorkerOperationSettlement;
  native: SqliteWorkerNativeSettlement | undefined;
  writeRequested: boolean;
  committed?: MemberCommittedBytes;
};
export type MemberMutationAdmission = {
  admit(projection: MemberMutationProjection): void;
  committed(facts: MemberCommittedBytes): void;
  settled(commands: readonly MemberNativeSettlement[]): void;
};
export type MemberRetirementAdmission = (topics: readonly TopicRecord[]) => Promise<void>;
export type ResearchLedgerStorage = {
  mode: "member";
  memberId: string;
  laneId: string;
  workerContext: SqliteWorkerStoreContextV1;
};

export type ResearchMemberBinding = {
  enabledCheckerIds?: () => Promise<readonly string[]>;
  readCheckerName?: (id: string) => Promise<string | undefined>;
  overflowCheckerId?: string;
  observedRevisions?: ReadonlyMap<string, number>;
  ledger: ResearchLedger;
  checkRunId?: string;
  onTopicUpdated?: (checkedOrClosed: boolean) => void;
  producer?: true;
  conversation?: NonNullable<LedgerOperations["request"]["input"]["caller"]>;
  observationSource?: LedgerOperations["request"]["input"]["observationSource"];
  resultScope?: {
    source: HostResultPost["source"];
    authorizeMainPost?: (text: string) => (operationId: string) => void;
    mainSession(assertCurrent: () => void): Promise<
      NonNullable<LedgerOperations["request"]["input"]["mainSession"]> & {
        lifecycleRevision: string | null;
      }
    >;
    resolveSession(
      destination: NonNullable<LedgerOperations["request"]["input"]["mainSession"]>,
      assertCurrent: () => void,
    ): Promise<{ lifecycleRevision: string | null }>;
  };
  delivery?: Pick<
    NonNullable<ReturnType<typeof createDelivery>>,
    "authorize" | "isMain" | "mainSession" | "post" | "notify" | "route"
  > & {
    recoverReceipt: (
      ...args: Parameters<NonNullable<ReturnType<typeof createDelivery>>["recoverReceipt"]>
    ) => Promise<CompletionReceipt>;
  };
  assertCurrent: () => void;
  retainCompletion?: (
    topic: TopicRecord,
    reason: string,
    assertCurrent: () => void,
  ) => Promise<void>;
  withMutationAdmission: <T>(
    operation: (
      assertAdmission: () => void,
      admitLedgerMutation?: MemberMutationAdmission,
      admitLedgerRetirement?: MemberRetirementAdmission,
    ) => Promise<T>,
  ) => Promise<T>;
};

export function isResearchMemberBinding(value: unknown): value is ResearchMemberBinding {
  if (
    !value ||
    typeof value !== "object" ||
    !("ledger" in value) ||
    !value.ledger ||
    typeof value.ledger !== "object" ||
    !("run" in value.ledger) ||
    typeof value.ledger.run !== "function" ||
    ("checkRunId" in value &&
      value.checkRunId !== undefined &&
      typeof value.checkRunId !== "string") ||
    ("onTopicUpdated" in value &&
      value.onTopicUpdated !== undefined &&
      typeof value.onTopicUpdated !== "function") ||
    ("readCheckerName" in value &&
      value.readCheckerName !== undefined &&
      typeof value.readCheckerName !== "function") ||
    !("close" in value.ledger) ||
    typeof value.ledger.close !== "function" ||
    !("storageMode" in value.ledger) ||
    value.ledger.storageMode !== "member" ||
    !("assertCurrent" in value) ||
    typeof value.assertCurrent !== "function" ||
    !("withMutationAdmission" in value) ||
    typeof value.withMutationAdmission !== "function"
  ) {
    return false;
  }
  if ("producer" in value && value.producer !== undefined && value.producer !== true) {
    return false;
  }
  if (
    "retainCompletion" in value &&
    value.retainCompletion !== undefined &&
    typeof value.retainCompletion !== "function"
  ) {
    return false;
  }
  if (
    "producer" in value &&
    value.producer === true &&
    (("resultScope" in value && value.resultScope !== undefined) ||
      ("conversation" in value && value.conversation !== undefined) ||
      ("delivery" in value && value.delivery !== undefined))
  ) {
    return false;
  }
  if ("conversation" in value && value.conversation !== undefined) {
    const conversation = value.conversation;
    if (
      !conversation ||
      typeof conversation !== "object" ||
      !("sessionKey" in conversation) ||
      typeof conversation.sessionKey !== "string" ||
      !conversation.sessionKey.trim() ||
      !("sessionId" in conversation) ||
      typeof conversation.sessionId !== "string" ||
      !conversation.sessionId.trim()
    ) {
      return false;
    }
  }
  if ("resultScope" in value && value.resultScope !== undefined) {
    const scope = value.resultScope;
    if (
      !scope ||
      typeof scope !== "object" ||
      !("source" in scope) ||
      !isHostResultSource(scope.source) ||
      !("mainSession" in scope) ||
      typeof scope.mainSession !== "function" ||
      !("resolveSession" in scope) ||
      typeof scope.resolveSession !== "function"
    ) {
      return false;
    }
  }
  if (!("delivery" in value) || value.delivery === undefined) {
    return true;
  }
  const delivery = value.delivery;
  if (!delivery || typeof delivery !== "object") {
    return false;
  }
  return (
    "authorize" in delivery &&
    typeof delivery.authorize === "function" &&
    "isMain" in delivery &&
    typeof delivery.isMain === "function" &&
    "mainSession" in delivery &&
    typeof delivery.mainSession === "function" &&
    "recoverReceipt" in delivery &&
    typeof delivery.recoverReceipt === "function" &&
    "post" in delivery &&
    typeof delivery.post === "function" &&
    "notify" in delivery &&
    typeof delivery.notify === "function" &&
    "route" in delivery &&
    typeof delivery.route === "object" &&
    delivery.route !== null
  );
}

export class ResearchLedger {
  private opening: Promise<SqliteWorkerStore<LedgerOperations>> | undefined;
  private readonly pending = new Set<Promise<unknown>>();
  private retired = false;
  private closing: Promise<void> | undefined;

  constructor(
    private readonly databasePath: string,
    private readonly runtimeSource: string,
    private readonly storage?: ResearchLedgerStorage,
  ) {
    if (storage) {
      if (
        storage.mode !== "member" ||
        "encryptionKey" in storage ||
        typeof storage.memberId !== "string" ||
        typeof storage.laneId !== "string" ||
        !storage.memberId.trim() ||
        !storage.laneId.trim() ||
        !storage.workerContext ||
        storage.workerContext.version !== 1 ||
        typeof storage.workerContext.assertCurrent !== "function" ||
        !storage.workerContext.stateContext ||
        Buffer.byteLength(
          JSON.stringify(["research-member-storage-v1", storage.memberId, storage.laneId]),
        ) > 1024
      ) {
        throw new Error(
          "MEMBER ledger requires captured host context and bounded member/lane identities; raw keys are not accepted.",
        );
      }
      this.storage = {
        mode: "member",
        memberId: storage.memberId,
        laneId: storage.laneId,
        workerContext: storage.workerContext,
      };
    }
  }

  get storageMode() {
    return this.storage?.mode ?? "personal";
  }

  private assertActive = () => {
    if (this.retired) {
      throw new Error("Research Topics ledger stopped. Retry after the ledger starts.");
    }
    this.storage?.workerContext.assertCurrent();
  };

  private target() {
    return {
      databasePath: this.databasePath,
      moduleUrl: new URL(
        `./store.worker${path.extname(this.runtimeSource)}`,
        pathToFileURL(this.runtimeSource),
      ),
      input: this.storage
        ? { mode: "member", memberId: this.storage.memberId, laneId: this.storage.laneId }
        : {},
    };
  }

  private track<T>(pending: Promise<T>): Promise<T> {
    this.pending.add(pending);
    void pending.then(
      () => this.pending.delete(pending),
      () => this.pending.delete(pending),
    );
    return pending;
  }

  private open() {
    this.assertActive();
    this.opening ??= openSqliteWorkerStore<LedgerOperations>(
      this.target(),
      this.storage
        ? {
            ...this.storage.workerContext,
            assertCurrent: this.assertActive,
          }
        : undefined,
    ).catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  run<T>(
    operation: (scope: StoreScope) => Promise<T>,
    assertCurrent: () => void,
    mutation: boolean,
    admitLedgerMutation?: MemberMutationAdmission,
    admitLedgerRetirement?: MemberRetirementAdmission,
  ): Promise<T> {
    const assertActive = () => {
      this.assertActive();
      assertCurrent();
    };
    assertActive();
    if (this.storage && !mutation) {
      return this.readExisting(
        assertCurrent,
        (scope) => operation(scope),
        () => {
          function execute(
            command: Command<"memberTopic">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["memberTopic"]["output"]>;
          function execute(
            command: Command<"memberPublications">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["memberPublications"]["output"]>;
          function execute(
            command: Command<"memberUsage">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["memberUsage"]["output"]>;
          function execute(
            command: Command<"publication">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["publication"]["output"]>;
          function execute(
            command: Command<"matchMessage">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["matchMessage"]["output"]>;
          function execute(command: WriteCommand, options?: ExecuteOptions): Promise<unknown>;
          async function execute(
            command:
              | Command<"memberUsage">
              | Command<"publication">
              | Command<"matchMessage">
              | Command<"memberPublications">
              | Command<"memberTopic">
              | WriteCommand,
            options?: ExecuteOptions,
          ): Promise<unknown> {
            assertActive();
            options?.signal?.throwIfAborted();
            if (command.type === "memberUsage") {
              return { storedBytes: 0 };
            }
            if (command.type === "memberPublications") {
              validatePublicationPage(command.input);
              return { operations: [], hasMore: false };
            }
            if (command.type === "memberTopic") {
              return { topic: null, closure: null };
            }
            if (command.type === "matchMessage") {
              return undefined;
            }
            if (command.type === "publication") {
              return researchReadResult({ action: "lookup", id: command.input.id }, []);
            }
            if (command.type === "request") {
              return researchReadResult(parseLedgerRequest(command.input).request, []);
            }
            throw new Error("Read-only MEMBER scope cannot mutate Research state.");
          }
          return operation({ execute });
        },
      );
    }
    if (
      this.storage &&
      mutation &&
      (!admitLedgerMutation ||
        typeof admitLedgerMutation.admit !== "function" ||
        typeof admitLedgerMutation.committed !== "function" ||
        typeof admitLedgerMutation.settled !== "function")
    ) {
      throw new Error("MEMBER ledger mutation requires projected-byte host admission.");
    }
    const pending = (async () => {
      const nativeOwners: {
        retained: RetainedWorkerTransactionAdmission;
        admission: SqliteWorkerOperationAdmission;
        writeRequested(): boolean;
      }[] = [];
      const committedBytes = (facts: unknown): MemberCommittedBytes => {
        if (
          !this.storage ||
          !facts ||
          typeof facts !== "object" ||
          !("kind" in facts) ||
          facts.kind !== "research-member-storage-v1" ||
          !("memberId" in facts) ||
          facts.memberId !== this.storage.memberId ||
          !("laneId" in facts) ||
          facts.laneId !== this.storage.laneId ||
          !("beforeBytes" in facts) ||
          typeof facts.beforeBytes !== "number" ||
          !Number.isSafeInteger(facts.beforeBytes) ||
          facts.beforeBytes < 0 ||
          !("afterBytes" in facts) ||
          typeof facts.afterBytes !== "number" ||
          !Number.isSafeInteger(facts.afterBytes) ||
          facts.afterBytes < 0
        ) {
          throw new Error("MEMBER native committed-byte facts are invalid.");
        }
        return {
          kind: "research-member-storage-v1",
          memberId: this.storage.memberId,
          laneId: this.storage.laneId,
          beforeBytes: facts.beforeBytes,
          afterBytes: facts.afterBytes,
        };
      };
      const createAdmission: SqliteWorkerAdmissionFactory = (retained) => {
        let writeRequested = false;
        const owned = createSqliteWorkerWriteAdmission(() => {
          writeRequested = true;
          assertActive();
        }, [this.databasePath])(retained);
        nativeOwners.push({
          retained,
          admission: owned.admission,
          writeRequested: () => writeRequested,
        });
        if (mutation && admitLedgerMutation) {
          observeSqliteWorkerCommittedFacts(owned.admission, ({ facts }) => {
            const reported: unknown = admitLedgerMutation.committed(committedBytes(facts));
            if (reported !== undefined) {
              throw new Error("MEMBER commit publication must be synchronous and return void.");
            }
          });
        }
        return owned;
      };
      let outcome: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        const store = await this.open();
        assertActive();
        const operationWithAdmission = async (
          scope: Pick<SqliteWorkerStore<LedgerOperations>, "execute">,
        ) => {
          if (!this.storage) {
            return operation(scope);
          }
          function execute(
            command: Command<"memberPublications">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["memberPublications"]["output"]>;
          function execute(
            command: Command<"memberUsage">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["memberUsage"]["output"]>;
          function execute(
            command: Command<"memberTopics">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["memberTopics"]["output"]>;
          function execute(
            command: Command<"memberTopic">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["memberTopic"]["output"]>;
          function execute(
            command: Command<"publication">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["publication"]["output"]>;
          function execute(
            command: Command<"matchMessage">,
            options?: ExecuteOptions,
          ): Promise<LedgerOperations["matchMessage"]["output"]>;
          function execute(command: WriteCommand, options?: ExecuteOptions): Promise<unknown>;
          async function execute(
            command:
              | Command<"memberUsage">
              | Command<"memberTopics">
              | Command<"memberTopic">
              | Command<"publication">
              | Command<"matchMessage">
              | Command<"memberPublications">
              | WriteCommand,
            options?: ExecuteOptions,
          ): Promise<unknown> {
            assertActive();
            if (
              command.type === "memberUsage" ||
              command.type === "memberPublications" ||
              command.type === "memberTopics" ||
              command.type === "memberTopic" ||
              command.type === "publication" ||
              command.type === "matchMessage" ||
              (command.type === "request" && researchReadActions.has(command.input.request.action))
            ) {
              return scope.execute(command, options);
            }
            if (!mutation || !admitLedgerMutation) {
              throw new Error("MEMBER ledger mutation requires projected-byte host admission.");
            }
            const prepared = await scope.execute(
              { type: "memberPrepare", input: command },
              options,
            );
            assertActive();
            if ("replay" in prepared) {
              return prepared.replay;
            }
            if (prepared.retirements.length || command.type === "hostRetireMember") {
              if (!admitLedgerRetirement) {
                throw new Error("MEMBER deletion requires host result-retirement admission.");
              }
              await admitLedgerRetirement(prepared.retirements);
              assertActive();
            }
            const admitted: unknown = admitLedgerMutation.admit(prepared.projection);
            if (admitted !== undefined) {
              throw new Error(
                "MEMBER ledger projected-byte admission must be synchronous and return void.",
              );
            }
            assertActive();
            return scope.execute(
              { type: "memberCommit", input: { token: prepared.token } },
              options,
            );
          }
          return operation({ execute });
        };
        const run = () =>
          this.storage
            ? runSqliteWorkerStoreOperation(
                store,
                operationWithAdmission,
                this.storage.workerContext.stateContext,
                assertActive,
                createAdmission,
              )
            : runSqliteWorkerStoreWrite(store, operationWithAdmission, assertActive, [
                this.databasePath,
              ]);
        outcome = {
          ok: true,
          value: await (mutation
            ? withFileLock(
                this.databasePath,
                {
                  retries: { retries: 120, factor: 1.5, minTimeout: 50, maxTimeout: 1_000 },
                  stale: 60_000,
                  staleRecovery: "remove-if-definitely-stale",
                },
                run,
              )
            : run()),
        };
      } catch (error) {
        outcome = { ok: false, error };
      }
      if (this.storage && mutation && admitLedgerMutation) {
        try {
          const commands = await Promise.all(
            nativeOwners.map(async ({ retained, admission, writeRequested }) => {
              const command: MemberNativeSettlement = {
                admission,
                retained,
                operation: await retained.settled,
                native: admission.settlement,
                writeRequested: writeRequested(),
              };
              const committed = admission.committed;
              if (committed) {
                command.committed = committedBytes(committed.facts);
              }
              return command;
            }),
          );
          const reported: unknown = admitLedgerMutation.settled(commands);
          if (reported !== undefined) {
            throw new Error(
              "MEMBER native settlement publication must be synchronous and return void.",
            );
          }
        } catch (error) {
          if (!outcome.ok) {
            throw new AggregateError(
              [outcome.error, error],
              "MEMBER operation and native settlement publication failed.",
              { cause: error },
            );
          }
          throw error;
        }
      }
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.value;
    })();
    return this.track(pending);
  }

  async closeTopic(
    input: LedgerOperations["hostClose"]["input"],
    assertCurrent: () => void,
    admitLedgerMutation: MemberMutationAdmission,
    admitLedgerRetirement: MemberRetirementAdmission,
  ) {
    if (!this.storage) {
      throw new Error("Confirmed Close is available only to the MEMBER ledger host.");
    }
    await this.run(
      (scope) => scope.execute({ type: "hostPrepareClose", input }),
      assertCurrent,
      true,
      admitLedgerMutation,
    );
    return this.run(
      (scope) => scope.execute({ type: "hostClose", input }),
      assertCurrent,
      true,
      admitLedgerMutation,
      admitLedgerRetirement,
    );
  }

  private readExisting<T>(
    assertCurrent: () => void,
    operation: (scope: Pick<SqliteWorkerStore<LedgerOperations>, "execute">) => Promise<T>,
    missing: () => T | Promise<T>,
  ): Promise<T> {
    if (!this.storage) {
      throw new Error("MEMBER reads require encrypted storage.");
    }
    const storage = this.storage;
    const assertActive = () => {
      this.assertActive();
      assertCurrent();
    };
    assertActive();
    return this.track(
      (async () => {
        const store = await openSqliteWorkerStore<LedgerOperations>(
          { ...this.target(), existingOnly: true },
          { ...storage.workerContext, assertCurrent: assertActive },
        );
        if (!store) {
          assertActive();
          const value = await missing();
          assertActive();
          return value;
        }
        try {
          const value = await runSqliteWorkerStoreOperation(
            store,
            operation,
            storage.workerContext.stateContext,
            assertActive,
          );
          assertActive();
          return value;
        } finally {
          await store.close();
        }
      })(),
    );
  }

  listTopics(input: LedgerOperations["memberTopics"]["input"], assertCurrent: () => void) {
    return this.readExisting(
      assertCurrent,
      (scope) => scope.execute({ type: "memberTopics", input }),
      () => ({ topics: [], nextCursor: null }),
    );
  }

  lookupDraftTopicIds(queries: string[], assertCurrent: () => void, signal: AbortSignal) {
    return this.readExisting(
      assertCurrent,
      async (scope) => {
        const result = await scope.execute(
          {
            type: "request",
            input: {
              request: { action: "lookup", status: "active", queries, limit: 6 },
              now: Date.now(),
            },
          },
          { signal },
        );
        if (
          !result ||
          typeof result !== "object" ||
          !("topics" in result) ||
          !Array.isArray(result.topics)
        ) {
          throw new Error("Research draft lookup returned an invalid result.");
        }
        return result.topics.map((row: unknown) => {
          if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string") {
            throw new Error("Research draft lookup returned an invalid topic.");
          }
          return row.id;
        });
      },
      () => [],
    );
  }

  checkTopics(input: LedgerOperations["memberCheckTopics"]["input"], assertCurrent: () => void) {
    return this.readExisting(
      assertCurrent,
      (scope) => scope.execute({ type: "memberCheckTopics", input }),
      () => [],
    );
  }

  setCheckTopics(
    input: LedgerOperations["hostSetCheckTopics"]["input"],
    assertCurrent: () => void,
    admission: MemberMutationAdmission,
  ) {
    return this.run(
      (scope) =>
        // SAFETY: The admitted worker dispatches hostSetCheckTopics to the typed link update.
        scope.execute({ type: "hostSetCheckTopics", input }) as Promise<
          LedgerOperations["hostSetCheckTopics"]["output"]
        >,
      assertCurrent,
      true,
      admission,
    );
  }

  readTopic(id: string, assertCurrent: () => void) {
    return this.readExisting(
      assertCurrent,
      (scope) => scope.execute({ type: "memberTopic", input: { id } }),
      () => ({ topic: null, closure: null }),
    );
  }

  /** Reads the full native topic, or null when it is absent. */
  readTopicDetail(id: string, assertCurrent: () => void): Promise<TopicDetailRecord | null> {
    return this.readExisting(
      assertCurrent,
      async (scope) => {
        try {
          // Exact lookup returns the full topic with its links.
          return (await scope.execute({
            type: "request",
            input: { request: { action: "lookup", id, full: true }, now: Date.now() },
          })) as TopicDetailRecord;
        } catch (error) {
          const current = await scope.execute({ type: "memberTopic", input: { id } });
          if (!current.topic) {
            return null;
          }
          throw error;
        }
      },
      () => null,
    );
  }
  async storedBytes(assertCurrent: () => void, existingOnly = false) {
    if (existingOnly) {
      return this.readExisting(
        assertCurrent,
        async (scope) =>
          (await scope.execute({ type: "memberUsage", input: undefined })).storedBytes,
        () => 0,
      );
    }
    if (!this.storage) {
      throw new Error("MEMBER usage requires encrypted storage.");
    }
    const usage = await this.run(
      (scope) => scope.execute({ type: "memberUsage", input: undefined }),
      assertCurrent,
      false,
    );
    return usage.storedBytes;
  }

  close() {
    this.retired = true;
    this.closing ??= (async () => {
      await Promise.allSettled(this.pending);
      if (this.opening) {
        await (await this.opening).close();
      }
    })();
    return this.closing;
  }
}
