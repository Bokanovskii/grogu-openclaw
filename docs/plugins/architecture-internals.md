---
summary: "Plugin architecture internals: load pipeline, registry, runtime hooks, HTTP routes, and reference tables"
read_when:
  - Implementing provider runtime hooks, channel lifecycle, or package packs
  - Debugging plugin load order or registry state
  - Adding a new plugin capability or context engine plugin
title: "Plugin architecture internals"
---

For the public capability model, plugin shapes, and ownership/execution
contracts, see [Plugin architecture](/plugins/architecture). This page covers
the internal mechanics: load pipeline, registry, runtime hooks, Gateway HTTP
routes, import paths, and schema tables.

## What each page covers

- [Load pipeline and registry](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/load-pipeline.md) — discovery, safety gates, manifest-first metadata, the plugin cache boundary, and the registry model.
- [Provider hooks and catalogs](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md) — the provider hook order table, a worked example, bundled hook shapes, and catalog merge order.
- [Core runtime helpers](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/runtime-helpers.md) — speech, media understanding, subagent, web search, and image generation through `api.runtime`.
- [Gateway routes](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/gateway-routes.md) — plugin HTTP endpoints and their auth, scope, replacement, and admission rules.
- [Channel surfaces](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/channel-surfaces.md) — conversation binding callbacks, message tool schemas, target resolution, directories, and inspection.
- [Packs and import paths](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/packaging.md) — SDK import subpaths, package packs, and channel catalog and install metadata.
- [Context engines](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/context-engines.md) — replacing session ingest, assembly, and compaction through the `contextEngine` slot.
- [New capability](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/new-capability.md) — the sequence, file checklist, and contract-test pattern for a capability core does not have yet.

## Where each section moved

Every section of the single-page version now lives on this page or on one of
the eight child pages below. The anchors from the single-page version still
resolve here.

### Load pipeline and registry

[Load pipeline and registry](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/load-pipeline.md) — Discovery, safety gates, manifest-first metadata, the plugin cache boundary, and the registry core reads from.

- <a id="load-pipeline"></a>[Load pipeline](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/load-pipeline.md#load-pipeline)
- <a id="manifest-first-behavior"></a>[Manifest-first behavior](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/load-pipeline.md#manifest-first-behavior)
- <a id="plugin-cache-boundary"></a>[Plugin cache boundary](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/load-pipeline.md#plugin-cache-boundary)
- <a id="registry-model"></a>[Registry model](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/load-pipeline.md#registry-model)

### Provider hooks and catalogs

[Provider hooks and catalogs](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md) — The provider hook order table, a worked provider example, bundled hook shapes, and model catalog registration.

- <a id="provider-runtime-hooks"></a>[Provider runtime hooks](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#provider-runtime-hooks)
- <a id="hook-order-and-usage"></a>[Hook order and usage](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#hook-order-and-usage)
- <a id="provider-example"></a>[Provider example](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#provider-example)
- <a id="built-in-examples"></a>[Built-in examples](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#built-in-examples)
- <a id="pass-through-catalog-providers"></a>[Pass-through catalog providers](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#pass-through-catalog-providers)
- <a id="oauth-and-usage-endpoint-providers"></a>[OAuth and usage endpoint providers](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#oauth-and-usage-endpoint-providers)
- <a id="replay-and-transcript-cleanup-families"></a>[Replay and transcript cleanup families](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#replay-and-transcript-cleanup-families)
- <a id="catalog-only-providers"></a>[Catalog-only providers](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#catalog-only-providers)
- <a id="anthropic-specific-stream-helpers"></a>[Anthropic-specific stream helpers](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#anthropic-specific-stream-helpers)
- <a id="provider-catalogs"></a>[Provider catalogs](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/provider-hooks.md#provider-catalogs)

### Core runtime helpers

[Core runtime helpers](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/runtime-helpers.md) — Speech, media understanding, subagent, web search, and image generation helpers exposed through `api.runtime`.

- <a id="runtime-helpers"></a>[Runtime helpers](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/runtime-helpers.md#runtime-helpers)
- <a id="api-runtime-imagegeneration"></a><a id="api.runtime.imagegeneration"></a>[`api.runtime.imageGeneration`](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/runtime-helpers.md#api-runtime-imagegeneration)

### Gateway routes

[Gateway routes](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/gateway-routes.md) — Registering plugin HTTP endpoints on the Gateway, and their auth, scope, replacement, and admission rules.

- <a id="gateway-http-routes"></a>[Gateway HTTP routes](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/gateway-routes.md#gateway-http-routes)

### Channel surfaces

[Channel surfaces](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/channel-surfaces.md) — Conversation binding callbacks, message tool schemas, target resolution, config-backed directories, and read-only inspection.

- <a id="conversation-binding-callbacks"></a>[Conversation binding callbacks](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/channel-surfaces.md#conversation-binding-callbacks)
- <a id="message-tool-schemas"></a>[Message tool schemas](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/channel-surfaces.md#message-tool-schemas)
- <a id="channel-target-resolution"></a>[Channel target resolution](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/channel-surfaces.md#channel-target-resolution)
- <a id="config-backed-directories"></a>[Config-backed directories](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/channel-surfaces.md#config-backed-directories)
- <a id="read-only-channel-inspection"></a>[Read-only channel inspection](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/channel-surfaces.md#read-only-channel-inspection)

### Packs and import paths

[Packs and import paths](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/packaging.md) — Plugin SDK import subpaths, multi-extension package packs, and channel catalog and install metadata.

- <a id="plugin-sdk-import-paths"></a>[Plugin SDK import paths](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/packaging.md#plugin-sdk-import-paths)
- <a id="package-packs"></a>[Package packs](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/packaging.md#package-packs)
- <a id="channel-catalog-metadata"></a>[Channel catalog metadata](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/packaging.md#channel-catalog-metadata)

### Context engines

[Context engines](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/context-engines.md) — Taking over session ingest, assembly, and compaction through the `contextEngine` slot.

- <a id="context-engine-plugins"></a>[Context engine plugins](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/context-engines.md#context-engine-plugins)

### New capability

[New capability](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/new-capability.md) — The sequence, file checklist, and contract-test pattern for adding a capability the plugin API does not have yet.

- <a id="adding-a-new-capability"></a>[Adding a new capability](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/new-capability.md#adding-a-new-capability)
- <a id="capability-checklist"></a>[Capability checklist](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/new-capability.md#capability-checklist)
- <a id="capability-template"></a>[Capability template](https://github.com/openclaw/openclaw/blob/main/docs/plugins/architecture-internals/new-capability.md#capability-template)

## Related

- [Plugin architecture](/plugins/architecture) — public capability model and shapes
- [Plugin SDK subpaths](/plugins/sdk-subpaths)
- [Plugin SDK setup](/plugins/sdk-setup)
- [Building plugins](/plugins/building-plugins)
