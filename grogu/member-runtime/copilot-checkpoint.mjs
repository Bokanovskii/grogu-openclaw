// Mid-turn SDK journal checkpoints. The SDK records the assistant tool requests and every
// tool.execution_start of a batch before it runs any pre-tool hook, and starts no tool until
// those hooks settle. A save inside the first hook of a batch therefore holds the whole batch,
// so a resumed session marks each unfinished call interrupted instead of replaying it.

export const checkpointIntervalMs = 60_000;

const readOnlyTools = new Set([
  "view",
  "glob",
  "grep",
  "rg",
  "read_bash",
  "list_bash",
  "skill",
  "web_fetch",
  "web_search",
  "get_flights",
  "gmail_search_threads",
  "gmail_read_thread",
  "recent_messages",
  "count_messages",
  "search_messages",
  "get_conversation",
  "calendar_status",
  "calendar_list_calendars",
  "calendar_list_events",
  "memory_search",
  "memory_get",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "automations_list",
  "automations_read",
  "script_status",
  "script_output",
  "tool_search_tool",
  "load_plugin",
  "index_status",
  "skills_read",
  ...[
    "console_messages",
    "find",
    "network_request",
    "network_requests",
    "snapshot",
    "take_screenshot",
    "wait_for",
  ].map((name) => `alcove_browser-browser_${name}`),
]);
const readOnlyActions = new Map([
  ["research_topics", new Set(["list", "get", "lookup", "due", "source_list"])],
  ["automation_state", new Set(["get"])],
]);

// Unknown tools count as writes: an extra save costs one journal publish, a missing one can
// replay a write after a restart.
export function isReadOnlyTool(toolName, toolArgs) {
  if (readOnlyTools.has(toolName)) {
    return true;
  }
  const actions = readOnlyActions.get(toolName);
  return Boolean(actions && typeof toolArgs?.action === "string" && actions.has(toolArgs.action));
}

// The SDK treats a rejected pre-tool hook as "allow", so a stopped checkpoint must deny.
const stoppedDecision = {
  permissionDecision: "deny",
  permissionDecisionReason: "The run stopped before this tool started.",
};

export function createCheckpointer({ save, commit, onFailure, now = () => performance.now() }) {
  let lastSavedAt = now();
  let pending;
  const run = async (signal) => {
    try {
      await save();
    } catch (error) {
      signal.throwIfAborted();
      onFailure("save_failed", error);
      return;
    }
    signal.throwIfAborted();
    // The host records its own commit failures; the tool still runs either way.
    await commit(signal);
  };
  return {
    beforeTool(toolName, toolArgs, signal) {
      if (
        !pending &&
        isReadOnlyTool(toolName, toolArgs) &&
        now() - lastSavedAt < checkpointIntervalMs
      ) {
        return undefined;
      }
      // Hooks of one batch run concurrently; they share one save. Clearing only after this
      // assignment keeps a save that settles synchronously from leaving a stale pending entry.
      if (!pending) {
        const current = run(signal).finally(() => {
          lastSavedAt = now();
          if (pending === current) {
            pending = undefined;
          }
        });
        pending = current;
      }
      return pending.then(
        () => (signal.aborted ? stoppedDecision : undefined),
        () => stoppedDecision,
      );
    },
  };
}
