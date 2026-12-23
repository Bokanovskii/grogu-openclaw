import { createHash } from "node:crypto";
import { resolveAnthropicThinkingEffort } from "@openclaw/ai/internal/anthropic";
import type { ProtectedModel } from "@openclaw/gateway-protocol/protected";
import type { QualifiedCopilotRuntimeAuth } from "../../extensions/github-copilot/api.js";
import { mapThinkingLevel } from "../../src/agents/embedded-agent-runner/utils.js";
import {
  resolveNativeThinkingChoices,
  resolveThinkingDefaultForModel,
  resolveThinkingProfile,
  type ThinkLevel,
  type ThinkingCatalogEntry,
} from "../../src/auto-reply/thinking.js";
import { LruCache } from "../../src/infra/lru-cache.js";
import { fetchWithSsrFGuard, isManagedProxyActive } from "../../src/infra/net/fetch-guard.js";
import { responseWithRelease } from "../../src/infra/net/guarded-body-stream.js";
import { hasEnvHttpProxyAgentConfigured } from "../../src/infra/net/proxy-env.js";
import { isTransientNetworkError } from "../../src/infra/retryable-network-errors.js";
import {
  DEFAULT_GITHUB_COPILOT_DOMAIN,
  normalizeGithubCopilotDomain,
  parseGithubCopilotBoundToken,
} from "../../src/plugin-sdk/github-copilot-domain.js";
import { LiveModelCatalogHttpError } from "../../src/plugin-sdk/provider-catalog-live-runtime.js";
import { resolveDebugProxySettings } from "../../src/proxy-capture/env.js";
import { protectedModelAttachments } from "./attachments.js";
import { isPublicCopilotAccountEndpoint } from "./copilot-account-endpoints.js";
import { ProtectedError } from "./errors.js";

type CopilotApi = Pick<
  typeof import("../../extensions/github-copilot/api.js"),
  | "resolveCopilotRuntimeAuth"
  | "CopilotRuntimeAuthError"
  | "fetchCopilotModelCatalog"
  | "isCopilotCatalogModelVisible"
  | "getCopilotCatalogVendor"
  | "getCopilotCatalogContextSizes"
>;
type CatalogModel = Awaited<ReturnType<CopilotApi["fetchCopilotModelCatalog"]>>[number];
export type ProtectedCopilotModel = {
  model: ProtectedModel;
  definition: CatalogModel;
  baseUrl: string;
  qualifiedRuntimeAuth?: QualifiedCopilotRuntimeAuth;
};

type CopilotLookupFailure = {
  stage: "account" | "catalog";
  errorClass: "http" | "timeout" | "network" | "other";
  status?: number;
};

function describeCopilotLookupFailure({ stage, errorClass, status }: CopilotLookupFailure): {
  message: string;
  refusal?: ProtectedError["providerRefusal"];
} {
  const during =
    stage === "account" ? "while checking the Copilot account" : "while loading the model list";
  switch (errorClass) {
    case "timeout":
      return {
        message: `GitHub Copilot timed out ${during}. Check the network connection, then send again.`,
        refusal: { reason: "timeout", status: null },
      };
    case "network":
      return {
        message: `GitHub Copilot could not be reached ${during}. Check the network connection, then send again.`,
        refusal: { reason: "server_error", status: null },
      };
    case "http":
      if (status === undefined) {
        break;
      }
      return {
        message: `GitHub Copilot returned HTTP ${status} ${during}.`,
        refusal: {
          reason:
            status === 429
              ? "rate_limit"
              : status === 401 || status === 403
                ? "auth"
                : status >= 500
                  ? "server_error"
                  : "http_error",
          status,
        },
      };
  }
  return {
    message: `GitHub Copilot failed ${during}. Send again, or choose another model.`,
    refusal: { reason: "server_error", status: null },
  };
}

export class ProtectedCopilotLookupError extends ProtectedError {
  readonly diagnostic: string;

  constructor(failure: CopilotLookupFailure) {
    const { message, refusal } = describeCopilotLookupFailure(failure);
    super(502, "provider_failed", message, refusal);
    this.diagnostic = `copilot-model-lookup:${JSON.stringify(failure)}`;
  }
}

// Only GitHub's public account-tier endpoints can receive a parallel probe. Tenant-specific
// credentials and alternate endpoints always wait for fresh GitHub account discovery.
const recentAccountMs = 60_000;
const warmRefreshAheadMs = 10_000;
const maxConcurrentCatalogWarms = 4;
const catalogRetryTimeoutMs = 5_000;

function copilotLookupScope(accessToken: string, profileId: string, pinned: boolean) {
  let bound: ReturnType<typeof parseGithubCopilotBoundToken>;
  try {
    bound = parseGithubCopilotBoundToken(accessToken);
  } catch {
    throw new ProtectedError(401, "provider_auth_failed", "Reconnect this provider first.");
  }
  const domain =
    bound?.githubDomain ?? normalizeGithubCopilotDomain(process.env.COPILOT_GITHUB_DOMAIN);
  const key =
    !pinned && domain === DEFAULT_GITHUB_COPILOT_DOMAIN
      ? createHash("sha256")
          .update(JSON.stringify([profileId, accessToken]))
          .digest("hex")
      : undefined;
  return { bound, domain, key };
}

function pinnedCopilotQualificationFetch(
  expectedUrl: string,
  token: string,
  assertCredential: () => void,
  revalidate: () => Promise<void>,
): typeof fetchWithSsrFGuard {
  const assertDirect = () => {
    assertCredential();
    if (
      isManagedProxyActive() ||
      hasEnvHttpProxyAgentConfigured() ||
      resolveDebugProxySettings().enabled
    ) {
      throw new ProtectedError(
        403,
        "model_unavailable",
        "Private model qualification requires direct transport without capture.",
      );
    }
  };
  return async ({ url, init, signal }) => {
    assertDirect();
    if (
      url !== expectedUrl ||
      init?.method !== "GET" ||
      init.body != null ||
      new Headers(init.headers).get("authorization") !== `Bearer ${token}`
    ) {
      throw new ProtectedError(403, "model_unavailable", "The private model route is unavailable.");
    }
    return await fetchWithSsrFGuard({
      url,
      init,
      signal,
      requireHttps: true,
      maxRedirects: 0,
      capture: false,
      revalidateBeforeRequest: revalidate,
      beforeRequest: assertDirect,
    });
  };
}

export function withThinking(model: ProtectedModel, catalogEntry?: ThinkingCatalogEntry) {
  if (!catalogEntry && model.thinking) {
    return model;
  }
  const catalog = catalogEntry ? [catalogEntry] : undefined;
  const params = { provider: model.provider, model: model.id, catalog, agentRuntime: "openclaw" };
  const profile = resolveThinkingProfile(params);
  const efforts = catalogEntry?.compat?.supportedReasoningEfforts;
  const levels = profile.levels
    .map(({ id }) => id)
    .filter((id) => {
      if (!efforts || id === "off" || id === "ultra") {
        return true;
      }
      const mapped =
        catalogEntry?.thinkingLevelMap?.[id as Exclude<ThinkLevel, "adaptive" | "ultra">];
      return efforts.includes(mapped ?? id);
    });
  const preferred = levels.includes("medium") ? "medium" : resolveThinkingDefaultForModel(params);
  const defaultLevel = levels.includes(preferred) ? preferred : (levels[0] ?? "off");
  const nativeChoices = resolveNativeThinkingChoices({
    ...params,
    levels,
    mapLevel: mapThinkingLevel,
    ...(catalogEntry?.api === "anthropic-messages" && catalogEntry.reasoning
      ? {
          mapEffort: (level: Exclude<ThinkLevel, "ultra" | "adaptive">) =>
            resolveAnthropicThinkingEffort(
              {
                id: catalogEntry.id,
                provider: catalogEntry.provider,
                api: "anthropic-messages",
                reasoning: catalogEntry.reasoning === true,
                thinkingLevelMap: catalogEntry.thinkingLevelMap,
                params: catalogEntry.params,
              },
              level,
            ),
        }
      : {}),
  });
  return {
    ...model,
    thinking: {
      levels,
      default: defaultLevel,
      ...(nativeChoices ? { nativeChoices } : {}),
      orchestrationLevels: levels.filter((level) => level === "ultra"),
    },
  };
}

export function createProtectedCopilotModelLookup(
  loadApi: () => Promise<CopilotApi> = () => import("../../extensions/github-copilot/api.js"),
) {
  const routes = new LruCache<{ baseUrl: string; until: number }>(64);
  // Catalog age schedules refresh for turns. Credential expiry and provider denials still
  // invalidate the snapshot; the catalog does not authorize inference.
  const recent = new LruCache<{
    baseUrl: string;
    catalog: CatalogModel[];
    until: number;
    credentialExpiresAt: number;
  }>(64);
  const warming = new Map<string, { current: boolean }>();
  async function fetchProtectedCopilotModels(
    credential: { accessToken: string; expiresAt?: number },
    authority: {
      profileId: string;
      signal: AbortSignal;
      assertCurrent?: () => void;
      revalidate: () => Promise<void>;
      invalidate?: () => Promise<void>;
    },
    options?: {
      includeVendor?: boolean;
      includeContextSizes?: boolean;
      freshPublicAccountEndpoint?: string;
      note?: (name: "copilotAccountMs" | "copilotCatalogMs", ms: number) => void;
      backgroundRefresh?: {
        signal: AbortSignal;
        track: (refresh: Promise<void>) => void;
      };
    },
    warm?: { current: boolean },
  ): Promise<ProtectedCopilotModel[]> {
    const assertCredential = () => {
      authority.assertCurrent?.();
      authority.signal.throwIfAborted();
      if (credential.expiresAt !== undefined && credential.expiresAt <= Date.now()) {
        throw new ProtectedError(
          401,
          "provider_credential_expired",
          "Reconnect or renew this provider first.",
        );
      }
    };
    assertCredential();
    const pinnedEndpoint = options?.freshPublicAccountEndpoint;
    const { bound, domain, key } = copilotLookupScope(
      credential.accessToken,
      authority.profileId,
      pinnedEndpoint !== undefined,
    );
    const api = await loadApi();
    const githubToken = bound?.token ?? credential.accessToken;
    const probe = new AbortController();
    const mayPublish = (cacheKey: string) => {
      if (warm) {
        return warm.current;
      }
      // A completed foreground confirmation takes precedence over an older warm probe.
      const pending = warming.get(cacheKey);
      if (pending) {
        pending.current = false;
      }
      return true;
    };
    let lookupFailure: CopilotLookupFailure | undefined;
    try {
      await authority.revalidate();
      assertCredential();
      let retried = false;
      const readWithRetry = async <T>(
        stage: "account" | "catalog",
        read: (retrySignal?: AbortSignal) => Promise<T>,
      ): Promise<T> => {
        let retrySignal: AbortSignal | undefined;
        for (;;) {
          try {
            return await read(retrySignal);
          } catch (error) {
            assertCredential();
            if (pinnedEndpoint !== undefined || error instanceof ProtectedError) {
              throw error;
            }
            const status =
              error instanceof api.CopilotRuntimeAuthError ||
              error instanceof LiveModelCatalogHttpError
                ? error.status
                : undefined;
            const errorClass =
              status !== undefined
                ? "http"
                : error instanceof api.CopilotRuntimeAuthError || retrySignal?.aborted
                  ? "timeout"
                  : isTransientNetworkError(error)
                    ? "network"
                    : "other";
            const retry =
              !retried &&
              (errorClass === "network" || (status !== undefined && status >= 500 && status < 600));
            const failure = { stage, errorClass, status } satisfies CopilotLookupFailure;
            console.warn("[protected-copilot-model-lookup]", JSON.stringify({ ...failure, retry }));
            if (!retry) {
              lookupFailure = failure;
              throw error;
            }
            retried = true;
            await authority.revalidate();
            assertCredential();
            retrySignal = AbortSignal.any([
              authority.signal,
              AbortSignal.timeout(catalogRetryTimeoutMs),
            ]);
          }
        }
      };
      if (
        pinnedEndpoint !== undefined &&
        (domain !== DEFAULT_GITHUB_COPILOT_DOMAIN ||
          !isPublicCopilotAccountEndpoint(pinnedEndpoint))
      ) {
        throw new ProtectedError(
          403,
          "model_unavailable",
          "The private model route is unavailable.",
        );
      }
      const readCatalog = async (baseUrl: string, apiKey: string, signal: AbortSignal) => {
        const start = performance.now();
        const catalog = await api.fetchCopilotModelCatalog({
          baseUrl,
          copilotApiToken: apiKey,
          signal,
          ...(pinnedEndpoint === undefined
            ? {}
            : {
                fetchGuard: pinnedCopilotQualificationFetch(
                  `${pinnedEndpoint}/models`,
                  githubToken,
                  assertCredential,
                  authority.revalidate,
                ),
              }),
        });
        return { catalog, ms: performance.now() - start };
      };
      const confirmAccount = async () => {
        let qualifiedRuntimeAuth: QualifiedCopilotRuntimeAuth | undefined;
        const hint = pinnedEndpoint === undefined && key && routes.get(key);
        const priorUrl = hint && hint.until > Date.now() ? hint.baseUrl : undefined;
        const early = priorUrl
          ? readCatalog(priorUrl, githubToken, AbortSignal.any([authority.signal, probe.signal]))
          : undefined;
        // A catalog failure must not mask an account denial or a move to a different endpoint.
        void early?.catch(() => {});
        const authStart = performance.now();
        const qualificationUserUrl = `https://api.${DEFAULT_GITHUB_COPILOT_DOMAIN}/copilot_internal/user`;
        const accountFetch =
          pinnedEndpoint === undefined
            ? undefined
            : pinnedCopilotQualificationFetch(
                qualificationUserUrl,
                githubToken,
                assertCredential,
                authority.revalidate,
              );
        const auth = await readWithRetry("account", (retrySignal) =>
          api.resolveCopilotRuntimeAuth({
            githubToken,
            ...(bound && { boundGithubDomain: bound.githubDomain }),
            signal: retrySignal ?? authority.signal,
            ...(accountFetch
              ? {
                  onQualified(scope, explicitEndpoint) {
                    if (explicitEndpoint !== pinnedEndpoint) {
                      throw new ProtectedError(
                        403,
                        "model_unavailable",
                        "The private model route is unavailable.",
                      );
                    }
                    qualifiedRuntimeAuth = scope;
                  },
                  async fetchImpl(input, init) {
                    if (input !== qualificationUserUrl) {
                      throw new ProtectedError(
                        403,
                        "model_unavailable",
                        "The private model route is unavailable.",
                      );
                    }
                    const { response, release } = await accountFetch({
                      url: qualificationUserUrl,
                      init,
                    });
                    return responseWithRelease(response, release);
                  },
                }
              : {}),
          }),
        ).finally(() => options?.note?.("copilotAccountMs", performance.now() - authStart));
        await authority.revalidate();
        assertCredential();
        if (pinnedEndpoint !== undefined && auth.baseUrl !== pinnedEndpoint) {
          throw new ProtectedError(
            403,
            "model_unavailable",
            "The private model route is unavailable.",
          );
        }
        const matched = early && priorUrl === auth.baseUrl && githubToken === auth.apiKey;
        if (!matched) {
          probe.abort();
        }
        const { catalog, ms } = await readWithRetry("catalog", (retrySignal) =>
          !retrySignal && matched
            ? early
            : readCatalog(auth.baseUrl, auth.apiKey, retrySignal ?? authority.signal),
        );
        options?.note?.("copilotCatalogMs", ms);
        await authority.revalidate();
        assertCredential();
        return { auth, catalog, qualifiedRuntimeAuth };
      };
      const reused = pinnedEndpoint === undefined && key ? recent.get(key) : undefined;
      let auth: { baseUrl: string };
      let catalog: CatalogModel[];
      let qualifiedRuntimeAuth: QualifiedCopilotRuntimeAuth | undefined;
      const now = Date.now();
      if (
        !warm &&
        reused &&
        reused.credentialExpiresAt > now &&
        (reused.until > now || options?.backgroundRefresh)
      ) {
        ({ catalog } = reused);
        auth = { baseUrl: reused.baseUrl };
        const refresh = options?.backgroundRefresh;
        if (refresh && reused.until <= now + warmRefreshAheadMs) {
          refresh.track(warmCatalog(credential, { ...authority, signal: refresh.signal }));
        }
      } else {
        ({ auth, catalog, qualifiedRuntimeAuth } = await confirmAccount());
        assertCredential();
        if (key && mayPublish(key)) {
          if (isPublicCopilotAccountEndpoint(auth.baseUrl)) {
            const confirmedAt = Date.now();
            routes.set(key, {
              baseUrl: auth.baseUrl,
              until: Math.min(confirmedAt + 5 * 60_000, credential.expiresAt ?? Infinity),
            });
            recent.set(key, {
              baseUrl: auth.baseUrl,
              catalog,
              until: Math.min(confirmedAt + recentAccountMs, credential.expiresAt ?? Infinity),
              credentialExpiresAt: credential.expiresAt ?? Infinity,
            });
          } else {
            routes.delete(key);
            recent.delete(key);
          }
        }
      }
      return catalog.filter(api.isCopilotCatalogModelVisible).map((definition) => {
        const vendor = options?.includeVendor ? api.getCopilotCatalogVendor(definition) : undefined;
        const contextSizes = options?.includeContextSizes
          ? api.getCopilotCatalogContextSizes(definition)
          : undefined;
        const row: ProtectedCopilotModel = {
          model: withThinking(
            {
              provider: "github-copilot",
              id: definition.id,
              label: definition.name,
              attachments: protectedModelAttachments("github-copilot", definition.input),
              ...(vendor ? { vendor } : {}),
              ...(contextSizes ? { contextSizes } : {}),
              ...(definition.contextWindow === undefined
                ? {}
                : { contextWindow: definition.contextWindow }),
            },
            { ...definition, provider: "github-copilot" },
          ),
          definition,
          baseUrl: auth.baseUrl,
        };
        if (qualifiedRuntimeAuth) {
          row.qualifiedRuntimeAuth = qualifiedRuntimeAuth;
        }
        return row;
      });
    } catch (error) {
      const denied =
        (error instanceof api.CopilotRuntimeAuthError ||
          error instanceof LiveModelCatalogHttpError) &&
        (error.status === 401 || error.status === 403);
      if (key && denied && mayPublish(key)) {
        routes.delete(key);
        recent.delete(key);
      }
      await authority.revalidate();
      assertCredential();
      if (error instanceof ProtectedError) {
        throw error;
      }
      if (denied) {
        if (!warm || warm.current) {
          await authority.invalidate?.();
        }
        throw new ProtectedError(401, "provider_auth_failed", "Reconnect this provider first.");
      }
      if (lookupFailure) {
        throw new ProtectedCopilotLookupError(lookupFailure);
      }
      throw new ProtectedError(
        502,
        "provider_failed",
        "GitHub Copilot failed while loading the model list. Send again, or choose another model.",
        { reason: "server_error", status: null },
      );
    } finally {
      probe.abort();
    }
  }
  async function warmCatalog(
    credential: Parameters<typeof fetchProtectedCopilotModels>[0],
    authority: Parameters<typeof fetchProtectedCopilotModels>[1],
  ): Promise<void> {
    const { key } = copilotLookupScope(credential.accessToken, authority.profileId, false);
    const runway = Date.now() + warmRefreshAheadMs;
    if (
      !key ||
      (credential.expiresAt ?? Infinity) <= runway ||
      (recent.get(key)?.until ?? 0) > runway ||
      warming.has(key) ||
      warming.size >= maxConcurrentCatalogWarms
    ) {
      return;
    }
    const warm = { current: true };
    warming.set(key, warm);
    try {
      await fetchProtectedCopilotModels(
        credential,
        {
          ...authority,
          signal: AbortSignal.any([authority.signal, AbortSignal.timeout(catalogRetryTimeoutMs)]),
        },
        undefined,
        warm,
      );
    } finally {
      warming.delete(key);
    }
  }
  return Object.assign(fetchProtectedCopilotModels, {
    warm: warmCatalog,
    invalidate(accessToken: string, profileId: string) {
      const { key } = copilotLookupScope(accessToken, profileId, false);
      if (key) {
        routes.delete(key);
        recent.delete(key);
        const pending = warming.get(key);
        if (pending) {
          pending.current = false;
        }
      }
    },
  });
}
