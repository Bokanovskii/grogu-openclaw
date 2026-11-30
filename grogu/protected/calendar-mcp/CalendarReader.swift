import CoreFoundation
import Foundation

typealias JSONObject = [String: Any]

enum CalendarState: String, Error {
  case ready
  case notConfigured = "not_configured"
  case denied
  case unavailable
  case calendarNotSelected = "calendar_not_selected"
  case invalidArguments = "invalid_arguments"
}

struct CalendarEntry {
  let id: String
  let title: String

  var json: JSONObject { ["id": id, "title": title] }
}

struct CalendarEvent {
  let calendarId: String
  let title: String
  let start: Date
  let end: Date
  let isAllDay: Bool
}

protocol CalendarStore {
  func calendar(id: String) -> CalendarEntry?
  func enumerateEvents(
    calendarId: String, window: DateInterval, visit: (CalendarEvent) -> Bool
  ) throws
}

struct CalendarReader {
  static let maxDays = 31
  static let defaultLimit = 50
  static let maxLimit = 100

  let selectedIds: [String]
  let authorization: () -> CalendarState
  let makeStore: () -> any CalendarStore
  let timeZone: () -> TimeZone

  private func requireAccess() throws {
    guard !selectedIds.isEmpty, selectedIds.allSatisfy({
      !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }) else {
      throw CalendarState.notConfigured
    }
    let state = authorization()
    guard state == .ready else { throw state }
  }

  func calendars() throws -> [JSONObject] {
    try requireAccess()
    let store = makeStore()
    var seen = Set<Data>()
    let result = try selectedIds.compactMap { id -> JSONObject? in
      guard seen.insert(Data(id.utf8)).inserted else { return nil }
      guard let calendar = store.calendar(id: id), calendar.id.utf8.elementsEqual(id.utf8) else {
        try requireAccess()
        throw CalendarState.unavailable
      }
      return calendar.json
    }
    try requireAccess()
    return result
  }

  func events(_ args: JSONObject) throws -> JSONObject {
    guard Set(args.keys).isSubset(of: ["calendarId", "start", "end", "limit"]),
      let id = args["calendarId"] as? String, !id.isEmpty,
      let start = parseInstant(args["start"]), let end = parseInstant(args["end"]),
      start < end, end.timeIntervalSince(start) <= Double(Self.maxDays) * 86_400
    else { throw CalendarState.invalidArguments }
    let limit: Int
    if let rawLimit = args["limit"] {
      guard let number = rawLimit as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        let count = number as? Int,
        (1...Self.maxLimit).contains(count)
      else { throw CalendarState.invalidArguments }
      limit = count
    } else {
      limit = Self.defaultLimit
    }

    try requireAccess()
    guard selectedIds.contains(where: { $0.utf8.elementsEqual(id.utf8) }) else {
      throw CalendarState.calendarNotSelected
    }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let localDay = ISO8601DateFormatter()
    localDay.formatOptions = [.withFullDate]
    let zone = timeZone()
    localDay.timeZone = zone
    var events: [JSONObject] = []
    var truncated = false
    try makeStore().enumerateEvents(
      calendarId: id, window: DateInterval(start: start, end: end)
    ) { event in
      guard event.calendarId.utf8.elementsEqual(id.utf8),
        event.start < end, event.end >= event.start,
        event.end > start || (event.start == start && event.end == start)
      else { return true }
      guard events.count < limit else {
        truncated = true
        return false
      }
      var row: JSONObject = [
        "calendarId": event.calendarId, "title": event.title,
        "start": formatter.string(from: event.start),
        "end": formatter.string(from: event.end), "isAllDay": event.isAllDay,
      ]
      if event.isAllDay {
        row["startDate"] = localDay.string(from: event.start)
        row["endDateExclusive"] = localDay.string(from: event.end)
        row["timeZone"] = zone.identifier
      }
      events.append(row)
      return true
    }
    try requireAccess()
    return ["events": events, "truncated": truncated]
  }
}

private func parseInstant(_ value: Any?) -> Date? {
  guard let text = value as? String, text.utf8.count <= 35,
    text.range(
      of: #"^[0-9]{4}-(0[1-9]|1[0-2])-([0-2][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,3})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])\z"#,
      options: .regularExpression
    ) != nil
  else { return nil }
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = text.contains(".")
    ? [.withInternetDateTime, .withFractionalSeconds] : [.withInternetDateTime]
  guard let instant = formatter.date(from: text) else { return nil }
  // Foundation accepts some dates that overflow into the next month.
  let suffix = text.suffix(6)
  let offset = text.hasSuffix("Z") ? 0
    : (suffix.first == "-" ? -1 : 1)
      * ((Int(suffix.dropFirst().prefix(2)) ?? 0) * 3600 + (Int(suffix.suffix(2)) ?? 0) * 60)
  formatter.formatOptions = [.withFullDate]
  formatter.timeZone = TimeZone(secondsFromGMT: 0)
  guard formatter.string(from: instant.addingTimeInterval(Double(offset))) == text.prefix(10)
  else { return nil }
  return instant
}
