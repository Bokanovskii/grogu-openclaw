import CoreFoundation
import Foundation

private let listEventsSchema: JSONObject = [
  "type": "object",
  "properties": [
    "calendarId": ["type": "string", "minLength": 1],
    "start": ["type": "string", "format": "date-time"],
    "end": ["type": "string", "format": "date-time"],
    "limit": [
      "type": "integer", "minimum": 1, "maximum": CalendarReader.maxLimit,
      "default": CalendarReader.defaultLimit,
    ],
  ],
  // The all-calendars launch accepts an omitted calendarId; selected launches still require it.
  "required": ["start", "end"],
  "additionalProperties": false,
]

private enum CalendarTool: String {
  case status = "calendar_status"
  case calendars = "calendar_list_calendars"
  case events = "calendar_list_events"
  case scheduledEvents = "calendar_list_scheduled_events_v1"

  var descriptor: JSONObject {
    let description: String
    switch self {
    case .status: description = "Report whether the Apple calendars can be read."
    case .calendars: description = "List the readable Apple calendars."
    case .events, .scheduledEvents:
      description = "Read Apple Calendar events over at most 31 days."
    }
    return [
      "name": rawValue, "description": description,
      "inputSchema": self == .events || self == .scheduledEvents ? listEventsSchema : [
        "type": "object", "properties": JSONObject(), "additionalProperties": false,
      ],
      "annotations": ["readOnlyHint": true],
    ]
  }

  func call(_ args: JSONObject, reader: CalendarReader) throws -> JSONObject {
    do {
      switch self {
      case .status:
        guard args.isEmpty else { throw CalendarState.invalidArguments }
        _ = try reader.calendars()
        return try toolResult(["status": CalendarState.ready.rawValue])
      case .calendars:
        guard args.isEmpty else { throw CalendarState.invalidArguments }
        return try toolResult(["calendars": reader.calendars()])
      case .events:
        return try toolResult(reader.events(args, includeScheduledFields: false))
      case .scheduledEvents:
        return try toolResult(reader.events(args, includeScheduledFields: true), bounded: true)
      }
    } catch let state as CalendarState {
      if self == .status && state != .invalidArguments {
        return try toolResult(["status": state.rawValue])
      }
      return try toolResult(["code": state.rawValue], isError: true)
    }
  }
}

private func jsonLine(_ object: JSONObject) throws -> String {
  String(decoding: try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
    as: UTF8.self)
}

private func toolResult(_ data: JSONObject, isError: Bool = false, bounded: Bool = false) throws -> JSONObject {
  let text = try jsonLine(data)
  guard !bounded || text.utf8.count <= 32 * 1024 else { throw CalendarState.unavailable }
  return [
    "structuredContent": data,
    "content": [["type": "text", "text": text]],
    "isError": isError,
  ]
}

struct CalendarMCP {
  enum Mode: String {
    case foreground
    case scheduled = "apple-calendar-scheduled-v1"

    fileprivate var tools: [CalendarTool] {
      switch self {
      case .foreground: [.status, .calendars, .events]
      case .scheduled: [.scheduledEvents]
      }
    }
  }

  let reader: CalendarReader
  let mode: Mode
  private static let protocolVersions = ["2025-11-25", "2025-06-18"]

  func serve(read: () -> String?, write: (String) -> Void) throws {
    while let line = read() {
      if let reply = try response(to: line) {
        write(try jsonLine(reply))
      }
    }
  }

  private func response(to line: String) throws -> JSONObject? {
    let input: Any
    do {
      input = try JSONSerialization.jsonObject(with: Data(line.utf8), options: [.fragmentsAllowed])
    } catch {
      return failure(-32700, "Parse error")
    }
    guard let request = input as? JSONObject, request["jsonrpc"] as? String == "2.0",
      let method = request["method"] as? String
    else { return failure(-32600, "Invalid Request") }
    guard let id = request["id"] else { return nil }
    guard id is String || (id as? NSNumber).map({
      CFGetTypeID($0) != CFBooleanGetTypeID()
    }) == true else { return failure(-32600, "Invalid Request") }
    let params = request["params"] as? JSONObject
    guard request["params"] == nil || params != nil
    else { return failure(-32602, "Invalid params", id: id) }

    let result: JSONObject
    switch method {
    case "initialize":
      guard let version = params?["protocolVersion"] as? String
      else { return failure(-32602, "Invalid params", id: id) }
      result = [
        "protocolVersion": Self.protocolVersions.contains(version) ? version : Self.protocolVersions[0],
        "capabilities": ["tools": JSONObject()],
        "serverInfo": ["name": "alcove-apple-calendar", "version": "0.1.0"],
      ]
    case "ping":
      result = [:]
    case "tools/list":
      result = ["tools": mode.tools.map(\.descriptor)]
    case "tools/call":
      guard let name = params?["name"] as? String, let tool = CalendarTool(rawValue: name),
        mode.tools.contains(tool),
        params?["arguments"] == nil || params?["arguments"] is JSONObject
      else { return failure(-32602, "Unknown tool or invalid params", id: id) }
      result = try tool.call(params?["arguments"] as? JSONObject ?? [:], reader: reader)
    default:
      return failure(-32601, "Method not found", id: id)
    }
    return ["jsonrpc": "2.0", "id": id, "result": result]
  }

  private func failure(_ code: Int, _ message: String, id: Any = NSNull()) -> JSONObject {
    ["jsonrpc": "2.0", "id": id, "error": ["code": code, "message": message]]
  }
}
