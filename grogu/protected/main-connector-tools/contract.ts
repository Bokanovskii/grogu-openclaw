export const MAIN_CONNECTOR_PLUGIN_ID = "alcove-main-connectors";
export function isMainConnectorLoopback(baseUrl: string | undefined) {
  return baseUrl !== undefined && /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(baseUrl);
}

export const MAIN_CONNECTOR_TOOL_NAMES = [
  "calendar_list_events",
  "gmail_search_threads",
  "recent_messages",
] as const;
export type MainConnectorToolName = (typeof MAIN_CONNECTOR_TOOL_NAMES)[number];
export type MainConnectorBindings = Readonly<{
  names: readonly MainConnectorToolName[];
  read: (name: MainConnectorToolName, signal?: AbortSignal) => Promise<string>;
  assertReleaseCurrent: (name: MainConnectorToolName) => void;
}>;
