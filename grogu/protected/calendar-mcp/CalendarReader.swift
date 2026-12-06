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
  var calendarName: String? = nil
  let title: String
  let start: Date
  let end: Date
  let isAllDay: Bool
  var scheduledFields: ScheduledCalendarFields? = nil
}

struct ScheduledCalendarFields {
  let location: String?
  let calendarName: String?
  let attendeeCount: Int?
}

protocol CalendarStore {
  func calendar(id: String) -> CalendarEntry?
  func allCalendars() -> [CalendarEntry]
  /// A nil calendar ID enumerates every event calendar.
  func enumerateEvents(
    calendarId: String?, window: DateInterval, includeScheduledFields: Bool,
    visit: (CalendarEvent) -> Bool
  ) throws
}

struct CalendarReader {
  static let maxDays = 31
  static let defaultLimit = 50
  static let maxLimit = 100
  /// The sole launch argument that grants reads across every event calendar.
  static let allCalendarsArgument = "--all-calendars"

  let selectedIds: [String]
  let authorization: () -> CalendarState
  let makeStore: () -> any CalendarStore
  let timeZone: () -> TimeZone

  private var allCalendars: Bool { selectedIds == [Self.allCalendarsArgument] }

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
    if allCalendars {
      let result = store.allCalendars().map(\.json)
      try requireAccess()
      return result
    }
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

  func events(_ args: JSONObject, includeScheduledFields: Bool) throws -> JSONObject {
    guard Set(args.keys).isSubset(of: ["calendarId", "start", "end", "limit"]),
      allCalendars || args["calendarId"] != nil,
      let start = parseInstant(args["start"]), let end = parseInstant(args["end"]),
      start < end, end.timeIntervalSince(start) <= Double(Self.maxDays) * 86_400
    else { throw CalendarState.invalidArguments }
    let id: String?
    if let rawId = args["calendarId"] {
      guard let text = rawId as? String, !text.isEmpty else { throw CalendarState.invalidArguments }
      id = text
    } else {
      id = nil
    }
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
    if let id, !allCalendars, !selectedIds.contains(where: { $0.utf8.elementsEqual(id.utf8) }) {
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
    var invalid = false
    try makeStore().enumerateEvents(
      calendarId: id, window: DateInterval(start: start, end: end),
      includeScheduledFields: includeScheduledFields
    ) { event in
      guard id.map({ event.calendarId.utf8.elementsEqual($0.utf8) }) ?? !event.calendarId.isEmpty,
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
      if allCalendars && !includeScheduledFields {
        // The owner's own calendar names label events, like titles; account names are often emails.
        let name = event.calendarName ?? ""
        row["calendarName"] =
          name.isEmpty || name.utf8.count > 1024
            || name.range(of: #"[\p{Cc}\p{Bidi_Control}]"#, options: .regularExpression) != nil
          ? "Calendar" : name
      }
      if includeScheduledFields {
        let fields = event.scheduledFields
        let texts = [event.title, fields?.location, fields?.calendarName].compactMap { $0 }
        guard texts.allSatisfy(validPrivateText),
          fields?.attendeeCount.map({ (0...9_007_199_254_740_991).contains($0) }) ?? true
        else {
          invalid = true
          return false
        }
        row["location"] = fields?.location
        row["calendarName"] = fields?.calendarName
        row["attendeeCount"] = fields?.attendeeCount
      }
      if event.isAllDay {
        row["startDate"] = localDay.string(from: event.start)
        row["endDateExclusive"] = localDay.string(from: event.end)
        row["timeZone"] = zone.identifier
      }
      events.append(row)
      return true
    }
    try requireAccess()
    if invalid { throw CalendarState.unavailable }
    return ["events": events, "truncated": truncated]
  }

  private func validPrivateText(_ text: String) -> Bool {
    text.utf8.count <= 1024
      && (allCalendars || !selectedIds.contains(where: { text.range(of: $0, options: .literal) != nil }))
      && text.range(
        of: #"[\p{Cc}\p{Bidi_Control}]|//|www\.|(?:\b(?:https?|ftp|mailto|file|data|tel):)|[^\s@]+@[^\s@]+|\b[a-z][a-z0-9+.-]*:[^\s]|(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,63}(?=$|[\s/:?#),;])"#,
        options: [.regularExpression, .caseInsensitive]
      ) == nil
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
