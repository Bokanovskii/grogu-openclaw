import { textResult } from "openclaw/plugin-sdk/tool-results";
import { Value } from "typebox/value";
import { createAlcoveBrowserTools } from "./alcove-browser/tools.js";
import type { ProtectedBrowserBroker, ProtectedBrowserSession } from "./browser/broker.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";
import type { OwnerAutomationTool } from "./member-worker-owner-inference.js";
import type { ProtectedTurn } from "./turns.js";

export function createOwnerWebBrowser(
  browser: ProtectedBrowserBroker,
  turn: Pick<ProtectedTurn, "assertCurrent" | "revalidate">,
) {
  let session: ProtectedBrowserSession | undefined;
  const activeBindings = () => {
    if (!session) {
      throw new Error("The protected browser session is not open.");
    }
    return session.bindings;
  };
  const tools: OwnerAutomationTool[] = createAlcoveBrowserTools(
    activeBindings,
    turn.assertCurrent,
  ).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    async execute(callId, args, assertCurrent, signal) {
      if (!Value.Check(tool.parameters, args)) {
        return textResult("Invalid browser request.", {});
      }
      await turn.revalidate();
      assertCurrent();
      session ??= browser.openSession({
        signal,
        snapshotPageChars: 4800,
        assertCurrent: turn.assertCurrent,
      });
      const result = await tool.execute(callId, args);
      await turn.revalidate();
      assertCurrent();
      const text = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      return Buffer.byteLength(text) <= MEMBER_WORKER_TOOL_RESULT_BYTES
        ? textResult(text, {})
        : textResult("The browser result did not fit the reply limit.", {});
    },
  }));
  return { tools, close: () => session?.close() };
}
