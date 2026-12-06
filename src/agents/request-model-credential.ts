import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { holdSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { createRequestSecretSentinel } from "../secrets/sentinel.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ResolvedProviderAuth } from "./model-auth-runtime-shared.js";

const brand = Symbol("requestModelCredential");
// Declarations must reference this interface by name; an aliased object type can expand to the private brand.
export interface RequestModelCredential {
  readonly [brand]: true;
}
type Credential = {
  provider: string;
  model: string;
  accountModel?: { baseUrl: string; definition: ModelDefinitionConfig };
  accessToken: string;
  expiresAt?: number;
  assertCurrent: () => void;
  revalidateProviderRetry?: () => Promise<void>;
  destination?: {
    api: ModelDefinitionConfig["api"];
    baseUrl: string;
    requestUrl: string;
    authorization: string;
    revalidate: () => Promise<void>;
    turnOnlyToolResults?: readonly string[];
  };
};
const credentials = new WeakMap<RequestModelCredential, Credential & { sentinel: string }>();
type RequestDestination = NonNullable<Credential["destination"]> & {
  provider: string;
  model: string;
  assertCurrent: () => void;
};
const requestDestination = resolveGlobalSingleton(
  Symbol.for("openclaw.requestModelDestination"),
  () => new AsyncLocalStorage<RequestDestination>(),
);
const requestProviderRetry = resolveGlobalSingleton(
  Symbol.for("openclaw.requestModelProviderRetry"),
  () =>
    new AsyncLocalStorage<{
      provider: string;
      model: string;
      revalidate: () => Promise<void>;
    }>(),
);

export function getRequestModelProviderRetry(provider: string, model: string) {
  const scope = requestProviderRetry.getStore();
  return scope?.provider === provider && scope.model === model ? scope.revalidate : undefined;
}

export function withRequestModelDestination<T>(handle: RequestModelCredential, run: () => T): T {
  const credential = credentials.get(handle);
  if (!credential) {
    throw new Error("Request credential is closed.");
  }
  const { provider, model, destination, revalidateProviderRetry } = credential;
  const withDestination = () =>
    destination
      ? requestDestination.run(
          {
            ...destination,
            provider,
            model,
            assertCurrent: () => {
              readCurrentCredential(handle, provider, model);
            },
          },
          run,
        )
      : run();
  return revalidateProviderRetry
    ? requestProviderRetry.run(
        {
          provider,
          model,
          async revalidate() {
            await revalidateProviderRetry();
            readCurrentCredential(handle, provider, model);
          },
        },
        withDestination,
      )
    : withDestination();
}

export function assertRequestModelDestination(model: {
  provider: string;
  id: string;
  api?: string;
  baseUrl?: string;
}) {
  const destination = requestDestination.getStore();
  if (
    destination &&
    (destination.provider !== model.provider ||
      destination.model !== model.id ||
      destination.api !== model.api ||
      destination.baseUrl !== model.baseUrl)
  ) {
    throw new Error("The private model route is unavailable.");
  }
  destination?.assertCurrent();
  return destination;
}

export function getRequestModelTurnOnlyToolResults(): readonly string[] | undefined {
  return requestDestination.getStore()?.turnOnlyToolResults;
}

/** Host-only capability. Neither the token nor renewal material is serialized in run parameters. */
export function createRequestModelCredential(input: Credential) {
  if (!input.accessToken || !input.provider || !input.model) {
    throw new TypeError("A request credential requires an exact provider and model.");
  }
  if (input.accountModel && input.accountModel.definition.id !== input.model) {
    throw new TypeError("The account model must match the request credential.");
  }
  const releaseRedaction = holdSecretValueForRedaction(input.accessToken);
  let requestSentinel: ReturnType<typeof createRequestSecretSentinel>;
  try {
    requestSentinel = createRequestSecretSentinel(input.accessToken);
  } catch (error) {
    releaseRedaction();
    throw error;
  }
  const handle: RequestModelCredential = Object.freeze({ [brand]: true as const });
  credentials.set(handle, { ...input, sentinel: requestSentinel.sentinel });
  return {
    handle,
    close() {
      credentials.delete(handle);
      requestSentinel.close();
      releaseRedaction();
    },
  };
}

function readCurrentCredential(handle: RequestModelCredential, provider: string, model: string) {
  const credential = credentials.get(handle);
  if (
    !credential ||
    credential.provider !== provider ||
    credential.model !== model ||
    (credential.expiresAt !== undefined && Date.now() >= credential.expiresAt)
  ) {
    throw new Error("Request credential is closed, expired, or belongs to another route.");
  }
  credential.assertCurrent();
  return credential;
}

/** Apply the account's catalog row only to this execution, never to shared runtime admission. */
export function resolveRequestModelConfig(
  params: { config?: OpenClawConfig; requestModelCredential?: RequestModelCredential },
  provider: string,
  model: string,
): OpenClawConfig | undefined {
  const { config, requestModelCredential } = params;
  if (!requestModelCredential) {
    return config;
  }
  const credential = readCurrentCredential(requestModelCredential, provider, model);
  if (!credential.accountModel) {
    return config;
  }
  const { baseUrl, definition } = credential.accountModel;
  return {
    ...config,
    models: {
      ...config?.models,
      providers: {
        ...config?.models?.providers,
        [credential.provider]: { baseUrl, models: [definition] },
      },
    },
  };
}

export function resolveRequestModelCredential(
  handle: RequestModelCredential,
  provider: string,
  model: string,
): ResolvedProviderAuth & { mode: "api-key" | "oauth" | "token" } {
  const credential = readCurrentCredential(handle, provider, model);
  return {
    apiKey: credential.sentinel,
    mode: provider === "openai" ? "oauth" : provider === "github-copilot" ? "token" : "api-key",
    source: "request-only",
  };
}
