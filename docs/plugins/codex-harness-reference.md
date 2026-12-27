---
summary: "Configuration, auth, discovery, and app-server reference for the Codex harness"
title: "Codex harness reference"
read_when:
  - You need every Codex harness config field
  - You are changing app-server transport, auth, discovery, or timeout behavior
  - You are debugging Codex harness startup, model discovery, or environment isolation
---

This reference covers detailed configuration for the official `codex` plugin.
For setup and routing decisions, start with
[Codex harness](/plugins/codex-harness).

## Plugin config surface

All Codex harness settings live under `plugins.entries.codex.config`.

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          discovery: {
            enabled: true,
            timeoutMs: 10000,
          },
          appServer: {
            mode: "guardian",
          },
        },
      },
    },
  },
}
```

Top-level fields:

| Field                      | Default                  | Meaning                                                                                                                                                                                                                                                                                       |
| -------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discovery`                | enabled                  | Model discovery settings for Codex app-server `model/list`. See [Codex model discovery](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/model-discovery.md).                                                                                              |
| `appServer`                | managed stdio app-server | Transport, command, auth, approval, sandbox, and timeout settings. The ordinary harness defaults to agent-scoped state. See [Codex app-server transport](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/app-server-transport.md).                        |
| `codexDynamicToolsLoading` | `"searchable"`           | Use `"direct"` to put OpenClaw dynamic tools directly in the initial Codex tool context. See [Codex dynamic tools](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/dynamic-tools.md).                                                                     |
| `codexDynamicToolsExclude` | `[]`                     | Additional OpenClaw dynamic tool names to omit from Codex app-server turns. See [Codex dynamic tools](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/dynamic-tools.md).                                                                                  |
| `codexPlugins`             | disabled                 | Native Codex plugin/app support, including opt-in access to connected account apps. See [Native Codex plugins](/plugins/codex-native-plugins).                                                                                                                                                |
| `computerUse`              | disabled                 | Codex Computer Use setup. See [Codex Computer Use](/plugins/codex-computer-use).                                                                                                                                                                                                              |
| `sessionCatalog`           | enabled                  | Native Codex session discovery for the sidebar. Set `enabled: false` to disable it, or set `homes` to include additional local Codex stores. See [Codex session catalog and supervision](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/supervision.md). |
| `supervision`              | disabled                 | Agent-facing native-session transcript and write-control policy. See [Codex supervision](/plugins/codex-supervision).                                                                                                                                                                         |

## Where each section moved

Every section of the single-page version now lives on this page or on one of the
nine child pages below. The anchors from the single-page version still resolve here.

### Codex session catalog and supervision

[Codex session catalog and supervision](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/supervision.md) — Native Codex session discovery and agent-facing supervision settings.

- <a id="supervision"></a>[Supervision](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/supervision.md#supervision)

### Codex app-server transport

[Codex app-server transport](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/app-server-transport.md) — App-server transport selection, the appServer field table, and local testing env overrides.

- <a id="app-server-transport"></a>[App-server transport](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/app-server-transport.md#app-server-transport)
- <a id="environment-overrides"></a>[Environment overrides](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/app-server-transport.md#environment-overrides)

### Codex approval and sandbox modes

[Codex approval and sandbox modes](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/approval-and-sandbox.md) — YOLO and guardian approval presets, and sandboxed native execution paths.

- <a id="approval-and-sandbox-modes"></a>[Approval and sandbox modes](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/approval-and-sandbox.md#approval-and-sandbox-modes)
- <a id="sandboxed-native-execution"></a>[Sandboxed native execution](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/approval-and-sandbox.md#sandboxed-native-execution)

### Codex auth and environment isolation

[Codex auth and environment isolation](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/auth.md) — Codex auth selection order, credential handling, and environment isolation.

- <a id="auth-and-environment-isolation"></a>[Auth and environment isolation](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/auth.md#auth-and-environment-isolation)

### Codex dynamic tools

[Codex dynamic tools](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/dynamic-tools.md) — How OpenClaw dynamic tools are exposed to Codex app-server turns.

- <a id="dynamic-tools"></a>[Dynamic tools](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/dynamic-tools.md#dynamic-tools)

### Codex timeouts and turn settlement

[Codex timeouts and turn settlement](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/timeouts.md) — Dynamic tool timeout order, turn execution budgets, and local settlement.

- <a id="timeouts"></a>[Timeouts](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/timeouts.md#timeouts)
- <a id="turn-execution-and-settlement"></a>[Turn execution and settlement](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/timeouts.md#turn-execution-and-settlement)

### Codex model discovery

[Codex model discovery](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/model-discovery.md) — Codex app-server model discovery, offline hints, and catalog rules.

- <a id="model-discovery"></a>[Model discovery](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/model-discovery.md#model-discovery)

### Codex restricted turns

[Codex restricted turns](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/restricted-turns.md) — When a tool policy restricts the Codex native surface, and what ring zero adds.

- <a id="restricted-turns"></a>[Restricted turns](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/restricted-turns.md#restricted-turns)

### Codex workspace bootstrap files

[Codex workspace bootstrap files](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/workspace-bootstrap-files.md) — Which workspace bootstrap files reach a Codex turn, and how they are carried.

- <a id="workspace-bootstrap-files"></a>[Workspace bootstrap files](https://github.com/openclaw/openclaw/blob/main/docs/plugins/codex-harness-reference/workspace-bootstrap-files.md#workspace-bootstrap-files)

## Related

- [Codex harness](/plugins/codex-harness)
- [Codex harness runtime](/plugins/codex-harness-runtime)
- [Codex supervision](/plugins/codex-supervision)
- [Native Codex plugins](/plugins/codex-native-plugins)
- [Codex Computer Use](/plugins/codex-computer-use)
- [OpenAI provider](/providers/openai)
- [Configuration reference](/gateway/configuration-reference)
