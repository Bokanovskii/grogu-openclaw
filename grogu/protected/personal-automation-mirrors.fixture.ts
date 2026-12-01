import type { AdmittedGmailMcpOperation } from "./gmail-mcp.js";

export const personalAutomationMirrors = {
  gmail: {
    name: "Synthetic Gmail Inbox",
    expr: "7 * * * *",
    rejectedExpr: "60 * * * *",
    next: "2030-01-15T18:07:00Z",
    operations: {
      search: { tool: "search_threads", query: "in:inbox subject:fixture", pageSize: 1 },
      message: { tool: "get_message", messageId: "message-7" },
      thread: { tool: "get_thread", threadId: "thread-4" },
    } satisfies Record<string, AdmittedGmailMcpOperation["request"]>,
  },
  messages: {
    name: "Synthetic Messages Inbox",
    expr: "0,15,30,45 * * * *",
    rejectedExpr: "0,15,30,45,45 * * * *",
    next: "2030-01-15T17:15:00Z",
    operations: {
      recent: {
        connectionId: "synthetic-seaglass",
        tool: "recent_messages",
        arguments: { chat_id: 1, limit: 1, include_text: false },
      },
      conversation: {
        connectionId: "synthetic-seaglass",
        tool: "get_conversation",
        arguments: { chat_id: 1, limit: 1 },
      },
    },
  },
  dailyPrep: {
    name: "Synthetic Daily Prep",
    expr: "22 * * * *",
    rejectedExpr: "22 * * * 1-5",
    next: "2030-01-15T17:22:00Z",
    operation: {
      connectionId: "synthetic-calendar",
      tool: "calendar_list_events",
      arguments: {
        calendarId: "fixture-calendar",
        start: "2030-01-15T17:00:00Z",
        end: "2030-01-15T18:00:00Z",
        limit: 1,
      },
    },
  },
} as const;
