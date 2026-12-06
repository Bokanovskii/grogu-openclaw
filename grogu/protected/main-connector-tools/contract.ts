export const MAIN_CONNECTOR_PLUGIN_ID = "alcove-main-connectors";
export const MAIN_CONNECTOR_READ_NOT_RELEASED = "The private connection read was not released.";
export const MAIN_CONNECTOR_RESULT_GUIDANCE =
  'Use only connector results with status "ok" as evidence, and respect the scope and limits of each read. If a needed read returns "unavailable", errors, or has no result, tell the user which connection you could not check. Never infer zero, no matches, or no activity from that read. You can still report results from other successful reads.';

export function isMainConnectorLoopback(baseUrl: string | undefined) {
  return baseUrl !== undefined && /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(baseUrl);
}

export const MAIN_CONNECTOR_TOOL_NAMES = [
  "calendar_list_events",
  "gmail_search_threads",
  "recent_messages",
] as const;
export type MainConnectorToolName = (typeof MAIN_CONNECTOR_TOOL_NAMES)[number];
export const MAIN_CONNECTOR_DESCRIPTIONS = {
  calendar_list_events:
    "Read up to 10 events from the first reviewed calendar over the next 7 days. Call only if useful for the user's request. This takes no arguments; filter the returned events here.",
  gmail_search_threads:
    "Read up to 10 Gmail inbox thread previews from the past 7 days. Call only if useful for the user's request. This takes no arguments; filter the returned subjects and message counts here.",
  recent_messages:
    "Read metadata for up to 10 recent entries from Apple Messages over the past 24 hours: timestamps, incoming or outgoing direction, and whether more rows exist. Call only if useful for the user's request. This takes no arguments and cannot read message text or identify senders.",
} satisfies Record<MainConnectorToolName, string>;
export type MainConnectorReadOutcome =
  | Readonly<{ status: "ok"; text: string }>
  | Readonly<{ status: "unavailable" }>;
export type MainConnectorBindings = Readonly<{
  names: readonly MainConnectorToolName[];
  read: (name: MainConnectorToolName, signal?: AbortSignal) => Promise<MainConnectorReadOutcome>;
  assertReleaseCurrent: (name: MainConnectorToolName) => void;
}>;
