import {
  inspectLegacyAutomationHistory,
  listProtectedAutomationRuns,
  listProtectedPublicAutomationRuns,
  readProtectedAutomationResultStorageUsage,
} from "./protected-automation-results-read.js";
import {
  commitProtectedAutomationResult,
  prepareProtectedAutomationResult,
} from "./protected-automation-results.js";
import {
  getProtectedTopicOutcome,
  listProtectedTopicOutcomes,
} from "./protected-topic-outcomes-read.js";
import {
  commitProtectedTopicOutcome,
  prepareProtectedTopicOutcome,
  readProtectedTopicClosure,
} from "./protected-topic-outcomes.js";
import type { WorkerOperationHandlers, WorkerOperations } from "./worker-operation-registry.js";

export const protectedAutomationResultOperations = {
  "protectedAutomationResults.prepare": (
    input: {
      result: Parameters<typeof prepareProtectedAutomationResult>[1];
      privateTarget?: Parameters<typeof prepareProtectedAutomationResult>[2];
    },
    { open },
  ) => prepareProtectedAutomationResult(open(), input.result, input.privateTarget),
  "protectedAutomationResults.commit": (
    input: Parameters<typeof commitProtectedAutomationResult>[1],
    { open },
  ) => commitProtectedAutomationResult(open(), input),
  "protectedAutomationResults.runs": (
    input: Parameters<typeof listProtectedAutomationRuns>[1],
    { open },
  ) => listProtectedAutomationRuns(open(), input),
  "protectedAutomationResults.inspectLegacy": (
    input: Parameters<typeof inspectLegacyAutomationHistory>[1],
    { open },
  ) => inspectLegacyAutomationHistory(open(), input),
  "protectedAutomationResults.publicRuns": (
    input: Parameters<typeof listProtectedPublicAutomationRuns>[1],
    { open },
  ) => listProtectedPublicAutomationRuns(open(), input),
  "protectedAutomationResults.storageUsage": (_input: undefined, { open }) =>
    readProtectedAutomationResultStorageUsage(open()),
  "protectedAutomationResults.prepareTopicOutcome": (
    input: {
      outcome: Parameters<typeof prepareProtectedTopicOutcome>[1];
      entryOverheadBytes: number;
    },
    { open },
  ) => prepareProtectedTopicOutcome(open(), input.outcome, input.entryOverheadBytes),
  "protectedAutomationResults.commitTopicOutcome": (
    input: Parameters<typeof commitProtectedTopicOutcome>[1],
    { open },
  ) => commitProtectedTopicOutcome(open(), input),
  "protectedAutomationResults.topicOutcomes": (
    input: Parameters<typeof listProtectedTopicOutcomes>[1],
    { open },
  ) => listProtectedTopicOutcomes(open(), input),
  "protectedAutomationResults.topicOutcome": (
    input: Parameters<typeof getProtectedTopicOutcome>[1],
    { open },
  ) => getProtectedTopicOutcome(open(), input),
  "protectedAutomationResults.topicClosure": (
    input: Parameters<typeof readProtectedTopicClosure>[1],
    { open },
  ) => readProtectedTopicClosure(open(), input),
} satisfies WorkerOperationHandlers;

export type ProtectedAutomationResultWorkerOperations = WorkerOperations<
  typeof protectedAutomationResultOperations
>;
