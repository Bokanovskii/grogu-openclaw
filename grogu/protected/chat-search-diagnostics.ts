import { AsyncLocalStorage } from "node:async_hooks";
import type { ChatSearchFacts } from "./telemetry-contract.js";

export const chatSearchDiagnostics = new AsyncLocalStorage<(facts: ChatSearchFacts) => void>();
