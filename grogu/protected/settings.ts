import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { SecretRef } from "../../src/config/types.secrets.js";
import { registerSecretValueForRedaction } from "../../src/logging/secret-redaction-registry.js";
import { sparkyMaxOutputTokens } from "../member-runtime/copilot-native-sparky.mjs";
import type { StorageLimits } from "./capacity.js";
import { isPublicCopilotAccountEndpoint } from "./copilot-account-endpoints.js";
import { parseDeploySettings } from "./deployment-settings.js";
import { protectedLoopbackOwnerDigestPattern } from "./loopback-owner.js";
import { MAIN_CONNECTOR_PLUGIN_ID } from "./main-connector-tools/contract.js";
import { nativeSessionCredential } from "./member-worker-contract.js";
import { protectedOwnerTestDigestPattern } from "./owner-test-grant.js";
import { reportReaderDigestPattern } from "./report-reader.js";
import type { ProtectedModel } from "./turns.js";

// Sparky's server rejects prompts above this many tokens ("maximum context length is 262144").
// The picker and the runtime catalog share it so compaction starts where members expect.
const sparkyContextWindow = 262_144;

export const sparky: ProtectedModel = {
  provider: "sparky",
  id: "qwen3.8-flash-next",
  label: "Sparky",
  contextWindow: sparkyContextWindow,
  attachments: { inputs: ["text", "image"], maxImages: 2 },
};
export const sparkyRef = {
  source: "env",
  provider: "default",
  id: "SPARKY_API_KEY",
} satisfies SecretRef;
export const subjectPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
export const testClientIdPattern = /^[a-f0-9]{32}\.access$/u;
export const protectedMaxFileBytes = null;
// Sparky streams long reasoning and large widget calls slowly when it shares its GPU; a two-minute
// budget ended ordinary travel replies. Stop and identity revalidation still end a turn early.
export const protectedConnectorGrantTimeoutMs = 15 * 60_000;
const defaultDelegationSentinel = "Bokanovskii/Alcove";
const repositorySlug = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/u;

export async function readOwnerCopilotDelegationCredential(file: string) {
  const { resolveSecretRefString } = await import("../../src/secrets/resolve.js");
  const token = await resolveSecretRefString(
    { source: "file", provider: "owner-copilot-delegation", id: "value" },
    {
      config: {
        secrets: {
          providers: {
            "owner-copilot-delegation": {
              source: "file",
              path: file,
              mode: "singleValue",
              maxBytes: 514,
            },
          },
        },
      },
    },
  );
  const credential = nativeSessionCredential(token);
  if (credential?.kind !== "delegated-copilot" || credential.token.length > 512) {
    throw new Error("The protected owner Copilot delegation credential must be a scoped PAT.");
  }
  registerSecretValueForRedaction(credential.token);
  return credential;
}

export async function verifyOwnerCopilotDelegationRepositoryDenial(
  token: string,
  repository: string,
  request: typeof fetch = fetch,
): Promise<void> {
  if (!repositorySlug.test(repository)) {
    throw new Error("The owner Copilot delegation sentinel must name a GitHub repository.");
  }
  const response = await request(`https://api.github.com/repos/${repository}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new Error("GitHub did not respond to the owner Copilot delegation scope check.");
  });
  await response.body?.cancel();
  if (response.status !== 403 && response.status !== 404) {
    throw new Error(
      `The owner Copilot delegation credential did not pass the private repository denial check (HTTP ${response.status}).`,
    );
  }
}

export function parseRuntimeSettings(value: unknown) {
  const deploy = parseDeploySettings(value);
  if (!isRecord(value)) {
    throw new Error("Invalid protected runtime settings");
  }
  const {
    stateDir,
    allowedSubjects,
    sparkySecret,
    ownerCopilotDelegationCredentialFile,
    ownerCopilotDelegationPrivateRepository = defaultDelegationSentinel,
    ownerSubject,
    browser,
    memberScripts,
    nativeDispatcher,
    ownerCopilotChat,
    ownerCopilotAllChats,
    ownerCopilotScheduled,
    copilotTestWebSearch,
    localPersonalConnections,
    privateConnectorCopilotOrigin,
    ownerGmail,
    reportReaderDigest,
    ownerTestDigest,
    loopbackOwnerDigest,
    memberWorkerEndpoint,
    candidatePort,
  } = value;
  const testClientId =
    value.testClientId === undefined ||
    (typeof value.testClientId === "string" && testClientIdPattern.test(value.testClientId))
      ? value.testClientId
      : null;
  const limits = value.storageLimits;
  const positive = (number: unknown): number is number =>
    typeof number === "number" && Number.isSafeInteger(number) && number > 0;
  if (
    typeof ownerCopilotDelegationCredentialFile !== "string" ||
    !path.isAbsolute(ownerCopilotDelegationCredentialFile)
  ) {
    throw new Error(
      "Protected runtime settings require the owner Copilot delegation credential file.",
    );
  }
  if (
    typeof ownerCopilotDelegationPrivateRepository !== "string" ||
    !repositorySlug.test(ownerCopilotDelegationPrivateRepository)
  ) {
    throw new Error("The owner Copilot delegation sentinel must name a GitHub repository.");
  }
  if (nativeDispatcher !== undefined && nativeDispatcher !== true) {
    throw new Error(
      "Remove nativeDispatcher from the protected runtime settings. Native dispatch is no longer optional.",
    );
  }
  if (
    typeof stateDir !== "string" ||
    !path.isAbsolute(stateDir) ||
    (ownerSubject !== undefined &&
      (typeof ownerSubject !== "string" || !subjectPattern.test(ownerSubject))) ||
    !Array.isArray(allowedSubjects) ||
    !allowedSubjects.every(
      (subject): subject is string => typeof subject === "string" && subjectPattern.test(subject),
    ) ||
    testClientId === null ||
    (browser !== undefined && browser !== "fresh") ||
    (memberScripts !== undefined && typeof memberScripts !== "boolean") ||
    (copilotTestWebSearch !== undefined && typeof copilotTestWebSearch !== "boolean") ||
    (ownerCopilotAllChats !== undefined && typeof ownerCopilotAllChats !== "boolean") ||
    (ownerCopilotAllChats === true && ownerSubject === undefined) ||
    (ownerCopilotScheduled !== undefined && typeof ownerCopilotScheduled !== "boolean") ||
    (ownerCopilotScheduled === true && ownerSubject === undefined) ||
    (ownerCopilotChat !== undefined &&
      (typeof ownerCopilotChat !== "string" ||
        !subjectPattern.test(ownerCopilotChat) ||
        ownerSubject === undefined)) ||
    (localPersonalConnections !== undefined && typeof localPersonalConnections !== "boolean") ||
    (privateConnectorCopilotOrigin !== undefined &&
      (typeof privateConnectorCopilotOrigin !== "string" ||
        !isPublicCopilotAccountEndpoint(privateConnectorCopilotOrigin) ||
        ownerSubject === undefined)) ||
    (ownerGmail !== undefined && typeof ownerGmail !== "boolean") ||
    (ownerGmail === true && ownerSubject === undefined) ||
    (reportReaderDigest !== undefined &&
      (typeof reportReaderDigest !== "string" ||
        !reportReaderDigestPattern.test(reportReaderDigest))) ||
    (ownerTestDigest !== undefined &&
      (typeof ownerTestDigest !== "string" ||
        !protectedOwnerTestDigestPattern.test(ownerTestDigest))) ||
    (loopbackOwnerDigest !== undefined &&
      (typeof loopbackOwnerDigest !== "string" ||
        !protectedLoopbackOwnerDigestPattern.test(loopbackOwnerDigest) ||
        ownerSubject === undefined)) ||
    (candidatePort !== undefined &&
      (!Number.isInteger(candidatePort) ||
        typeof candidatePort !== "number" ||
        candidatePort < 1024 ||
        candidatePort > 65535 ||
        Math.abs(candidatePort - deploy.port) <= 2 ||
        loopbackOwnerDigest === undefined)) ||
    (memberWorkerEndpoint !== undefined &&
      (typeof memberWorkerEndpoint !== "string" ||
        !path.isAbsolute(memberWorkerEndpoint) ||
        path.normalize(memberWorkerEndpoint) !== memberWorkerEndpoint ||
        path.basename(memberWorkerEndpoint) !== "control.sock")) ||
    !isRecord(sparkySecret) ||
    sparkySecret.source !== sparkyRef.source ||
    sparkySecret.provider !== sparkyRef.provider ||
    sparkySecret.id !== sparkyRef.id ||
    !isRecord(limits) ||
    !positive(limits.userBytes) ||
    !positive(limits.globalBytes) ||
    limits.userBytes > limits.globalBytes ||
    !positive(limits.freeFloorBytes)
  ) {
    throw new Error("Invalid protected runtime settings");
  }
  return {
    ...deploy,
    stateDir,
    allowedSubjects,
    ...(ownerSubject === undefined ? {} : { ownerSubject }),
    ...(testClientId === undefined ? {} : { testClientId }),
    ...(browser === "fresh" ? { browser } : {}),
    ...(memberScripts === undefined ? {} : { memberScripts }),
    ...(ownerCopilotChat === undefined ? {} : { ownerCopilotChat }),
    ...(ownerCopilotAllChats === true ? { ownerCopilotAllChats } : {}),
    ...(ownerCopilotScheduled === true ? { ownerCopilotScheduled } : {}),
    ...(copilotTestWebSearch === true ? { copilotTestWebSearch } : {}),
    ...(localPersonalConnections === undefined ? {} : { localPersonalConnections }),
    ...(privateConnectorCopilotOrigin === undefined ? {} : { privateConnectorCopilotOrigin }),
    ...(ownerGmail === true ? { ownerGmail } : {}),
    ...(reportReaderDigest === undefined ? {} : { reportReaderDigest }),
    ...(ownerTestDigest === undefined ? {} : { ownerTestDigest }),
    ...(loopbackOwnerDigest === undefined ? {} : { loopbackOwnerDigest }),
    ...(memberWorkerEndpoint === undefined ? {} : { memberWorkerEndpoint }),
    ...(candidatePort === undefined ? {} : { candidatePort: candidatePort as number }),
    sparkySecret: sparkyRef,
    ownerCopilotDelegationCredentialFile,
    ownerCopilotDelegationPrivateRepository,
    storageLimits: {
      userBytes: limits.userBytes,
      globalBytes: limits.globalBytes,
      freeFloorBytes: limits.freeFloorBytes,
    } satisfies StorageLimits,
  };
}

export function protectedOpenClawConfig(
  stateDir: string,
  serviceRoot: string,
  enableMainConnectors = false,
): OpenClawConfig {
  const automationsChatPluginPath = fileURLToPath(new URL("./automations-chat", import.meta.url));
  const browserPluginPath = fileURLToPath(new URL("./alcove-browser", import.meta.url));
  const filesPluginPath = fileURLToPath(new URL("./files", import.meta.url));
  const researchPluginPath = fileURLToPath(new URL("../plugins/research-topics", import.meta.url));
  return {
    // Native sessions search with the SDK's GitHub MCP web_search, not a host provider.
    tools: { web: { search: { enabled: false } } },
    agents: {
      ownership: "explicit",
      // Members cannot finish workspace onboarding; a seeded BOOTSTRAP.md would add a
      // pending-bootstrap section to every later member prompt after the first child run.
      defaults: { skipBootstrap: true },
      entries: {
        protected: {
          workspace: path.join(stateDir, "workspace"),
          agentDir: path.join(stateDir, "agents", "protected", "agent"),
          memory: { search: { enabled: false } },
        },
      },
    },
    plugins: {
      allow: [
        "alcove-attachments",
        "alcove-automations-chat",
        "alcove-browser",
        "alcove-files",
        "alcove-scripts",
        "github-copilot",
        "memory-core",
        "research-topics",
        ...(enableMainConnectors ? [MAIN_CONNECTOR_PLUGIN_ID] : []),
      ],
      load: {
        paths: [
          fileURLToPath(new URL("./attachment-tools", import.meta.url)),
          automationsChatPluginPath,
          browserPluginPath,
          filesPluginPath,
          fileURLToPath(new URL("./script-tools", import.meta.url)),
          researchPluginPath,
          path.join(serviceRoot, "extensions", "memory-core"),
          ...(enableMainConnectors
            ? [fileURLToPath(new URL("./main-connector-tools", import.meta.url))]
            : []),
        ],
      },
      entries: {
        "alcove-attachments": { enabled: true },
        "alcove-automations-chat": { enabled: true },
        "alcove-browser": { enabled: true },
        "alcove-files": { enabled: true },
        "alcove-scripts": { enabled: true },
        "github-copilot": { enabled: true },
        "memory-core": { enabled: true, config: { dreaming: { enabled: false } } },
        "research-topics": { enabled: true, config: { ledgerMode: "member" } },
        ...(enableMainConnectors && { [MAIN_CONNECTOR_PLUGIN_ID]: { enabled: true } }),
      },
      slots: { memory: "memory-core" },
    },
    models: {
      mode: "replace",
      providers: {
        sparky: {
          baseUrl: "https://agents.ratnakaram.com/v1",
          api: "openai-completions",
          // An uncached prompt near the full window needs minutes of prefill before its first
          // streamed event; the 120-second cloud default would fail it before compaction can run.
          timeoutSeconds: 300,
          models: [
            {
              id: sparky.id,
              name: sparky.label,
              reasoning: true,
              input: ["text", "image"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: sparkyContextWindow,
              maxTokens: sparkyMaxOutputTokens,
              // Sparky sends reasoning on a separate field, so the answer after it can stream live;
              // without this opt-in the transport withholds the whole answer until the model ends.
              params: { structuredReasoningStreaming: true },
            },
          ],
        },
      },
    },
  };
}
