import mcp from "playwright-core/lib/utilsBundle";
import {
  browserScriptPhaseKey,
  browserScriptScope,
  createBrowserScriptPhases,
} from "./browser-page-setup.mjs";

const start = mcp.StdioServerTransport.prototype.start;

// Keep the stock MCP CLI's launch, readiness, and browser disposal behavior.
mcp.StdioServerTransport.prototype.start = function () {
  const send = this.send.bind(this);
  const active = new Map();
  this.send = (message) => {
    const timing = active.get(message.id);
    if (!timing) {
      return send(message);
    }
    active.delete(message.id);
    if (!message.result) {
      return send(message);
    }
    return send({
      ...message,
      result: {
        ...message.result,
        _meta: { ...message.result._meta, [browserScriptPhaseKey]: timing.receipt() },
      },
    });
  };
  const receive = this.onmessage;
  // MCP transports expose a single protocol callback, not an EventTarget.
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  this.onmessage = (message, extra) => {
    if (message.method === "notifications/cancelled") {
      active.delete(message.params?.requestId);
    }
    if (
      message.method !== "tools/call" ||
      message.params?.name !== "browser_run_code_unsafe" ||
      message.params?._meta?.[browserScriptPhaseKey] !== true ||
      message.id === undefined
    ) {
      return receive(message, extra);
    }
    const timing = createBrowserScriptPhases();
    active.set(message.id, timing);
    return browserScriptScope.run(timing, () => receive(message, extra));
  };
  return start.call(this);
};
