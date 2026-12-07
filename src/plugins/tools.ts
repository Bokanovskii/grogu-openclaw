/** Builds agent tools registered by plugins, preserving plugin scope around callbacks and descriptors. */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { compileGlobPatterns, matchesAnyGlobPattern } from "../agents/glob-pattern.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { normalizeConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  getLoadedRuntimePluginRegistry,
  createRuntimePluginManifestLookup,
} from "./active-runtime-registry.js";
import {
  isBundledConversationReadToolRegistration,
  isHostRestrictedConversationReadTool,
  registrationIncludesHostRestrictedConversationReadTool,
} from "./compat/conversation-read-tools.js";
import { applyTestPluginDefaults, normalizePluginsConfig } from "./config-state.js";
import type { PluginMetadataSnapshotScopeRunner } from "./current-plugin-metadata-snapshot.js";
import { createInstalledPluginEnabledPredicate } from "./installed-plugin-index.js";
import {
  acquirePluginRegistryForInspection,
  loadPluginRegistryHandle,
  type PluginLoadOptions,
} from "./loader.js";
import {
  isManifestPluginAvailableForControlPlane,
  loadManifestContractSnapshot,
} from "./manifest-contract-eligibility.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { hasManifestToolAvailability } from "./manifest-tool-availability.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import type { PluginMetadataManifestView } from "./plugin-metadata-snapshot.types.js";
import { capturePluginLifecycleAuthority } from "./registry-lifecycle.js";
import type { PluginRegistry, PluginToolRegistration } from "./registry-types.js";
import {
  buildPluginRuntimeLoadOptions,
  setPluginRuntimeLoadContext,
  type PluginRuntimeLoadContext,
} from "./runtime/load-context.js";
import { resolvePluginRuntimeLoadContext } from "./runtime/load-context.resolve.js";
import {
  createPluginToolFactoryContext,
  type PluginToolOwnerContinuation,
} from "./tool-factory-context.js";
import {
  createPluginToolFactoryResolver,
  inspectPluginTool,
  resolvePluginToolDeclarations,
} from "./tool-factory-runtime.js";
import { createPluginToolAllowlist, type PluginToolAllowlist } from "./tool-grant-allowlist.js";
import {
  createPluginToolInspection,
  inspectionToolOwners,
  samePluginToolSource,
} from "./tool-inspection-state.js";
import { setPluginToolMeta } from "./tool-metadata.js";
import type { PluginToolDeclaration } from "./tool-types.js";
import type { OpenClawPluginToolContext } from "./types.js";

function normalizeDenylist(list?: string[]) {
  return compileGlobPatterns({
    raw: list,
    normalize: normalizeToolPolicyName,
  });
}

function denylistBlocksName(name: string, denylist: ReturnType<typeof normalizeDenylist>): boolean {
  const normalized = normalizeToolPolicyName(name);
  return normalized ? matchesAnyGlobPattern(normalized, denylist) : false;
}

function denylistBlocksPlugin(params: {
  pluginId: string;
  denylist: ReturnType<typeof normalizeDenylist>;
}): boolean {
  return (
    denylistBlocksName(params.pluginId, params.denylist) ||
    matchesAnyGlobPattern("group:plugins", params.denylist)
  );
}

function filterManifestToolNamesForAvailability(
  params: Parameters<typeof hasManifestToolAvailability>[0],
): string[] {
  return params.toolNames.filter((toolName) =>
    hasManifestToolAvailability({ ...params, toolNames: [toolName] }),
  );
}

function resolvePluginToolPluginIds(params: {
  config: PluginLoadOptions["config"];
  availabilityConfig?: PluginLoadOptions["config"];
  env: NodeJS.ProcessEnv;
  allowlist: PluginToolAllowlist;
  toolDenylist?: string[];
  hasAuthForProvider?: (providerId: string) => boolean;
  snapshot: PluginMetadataManifestView;
}): string[] {
  const selected: string[] = [];
  const denylist = normalizeDenylist(params.toolDenylist);
  const normalizedPlugins = normalizePluginsConfig(params.config?.plugins);
  const snapshot = params.snapshot;
  const isInstalledPluginEnabled = createInstalledPluginEnabledPredicate(
    snapshot.index.plugins,
    params.config,
  );
  for (const plugin of snapshot.plugins) {
    if (
      !isManifestPluginAvailableForControlPlane({
        snapshot,
        plugin,
        config: params.config,
        normalizedConfig: normalizedPlugins,
        isInstalledPluginEnabled,
      })
    ) {
      continue;
    }
    if (denylistBlocksPlugin({ pluginId: plugin.id, denylist })) {
      continue;
    }
    const allowsPlugin = params.allowlist.allowsPlugin(plugin.id);
    const toolNames = (plugin.contracts?.tools ?? []).filter(
      (name) =>
        (allowsPlugin ||
          (params.allowlist.includesDefaults && plugin.toolMetadata?.[name]?.optional !== true) ||
          params.allowlist.allowsTool(plugin.id, name)) &&
        !denylistBlocksName(name, denylist),
    );
    if (
      hasManifestToolAvailability({
        plugin,
        toolNames,
        config: params.availabilityConfig ?? params.config,
        env: params.env,
        hasAuthForProvider: params.hasAuthForProvider,
      })
    ) {
      selected.push(plugin.id);
    }
  }
  return [...new Set(selected)].toSorted((a, b) => a.localeCompare(b));
}

type PreparedPluginToolRuntime = {
  loadContext?: ReturnType<typeof resolvePluginRuntimeLoadContext>;
  metadataSnapshot: PluginMetadataManifestView;
  registry?: PluginRegistry;
};

function resolvePluginToolLoadState(params: {
  context: OpenClawPluginToolContext;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  allowGatewaySubagentBinding?: boolean;
  hasAuthForProvider?: (providerId: string) => boolean;
  env?: NodeJS.ProcessEnv;
  preparedRuntime?: PreparedPluginToolRuntime;
}):
  | {
      context: ReturnType<typeof resolvePluginRuntimeLoadContext>;
      env: NodeJS.ProcessEnv;
      loadOptions: PluginLoadOptions;
      onlyPluginIds: string[];
      allowlist: PluginToolAllowlist;
      snapshot: PluginMetadataManifestView;
    }
  | undefined {
  const env = params.env ?? process.env;
  const baseConfig = applyTestPluginDefaults(params.context.config ?? {}, env);
  const preparedLoadContext = params.preparedRuntime?.loadContext;
  // The prepared runtime already owns one immutable Gateway plugin generation. Per-turn config
  // and workspace projections cannot invalidate that executable graph or reopen discovery.
  const usePreparedRuntime = preparedLoadContext !== undefined && env === preparedLoadContext.env;
  const context = usePreparedRuntime
    ? preparedLoadContext
    : resolvePluginRuntimeLoadContext({
        config: baseConfig,
        env,
        workspaceDir: params.context.workspaceDir,
      });
  if (context.config.plugins?.enabled === false) {
    return undefined;
  }

  const runtimeOptions = params.allowGatewaySubagentBinding
    ? { allowGatewaySubagentBinding: true as const }
    : undefined;
  const snapshot =
    usePreparedRuntime && params.preparedRuntime
      ? params.preparedRuntime.metadataSnapshot
      : loadManifestContractSnapshot({
          config: context.config,
          workspaceDir: context.workspaceDir,
          env,
        });
  const allowlist = createPluginToolAllowlist(params.toolAllowlist);
  const onlyPluginIds = resolvePluginToolPluginIds({
    config: context.config,
    availabilityConfig: params.context.runtimeConfig ?? context.config,
    env,
    allowlist,
    toolDenylist: params.toolDenylist,
    hasAuthForProvider: params.hasAuthForProvider,
    snapshot,
  });
  const loadOptions = buildPluginRuntimeLoadOptions(context, {
    activate: false,
    toolDiscovery: true,
    onlyPluginIds,
    runtimeOptions,
  });
  return {
    context,
    env,
    loadOptions,
    onlyPluginIds,
    allowlist,
    snapshot,
  };
}

export function ensureStandalonePluginToolRegistryLoaded(params: {
  context: OpenClawPluginToolContext;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  allowGatewaySubagentBinding?: boolean;
  hasAuthForProvider?: (providerId: string) => boolean;
  env?: NodeJS.ProcessEnv;
}): PluginRegistry | undefined {
  const loadState = resolvePluginToolLoadState(params);
  if (!loadState) {
    return undefined;
  }
  return loadPluginRegistryHandle(loadState.loadOptions);
}

type PluginToolResolutionParams = {
  context: OpenClawPluginToolContext;
  /** Host-owned turn fence for factories and retained tool callbacks. */
  assertInvocationCurrent?: () => void;
  ownerContinuation?: PluginToolOwnerContinuation;
  existingToolNames?: Set<string>;
  clientCaps?: string[];
  toolAllowlist?: string[];
  toolDenylist?: string[];
  suppressNameConflicts?: boolean;
  allowGatewaySubagentBinding?: boolean;
  hasAuthForProvider?: (providerId: string) => boolean;
  env?: NodeJS.ProcessEnv;
  runtimeRegistry?: PluginRegistry;
  preparedRuntime?: PreparedPluginToolRuntime;
  declarationInput?: import("./tool-factory-runtime.js").PluginToolDeclarationInput;
};

type PluginToolLoadState = NonNullable<ReturnType<typeof resolvePluginToolLoadState>>;

function recordToolDiagnostic(
  registry: PluginRegistry,
  diagnostic: PluginRegistry["diagnostics"][number],
): void {
  if (
    !registry.diagnostics.some(
      (entry) =>
        entry.level === diagnostic.level &&
        entry.pluginId === diagnostic.pluginId &&
        entry.source === diagnostic.source &&
        entry.message === diagnostic.message,
    )
  ) {
    registry.diagnostics.push(diagnostic);
  }
}

export type PluginToolInspectionScope = Omit<
  Parameters<typeof resolvePluginToolLoadState>[0],
  "preparedRuntime"
>;

/** One inspection owns registration; each selected agent still invokes its own tool factories. */
export async function acquirePluginToolInspectionRegistry(params: {
  loadContext: PluginRuntimeLoadContext;
  scopes: readonly PluginToolInspectionScope[];
  runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
}): Promise<{ registry?: PluginRegistry; release: () => Promise<void> }> {
  const inventory = new Map(
    (params.loadContext.manifestRegistry?.plugins ?? []).map((plugin) => [plugin.id, plugin]),
  );
  const selected = new Map<string, PluginManifestRecord>();
  for (const scope of params.scopes) {
    const select = () => resolvePluginToolLoadState({ ...scope, env: params.loadContext.env });
    const state = params.runWithPluginMetadataSnapshot
      ? params.runWithPluginMetadataSnapshot(
          {
            config: scope.context.config ?? params.loadContext.rawConfig,
            workspaceDir: scope.context.workspaceDir,
          },
          select,
        )
      : select();
    for (const id of state?.onlyPluginIds ?? []) {
      const manifest = inventory.get(id);
      if (!manifest || !samePluginToolSource(manifest, state?.snapshot.byPluginId.get(id))) {
        throw new Error(`Plugin tool inspection has conflicting source ownership for ${id}`);
      }
      selected.set(id, manifest);
    }
  }
  const acquisition = await acquirePluginRegistryForInspection(
    buildPluginRuntimeLoadOptions(params.loadContext, {
      onlyPluginIds: [...selected.keys()].toSorted(),
      toolDiscovery: true,
      runtimeSideEffects: false,
      ...(params.scopes.some((scope) => scope.allowGatewaySubagentBinding)
        ? { runtimeOptions: { allowGatewaySubagentBinding: true } }
        : {}),
    }),
  );
  try {
    setPluginRuntimeLoadContext(acquisition.registry, params.loadContext);
    return createPluginToolInspection(acquisition, selected);
  } catch (error) {
    try {
      await acquisition.release();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Plugin tool inspection setup and cleanup failed",
        { cause: cleanupError },
      );
    }
    throw error;
  }
}

export type PluginToolRegistryAcquisition = {
  registry?: PluginRegistry;
  resolveTools: () => AnyAgentTool[];
  release: () => Promise<void>;
};

/** The serving owner retains this view before invoking factories or applying tool policy. */
export async function acquireStandalonePluginToolRegistry(
  params: Omit<PluginToolResolutionParams, "runtimeRegistry" | "preparedRuntime">,
): Promise<PluginToolRegistryAcquisition> {
  const loadState = resolvePluginToolLoadState(params);
  if (!loadState || loadState.onlyPluginIds.length === 0) {
    return { resolveTools: () => [], release: async () => {} };
  }
  const acquisition = await acquirePluginRegistryForInspection(loadState.loadOptions);
  const hasAuthority = capturePluginLifecycleAuthority(acquisition.registry, undefined, {
    scopedRuntime: true,
  });
  return {
    ...acquisition,
    resolveTools: () => {
      if (!hasAuthority?.()) {
        throw new Error("Plugin tool registry has been released");
      }
      return resolvePluginToolsFromRegistry(
        { ...params, runtimeRegistry: acquisition.registry },
        loadState,
      );
    },
  };
}

export function resolvePluginTools(params: PluginToolResolutionParams): AnyAgentTool[] {
  const loadState = resolvePluginToolLoadState(params);
  return loadState && loadState.onlyPluginIds.length > 0
    ? resolvePluginToolsFromRegistry(params, loadState)
    : [];
}

/**
 * Project schemas from a prepared registration generation. `undefined` means the
 * selected registry cannot fully describe this exact admitted set without binding tools.
 */
export function declarePluginTools(
  params: PluginToolResolutionParams,
  admittedNames: readonly string[],
): PluginToolDeclaration[] | undefined {
  const loadState = resolvePluginToolLoadState(params);
  return loadState && loadState.onlyPluginIds.length > 0
    ? resolvePluginToolsFromRegistry(
        params,
        loadState,
        new Set(admittedNames.map(normalizeToolPolicyName)),
      )
    : [];
}

function resolvePluginToolsFromRegistry(
  params: PluginToolResolutionParams,
  loadState: PluginToolLoadState,
): AnyAgentTool[];
function resolvePluginToolsFromRegistry(
  params: PluginToolResolutionParams,
  loadState: PluginToolLoadState,
  admittedNames: ReadonlySet<string>,
): PluginToolDeclaration[] | undefined;
function resolvePluginToolsFromRegistry(
  params: PluginToolResolutionParams,
  loadState: PluginToolLoadState,
  admittedNames?: ReadonlySet<string>,
): PluginToolDeclaration[] | undefined {
  const { context, env, onlyPluginIds, allowlist, snapshot } = loadState;
  const tools: PluginToolDeclaration[] = [];
  const existing = admittedNames
    ? new Set(params.existingToolNames)
    : (params.existingToolNames ?? new Set<string>());
  const existingNormalized = new Set(Array.from(existing, (tool) => normalizeToolPolicyName(tool)));
  // Tracks which plugin registered each tool name so the plugin-id conflict
  // guard below cannot fire against the plugin's own tools (a plugin may
  // register several tools, one of which shares the plugin id, e.g. canvas).
  const pluginToolOwnersByName = new Map<string, string>();
  const denylist = normalizeDenylist(params.toolDenylist);
  const clientCaps = new Set(params.clientCaps ?? []);
  const preparedRegistry =
    context === params.preparedRuntime?.loadContext ? params.preparedRuntime.registry : undefined;
  const runtimeRegistry =
    (context === params.preparedRuntime?.loadContext ? preparedRegistry : params.runtimeRegistry) ??
    (admittedNames
      ? undefined
      : getLoadedRuntimePluginRegistry({ workspaceDir: context.workspaceDir }));
  const inspection = runtimeRegistry && inspectionToolOwners.get(runtimeRegistry);
  inspection?.assertCurrent();
  // A supplied generation keeps its covered owners even when another plugin must
  // load. Registry caching owns reuse; every assembly calls current-context factories.
  const toolOwners = new Map<
    string,
    { registry: PluginRegistry; tools: PluginToolRegistration[] }
  >();
  const findRuntimeOwner = runtimeRegistry
    ? createRuntimePluginManifestLookup(runtimeRegistry, snapshot.plugins)
    : undefined;
  for (const pluginId of onlyPluginIds) {
    const record = findRuntimeOwner?.(pluginId);
    const instance = record && getPluginInstance(record);
    if (
      runtimeRegistry &&
      instance &&
      (instance.toolRegistrationComplete ||
        runtimeRegistry.tools.some((entry) => entry.pluginId === pluginId))
    ) {
      toolOwners.set(pluginId, { registry: runtimeRegistry, tools: [] });
    }
  }
  // A prepared generation already decided disabled and failed owners; reloading them would only
  // repeat that outcome synchronously on the caller's thread.
  const settledPreparedOutcomes = new Set(
    preparedRegistry?.plugins
      .filter((record) => {
        const manifest = snapshot.byPluginId.get(record.id);
        return (
          (record.status === "disabled" || record.status === "error") &&
          manifest !== undefined &&
          record.origin === manifest.origin &&
          record.rootDir === manifest.rootDir &&
          record.source === manifest.source
        );
      })
      .map((record) => record.id),
  );
  // Failed registrations are settled facts of this inspection, not new cold-load requests.
  const missingPluginIds = onlyPluginIds.filter(
    (pluginId) =>
      !toolOwners.has(pluginId) &&
      !settledPreparedOutcomes.has(pluginId) &&
      !samePluginToolSource(inspection?.manifests.get(pluginId), snapshot.byPluginId.get(pluginId)),
  );
  if (missingPluginIds.length > 0) {
    if (admittedNames) {
      return undefined;
    }
    const registry = loadPluginRegistryHandle({
      ...loadState.loadOptions,
      onlyPluginIds: missingPluginIds,
    });
    for (const pluginId of missingPluginIds) {
      toolOwners.set(pluginId, { registry, tools: [] });
    }
  }
  for (const registry of new Set(Array.from(toolOwners.values(), (owner) => owner.registry))) {
    for (const entry of registry.tools) {
      const owner = toolOwners.get(entry.pluginId);
      if (owner?.registry === registry) {
        owner.tools.push(entry);
      }
    }
  }
  const blockedPlugins = new Set<string>();
  let factories: ReturnType<typeof createPluginToolFactoryResolver> | undefined;

  // Loader manifest order owns duplicate precedence, independent of retained instances.
  const orderedManifests = loadState.loadOptions.manifestRegistry?.plugins ?? snapshot.plugins;
  for (const { id: pluginId } of orderedManifests) {
    const owner = toolOwners.get(pluginId);
    if (!owner) {
      continue;
    }
    toolOwners.delete(pluginId);
    const { registry, tools: registrations } = owner;
    let trustedLocalMediaNames: Set<string> | undefined;
    const reportError = (entry: PluginToolRegistration, message: string) => {
      context.logger.error(message);
      if (!admittedNames) {
        recordToolDiagnostic(registry, {
          level: "error",
          pluginId: entry.pluginId,
          source: entry.source,
          message,
        });
      }
    };
    if (!admittedNames && registrations.length === 0) {
      recordToolDiagnostic(registry, {
        level: "warn",
        pluginId,
        source: "plugin-tools",
        message: `plugin tool registry did not include selected plugin tools after cold load (${pluginId})`,
      });
    }
    for (const entry of registrations) {
      if (denylistBlocksPlugin({ pluginId: entry.pluginId, denylist })) {
        continue;
      }
      if (blockedPlugins.has(entry.pluginId)) {
        continue;
      }
      const pluginIdKey = normalizeToolPolicyName(entry.pluginId);
      // A name owned by this same plugin (e.g. the canvas plugin's own `canvas`
      // tool registered by an earlier entry) is not a conflict; only core names
      // and other plugins' tools shadow the plugin id.
      if (
        existingNormalized.has(pluginIdKey) &&
        pluginToolOwnersByName.get(pluginIdKey) !== entry.pluginId
      ) {
        const message = `plugin id conflicts with core tool name (${entry.pluginId})`;
        if (!params.suppressNameConflicts) {
          reportError(entry, message);
        }
        blockedPlugins.add(entry.pluginId);
        continue;
      }
      const manifestPlugin = snapshot.byPluginId.get(entry.pluginId);
      const declaredNames = entry.names;
      const availabilityNames =
        declaredNames.length > 0 ? declaredNames : Array.from(entry.declaredNames ?? []);
      const allowlistNames = manifestPlugin
        ? filterManifestToolNamesForAvailability({
            plugin: manifestPlugin,
            toolNames: availabilityNames,
            config: params.context.runtimeConfig ?? context.config,
            env,
            hasAuthForProvider: params.hasAuthForProvider,
          }).filter((toolName) => !denylistBlocksName(toolName, denylist))
        : declaredNames;
      if (manifestPlugin && availabilityNames.length > 0 && allowlistNames.length === 0) {
        continue;
      }
      const matchesAllowlist =
        (!entry.optional && allowlist.includesDefaults) ||
        (allowlist.size > 0 &&
          (allowlistNames.length === 0 ||
            allowlistNames.some((name) => allowlist.allowsTool(entry.pluginId, name))));
      if (!matchesAllowlist) {
        continue;
      }
      const restrictConversationRead =
        normalizeConversationReadInvocationOrigin(params.context.conversationReadOrigin) !==
          "direct-operator" &&
        !isBundledConversationReadToolRegistration({ entry, manifestPlugin });
      if (
        restrictConversationRead &&
        registrationIncludesHostRestrictedConversationReadTool(entry)
      ) {
        continue;
      }
      const selectedManifestToolNames =
        manifestPlugin && availabilityNames.length > 0
          ? new Set(allowlistNames.map((name) => normalizeToolPolicyName(name)))
          : undefined;
      const manifestContractToolNames =
        manifestPlugin && availabilityNames.length > 0
          ? new Set(availabilityNames.map((name) => normalizeToolPolicyName(name)))
          : undefined;
      const offersTool = (toolName: string, normalizedToolName: string) =>
        !(
          (manifestPlugin &&
            ((manifestPlugin.toolMetadata?.[toolName]?.optional === true &&
              !allowlist.allowsTool(entry.pluginId, toolName)) ||
              (selectedManifestToolNames &&
                manifestContractToolNames?.has(normalizedToolName) &&
                !selectedManifestToolNames.has(normalizedToolName)) ||
              !hasManifestToolAvailability({
                plugin: manifestPlugin,
                toolNames: [toolName],
                config: params.context.runtimeConfig ?? context.config,
                env,
                hasAuthForProvider: params.hasAuthForProvider,
              }))) ||
          denylistBlocksName(toolName, denylist) ||
          (entry.optional && !allowlist.allowsTool(entry.pluginId, toolName)) ||
          (restrictConversationRead &&
            isHostRestrictedConversationReadTool({ pluginId: entry.pluginId, toolName }))
        );
      let factoryContext: ReturnType<typeof createPluginToolFactoryContext> | undefined;
      let candidates: readonly PluginToolDeclaration[];
      if (admittedNames) {
        const names =
          declaredNames.length > 0
            ? declaredNames
            : [...(entry.declaredNames ?? manifestPlugin?.contracts?.tools ?? [])];
        if (names.length === 0) {
          return undefined;
        }
        const admitted = names.filter((name) => {
          const normalized = normalizeToolPolicyName(name);
          return admittedNames.has(normalized) && offersTool(name, normalized);
        });
        if (admitted.length === 0) {
          continue;
        }
        const declarations = resolvePluginToolDeclarations(
          entry,
          registry,
          params.context,
          admitted,
          params.declarationInput,
        );
        if (!declarations) {
          return undefined;
        }
        candidates = declarations;
      } else {
        factoryContext = createPluginToolFactoryContext({
          entry,
          registry: owner.registry,
          context: params.context,
          assertInvocationCurrent: params.assertInvocationCurrent,
          ownerContinuation: params.ownerContinuation,
        });
        params.assertInvocationCurrent?.();
        factories ??= createPluginToolFactoryResolver((message) => context.logger.error(message));
        const { resolved, failed } = factories.resolve(
          entry,
          factoryContext,
          declaredNames,
          owner.registry,
        );
        if (failed) {
          continue;
        }
        if (!resolved) {
          if (declaredNames.length > 0) {
            context.logger.debug?.(
              `plugin tool factory returned null (${entry.pluginId}): [${declaredNames.join(", ")}]`,
            );
          }
          continue;
        }
        candidates = Array.isArray(resolved) ? resolved : [resolved];
      }
      for (const toolRaw of candidates) {
        let rawName: unknown;
        try {
          rawName = isRecord(toolRaw) ? toolRaw.name : undefined;
        } catch (error) {
          reportError(
            entry,
            `plugin tool is malformed (${entry.pluginId}): ${formatErrorMessage(error)}`,
          );
          continue;
        }
        const name = typeof rawName === "string" ? rawName : "";
        const toolName = name.trim();
        const normalizedToolName = normalizeToolPolicyName(name);
        if (!offersTool(toolName, normalizedToolName)) {
          continue;
        }
        let runtimeTool: AnyAgentTool | undefined;
        if (factoryContext) {
          const inspected = inspectPluginTool(
            toolRaw,
            toolName,
            clientCaps,
            entry,
            owner.registry,
            factoryContext.assertInvocationCurrent,
            factoryContext.memoryAudience,
          );
          if (!inspected) {
            continue;
          }
          if ("error" in inspected) {
            reportError(entry, `plugin tool is malformed (${entry.pluginId}): ${inspected.error}`);
            continue;
          }
          runtimeTool = inspected.tool;
        } else if (toolRaw.requiredClientCaps?.some((cap) => !clientCaps.has(cap))) {
          continue;
        }
        if (entry.declaredNames && !entry.declaredNames.has(toolName)) {
          const message = `plugin tool is undeclared (${entry.pluginId}): ${toolName}`;
          reportError(entry, message);
          continue;
        }
        if (existingNormalized.has(normalizedToolName)) {
          const message = `plugin tool name conflict (${entry.pluginId}): ${name}`;
          if (!params.suppressNameConflicts) {
            reportError(entry, message);
          }
          continue;
        }
        existing.add(name);
        existingNormalized.add(normalizedToolName);
        pluginToolOwnersByName.set(normalizedToolName, entry.pluginId);
        const metadata = manifestPlugin?.toolMetadata?.[name];
        const selectedTool = runtimeTool ?? {
          name: toolRaw.name,
          description: toolRaw.description,
          parameters: toolRaw.parameters,
          ...(toolRaw.requiredClientCaps ? { requiredClientCaps: toolRaw.requiredClientCaps } : {}),
        };
        setPluginToolMeta(selectedTool, {
          pluginId: entry.pluginId,
          ...(manifestPlugin?.kind ? { kind: manifestPlugin.kind } : {}),
          optional: entry.optional || metadata?.optional === true,
          replaySafe: metadata?.replaySafe === true,
          sideEffecting: metadata?.sideEffecting === true,
          trustedLocalMedia:
            manifestPlugin?.origin === "bundled" &&
            (trustedLocalMediaNames ??= new Set(manifestPlugin.contracts?.tools)).has(name),
        });
        tools.push(selectedTool);
      }
    }
  }

  factories?.report();

  return tools;
}
