---
summary: "Index of the OpenClaw OpenTelemetry export documentation, one page per reader job"
title: "OpenTelemetry export"
sidebarTitle: "OpenTelemetry export"
read_when:
  - You want to send OpenClaw model usage, message flow, or session metrics to an OpenTelemetry collector
  - You are wiring traces, metrics, or logs into Grafana, Datadog, Honeycomb, New Relic, Tempo, or another OTLP backend
  - You need the exact metric names, span names, or attribute shapes to build dashboards or alerts
---

OpenClaw exports diagnostics through the official `diagnostics-otel` plugin
using **OTLP/HTTP (protobuf)**. Logs can also be written as stdout JSONL for
container and sandbox log pipelines. Any collector or backend that accepts
OTLP/HTTP works without code changes. For local file logs, see
[Logging](/logging).

- **Diagnostics events** are structured, in-process records emitted by the
  Gateway and bundled plugins for model runs, message flow, sessions, queues,
  and exec.
- **`diagnostics-otel`** subscribes to those events and exports them as
  OpenTelemetry **metrics**, **traces**, and **logs** over OTLP/HTTP, and can
  mirror log records to stdout JSONL.
- **Provider calls** receive a W3C `traceparent` header from the actual current
  OpenTelemetry model-call span when the provider transport accepts custom
  headers. Diagnostic IDs remain local correlation keys, and plugin-emitted
  trace context is not propagated.
- Exporters attach only when both the diagnostics surface and the plugin are
  enabled, so in-process cost stays near zero by default.

This page is an index. OpenTelemetry export is documented on five pages, one
per reader job. Open the page that matches your task.

| Page                                                                                                                                     | Read it when                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [Set up OpenTelemetry export](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/setup.md)                        | You want to install the plugin, turn export on, check exporter health, or turn it off.          |
| [OpenTelemetry configuration](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/configuration.md)                | You need the `diagnostics.otel` fields, the `OTEL_*` variables, or sampling and flush settings. |
| [Privacy and trace context](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/privacy-and-trace-context.md)      | You need to know what content leaves the process, or want to continue an upstream trace.        |
| [Model calls and exported metrics](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md) | You are building dashboards or alerts and need exact metric names and attributes.               |
| [Exported spans and diagnostic events](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/spans-and-events.md)    | You are reading traces or subscribing a plugin to diagnostic events.                            |

## Where each section moved

Every section heading from the previous single-page version keeps its anchor
here, so an existing link such as `/gateway/opentelemetry#gateway-rpc` still resolves. Each entry
points at the page that now holds the content.

- <a id="quick-start" />[Quick start](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/setup.md#quick-start)
- <a id="signals-exported" />[Signals exported](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/configuration.md#signals-exported)
- <a id="which-processes-export" />[Which processes export](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/setup.md#which-processes-export)
- <a id="exporter-health" />[Exporter health](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/setup.md#exporter-health)
- <a id="configuration-reference" />[Configuration reference](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/configuration.md#configuration-reference)
- <a id="environment-variables" />[Environment variables](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/configuration.md#environment-variables)
- <a id="continue-an-upstream-websocket-trace" />[Continue an upstream WebSocket trace](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/privacy-and-trace-context.md#continue-an-upstream-websocket-trace)
- <a id="privacy-and-content-capture" />[Privacy and content capture](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/privacy-and-trace-context.md#privacy-and-content-capture)
- <a id="sampling-and-flushing" />[Sampling and flushing](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/configuration.md#sampling-and-flushing)
- <a id="model-call-observation-units" />[Model-call observation units](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#model-call-observation-units)
- <a id="claude-code-cli-model-call-fidelity" />[Claude Code CLI model-call fidelity](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#claude-code-cli-model-call-fidelity)
- <a id="exported-metrics" />[Exported metrics](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#exported-metrics)
- <a id="gateway-rpc" />[Gateway RPC](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#gateway-rpc)
- <a id="model-usage" />[Model usage](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#model-usage)
- <a id="message-flow" />[Message flow](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#message-flow)
- <a id="talk" />[Talk](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#talk)
- <a id="queues-and-sessions" />[Queues and sessions](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#queues-and-sessions)
- <a id="session-liveness-telemetry" />[Session liveness telemetry](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#session-liveness-telemetry)
- <a id="gateway-event-loop-observation-windows" />[Gateway event-loop observation windows](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#gateway-event-loop-observation-windows)
- <a id="harness-lifecycle" />[Harness lifecycle](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#harness-lifecycle)
- <a id="tool-execution-and-loop-detection" />[Tool execution and loop detection](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#tool-execution-and-loop-detection)
- <a id="exec" />[Exec](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#exec)
- <a id="diagnostics-internals-(memory%2C-payloads%2C-exporter-health)" /><a id="diagnostics-internals-memory-payloads-exporter-health" />[Diagnostics internals (memory, payloads, exporter health)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/model-calls-and-metrics.md#diagnostics-internals-memory-payloads-exporter-health)
- <a id="exported-spans" />[Exported spans](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/spans-and-events.md#exported-spans)
- <a id="diagnostic-event-catalog" />[Diagnostic event catalog](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/spans-and-events.md#diagnostic-event-catalog)
- <a id="without-an-exporter" />[Without an exporter](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/setup.md#without-an-exporter)
- <a id="disable" />[Disable](https://github.com/openclaw/openclaw/blob/main/docs/gateway/opentelemetry/setup.md#disable)

## Related

- [Logging](/logging) - file logs, console output, CLI tailing, and the Control UI Logs tab
- [Gateway logging internals](https://github.com/openclaw/openclaw/blob/main/docs/gateway/logging.md) - WS log styles, subsystem prefixes, and console capture
- [Diagnostics flags](https://github.com/openclaw/openclaw/blob/main/docs/diagnostics/flags.md) - targeted debug-log flags
- [Diagnostics export](/gateway/diagnostics) - operator support-bundle tool (separate from OTEL export)
- [Configuration reference](/gateway/config-observability#diagnostics) - full `diagnostics.*` field reference
- [Prometheus metrics](https://github.com/openclaw/openclaw/blob/main/docs/gateway/prometheus.md) - expose diagnostics as Prometheus text metrics through the diagnostics-prometheus plugin
- [Audit history](/gateway/audit) - the audit ledger alongside these traces
