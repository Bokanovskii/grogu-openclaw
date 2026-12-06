import Foundation

private final class Fixture: CalendarStore {
  var auth = CalendarState.ready
  var storeOpens = 0
  var lookups: [String] = []
  var reads: [(String?, DateInterval)] = []
  var scheduledReads: [Bool] = []
  var visited = 0
  var records: [CalendarEvent] = []
  var readFailure: CalendarState?
  var revokeDuringRead = false

  func server(_ ids: [String] = ["selected-a"], mode: CalendarMCP.Mode = .foreground) -> CalendarMCP {
    CalendarMCP(reader: CalendarReader(
      selectedIds: ids,
      authorization: { self.auth },
      makeStore: { self.storeOpens += 1; return self },
      timeZone: { TimeZone(identifier: "America/Los_Angeles")! }
    ), mode: mode)
  }

  func calendar(id: String) -> CalendarEntry? {
    lookups.append(id)
    guard ["selected-a", "selected-b", "excluded"].contains(id) else { return nil }
    return CalendarEntry(id: id, title: "Same name")
  }

  func allCalendars() -> [CalendarEntry] {
    [CalendarEntry(id: "selected-a", title: "Home"), CalendarEntry(id: "excluded", title: "Work")]
  }

  func enumerateEvents(
    calendarId: String?, window: DateInterval, includeScheduledFields: Bool,
    visit: (CalendarEvent) -> Bool
  ) throws {
    reads.append((calendarId, window))
    scheduledReads.append(includeScheduledFields)
    if let readFailure { throw readFailure }
    for event in records {
      visited += 1
      if !visit(event) { break }
    }
    if revokeDuringRead { auth = .denied }
  }
}

private func request(_ id: Int?, _ method: String, _ params: JSONObject = [:]) throws -> String {
  var message: JSONObject = ["jsonrpc": "2.0", "method": method, "params": params]
  if let id { message["id"] = id }
  return String(decoding: try JSONSerialization.data(withJSONObject: message), as: UTF8.self)
}

private func call(_ id: Int, _ name: String, _ args: JSONObject = [:]) throws -> String {
  try request(id, "tools/call", ["name": name, "arguments": args])
}

private func exchange(_ server: CalendarMCP, _ lines: [String]) throws -> [JSONObject] {
  var inputs = lines.makeIterator()
  var outputs: [String] = []
  try server.serve(read: { inputs.next() }, write: { outputs.append($0) })
  return try outputs.map { try JSONSerialization.jsonObject(with: Data($0.utf8)) as! JSONObject }
}

private func toolData(_ response: JSONObject, isError: Bool = false) throws -> JSONObject {
  let result = response["result"] as! JSONObject
  precondition(result["isError"] as? Bool == isError)
  let data = result["structuredContent"] as! JSONObject
  let text = (result["content"] as! [[String: String]])[0]["text"]!
  let decoded = try JSONSerialization.jsonObject(with: Data(text.utf8)) as! JSONObject
  precondition(NSDictionary(dictionary: data) == NSDictionary(dictionary: decoded))
  return data
}

private let window: JSONObject = [
  "calendarId": "selected-a",
  "start": "2026-03-08T00:00:00-08:00",
  "end": "2026-03-10T07:00:00Z",
]

private func changed(_ args: JSONObject, _ key: String, _ value: Any) -> JSONObject {
  var args = args
  args[key] = value
  return args
}

private func instant(_ text: String) -> Date {
  ISO8601DateFormatter().date(from: text)!
}

private func event(_ id: String, _ title: String, _ start: String, _ end: String,
                   allDay: Bool = false) -> CalendarEvent {
  CalendarEvent(calendarId: id, title: title, start: instant(start), end: instant(end),
                isAllDay: allDay)
}

@main
enum CalendarMCPTests {
  static func main() throws {
    try discoveryAndSelection()
    try refusals()
    try eventBoundaries()
    try eventLimits()
    try scheduledProjection()
    try brokerPolicyAgreement()
    try allCalendars()
    print("Calendar MCP synthetic tests passed.")
  }

  private static func allCalendars() throws {
    let fixture = Fixture()
    var home = event("selected-a", "Planning", "2026-03-08T18:00:00Z", "2026-03-08T19:00:00Z")
    home.calendarName = "Home"
    var work = event("excluded", "Review", "2026-03-09T18:00:00Z", "2026-03-09T19:00:00Z")
    work.calendarName = "owner@example.invalid"
    fixture.records = [home, work]
    var anyCalendar = window
    anyCalendar.removeValue(forKey: "calendarId")
    let all = fixture.server(["--all-calendars"])
    let replies = try exchange(all, [
      call(1, "calendar_list_calendars"),
      call(2, "calendar_list_events", anyCalendar),
      call(3, "calendar_list_events", changed(window, "calendarId", "excluded")),
    ])
    let calendars = try toolData(replies[0])["calendars"] as! [JSONObject]
    precondition(calendars.compactMap { $0["title"] as? String } == ["Home", "Work"])
    let events = try toolData(replies[1])["events"] as! [JSONObject]
    precondition(events.compactMap { $0["calendarName"] as? String } == ["Home", "owner@example.invalid"])
    precondition(fixture.reads[0].0 == nil && fixture.reads[1].0 == "excluded")
    let one = try toolData(replies[2])["events"] as! [JSONObject]
    precondition(one.count == 1)
    var unnamed = home
    unnamed.calendarName = nil
    fixture.records = [unnamed]
    let selectedOnly = try exchange(fixture.server(), [call(4, "calendar_list_events", anyCalendar)])
    let refused = try toolData(selectedOnly[0], isError: true)
    precondition(refused["code"] as? String == "invalid_arguments")
    let missing = try exchange(all, [call(5, "calendar_list_events", anyCalendar)])
    let unlabeled = try toolData(missing[0])["events"] as! [JSONObject]
    precondition(unlabeled.compactMap { $0["calendarName"] as? String } == ["Calendar"])
  }

  private static func scheduledProjection() throws {
    let fixture = Fixture()
    let tool = "calendar_list_scheduled_events_v1"
    let bare = event("selected-a", "Planning", "2026-03-08T18:00:00Z", "2026-03-08T19:00:00Z")
    var present = bare
    present.scheduledFields = .init(location: "Room 5", calendarName: "Project calendar", attendeeCount: 0)
    var counted = bare
    counted.scheduledFields = .init(location: nil, calendarName: nil, attendeeCount: 3)
    var wrong = event("excluded", "Other calendar", "2026-03-08T18:00:00Z", "2026-03-08T19:00:00Z")
    wrong.scheduledFields = .init(location: "private@example.invalid", calendarName: nil, attendeeCount: 9)
    let scheduled = fixture.server(mode: .scheduled)
    fixture.records = [wrong, bare, present, counted]
    let foreground = try exchange(fixture.server(), [
      call(1, tool, window),
      call(2, "calendar_list_events", window),
    ])
    precondition(foreground[0]["error"] is JSONObject)
    let legacy = try toolData(foreground[1])
    let rows = legacy["events"] as! [JSONObject]
    let legacyRow = #"{"calendarId":"selected-a","end":"2026-03-08T19:00:00.000Z","isAllDay":false,"start":"2026-03-08T18:00:00.000Z","title":"Planning"}"#
    let legacyText = (foreground[1]["result"] as! JSONObject)["content"] as! [[String: String]]
    precondition(legacyText[0]["text"] == #"{"events":["# + [legacyRow, legacyRow, legacyRow]
      .joined(separator: ",") + #"],"truncated":false}"#)
    let replies = try exchange(scheduled, [
      request(1, "tools/list"),
      call(2, "calendar_list_events", window),
      call(3, tool, changed(window, "limit", false)),
      call(4, tool, changed(window, "calendarId", "excluded")),
      call(5, tool, window),
    ])
    let catalog = (replies[0]["result"] as! JSONObject)["tools"] as! [JSONObject]
    precondition(catalog.compactMap { $0["name"] as? String } == [tool])
    precondition(replies[1]["error"] is JSONObject)
    let malformed = try toolData(replies[2], isError: true)
    let excluded = try toolData(replies[3], isError: true)
    precondition(malformed["code"] as? String == "invalid_arguments")
    precondition(excluded["code"] as? String == "calendar_not_selected")
    let privateResult = try toolData(replies[4])
    let scheduledRows = privateResult["events"] as! [JSONObject]
    precondition(fixture.scheduledReads == [false, true])
    precondition(scheduledRows.count == 3)
    precondition(NSDictionary(dictionary: scheduledRows[0]) == NSDictionary(dictionary: rows[0]))
    precondition(Set(scheduledRows[1].keys).subtracting(rows[1].keys) == [
      "location", "calendarName", "attendeeCount",
    ])
    precondition(scheduledRows[1]["location"] as? String == "Room 5")
    precondition(scheduledRows[1]["calendarName"] as? String == "Project calendar")
    precondition(scheduledRows[1]["attendeeCount"] as? Int == 0)
    precondition(scheduledRows[2]["attendeeCount"] as? Int == 3)

    for location in ["example.invalid/path", "example@invalid", "Room\u{202e}", "selected-a",
                     String(repeating: "é", count: 513)] {
      present.scheduledFields = .init(location: location, calendarName: nil, attendeeCount: nil)
      fixture.records = [present]
      let data = try toolData(exchange(scheduled, [call(6, tool, window)])[0], isError: true)
      precondition(data["code"] as? String == "unavailable")
    }
    present.scheduledFields = .init(location: String(repeating: "x", count: 1024),
                                   calendarName: nil, attendeeCount: nil)
    fixture.records = Array(repeating: present, count: 40)
    let oversized = try toolData(exchange(scheduled, [call(7, tool, window)])[0], isError: true)
    precondition(oversized["code"] as? String == "unavailable")
  }

  private static func brokerPolicyAgreement() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("CalendarPolicyCases.json")
    let cases = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [[Any]]
    let fixture = Fixture()
    let replies = try exchange(fixture.server(), cases.enumerated().map { index, row in
      try call(index + 1, row[0] as! String, row[1] as! JSONObject)
    })
    precondition(replies.count == cases.count)
    for (index, pair) in zip(cases, replies).enumerated() {
      let (row, reply) = pair
      let result = reply["result"] as? JSONObject
      precondition((result?["isError"] as? Bool == false) == (row[2] as! Bool),
                   "Calendar policy fixture \(index + 1) disagrees with native tool.")
    }
  }

  private static func discoveryAndSelection() throws {
    let fixture = Fixture()
    let replies = try exchange(fixture.server(["selected-b", "selected-a", "selected-b"]), [
      request(1, "initialize", ["protocolVersion": "2025-11-25"]),
      request(nil, "notifications/initialized"),
      request(2, "tools/list"),
      request(3, "resources/list"),
      request(4, "prompts/list"),
      call(5, "calendar_delete_event"),
      call(6, "calendar_list_calendars"),
    ])
    precondition(replies.compactMap { $0["id"] as? Int } == Array(1...6))
    let handshake = replies[0]["result"] as! JSONObject
    precondition(handshake["protocolVersion"] as? String == "2025-11-25")
    precondition(Set((handshake["capabilities"] as! JSONObject).keys) == ["tools"])
    let discovery = replies[1]["result"] as! JSONObject
    let tools = discovery["tools"] as! [JSONObject]
    precondition(tools.map { $0["name"] as! String } == [
      "calendar_status", "calendar_list_calendars", "calendar_list_events",
    ])
    precondition(replies[2...4].allSatisfy { $0["error"] is JSONObject })
    let data = try toolData(replies[5])
    let calendars = data["calendars"] as! [[String: String]]
    precondition(calendars == [
      ["id": "selected-b", "title": "Same name"], ["id": "selected-a", "title": "Same name"],
    ])
    precondition(fixture.lookups == ["selected-b", "selected-a"])
  }

  private static func refusals() throws {
    let fixture = Fixture()
    let reads = try [call(1, "calendar_status"), call(2, "calendar_list_calendars"),
      call(3, "calendar_list_events", window)]
    for ids in [[], ["selected-a", " \t"]] {
      let replies = try exchange(fixture.server(ids), reads)
      let status = try toolData(replies[0])
      precondition(status["status"] as? String == "not_configured")
      for reply in replies.dropFirst() {
        let data = try toolData(reply, isError: true)
        precondition(data["code"] as? String == "not_configured")
      }
    }
    for state: CalendarState in [.denied, .unavailable] {
      fixture.auth = state
      let replies = try exchange(fixture.server(), reads)
      let status = try toolData(replies[0])
      precondition(status["status"] as? String == state.rawValue)
      for reply in replies.dropFirst() {
        let data = try toolData(reply, isError: true)
        precondition(data["code"] as? String == state.rawValue)
      }
    }
    precondition(fixture.storeOpens == 0)
    fixture.auth = .ready
    let deniedCalls = try exchange(fixture.server(), [
      call(4, "calendar_list_events", changed(window, "calendarId", "Same name")),
      call(5, "calendar_list_events", changed(window, "calendarId", "excluded")),
      call(6, "calendar_list_events", changed(window, "end", "2026-04-08T08:00:01Z")),
      call(7, "calendar_list_events", changed(window, "end", "2026-03-08T08:00:00Z")),
      call(8, "calendar_list_events", changed(window, "start", "2026-02-30T00:00:00Z")),
      call(9, "calendar_list_events", changed(window, "limit", 101)),
      call(10, "calendar_list_events", changed(window, "limit", true)),
      call(11, "calendar_list_events", changed(window, "limit", 1.5)),
    ])
    for (index, reply) in deniedCalls.enumerated() {
      let data = try toolData(reply, isError: true)
      precondition(data["code"] as? String == (index < 2 ? "calendar_not_selected" : "invalid_arguments"))
    }
    precondition(fixture.storeOpens == 0)
    let stale = try exchange(fixture.server(["missing"]), reads)
    let status = try toolData(stale[0])
    precondition(status["status"] as? String == "unavailable")
    let unavailable = try toolData(stale[1], isError: true)
    precondition(unavailable["code"] as? String == "unavailable")
    precondition(fixture.reads.isEmpty)
    fixture.readFailure = .unavailable
    let failed = try exchange(fixture.server(), [call(12, "calendar_list_events", window)])
    let failure = try toolData(failed[0], isError: true)
    precondition(failure["code"] as? String == "unavailable")
    precondition(fixture.reads.map { $0.0 } == ["selected-a"])
  }

  private static func eventBoundaries() throws {
    let fixture = Fixture()
    fixture.records = [
      event("excluded", "Do not return", "2026-03-08T08:00:00Z", "2026-03-08T09:00:00Z"),
      event("selected-a", "Ends at start", "2026-03-08T07:00:00Z", "2026-03-08T08:00:00Z"),
      event("selected-a", "Starts at end", "2026-03-10T07:00:00Z", "2026-03-10T08:00:00Z"),
      event("selected-a", "All day", "2026-03-08T08:00:00Z", "2026-03-09T07:00:00Z", allDay: true),
      event("selected-a", "Daily", "2026-03-08T18:00:00Z", "2026-03-08T19:00:00Z"),
      event("selected-a", "Daily", "2026-03-09T18:00:00Z", "2026-03-09T19:00:00Z"),
    ]
    let replies = try exchange(fixture.server(), [
      call(1, "calendar_list_events", changed(window, "limit", 1)),
      call(2, "calendar_list_events", window),
      call(3, "calendar_list_events", changed(window, "end", "2026-04-08T08:00:00Z")),
    ])
    precondition(fixture.reads.count == 3 && fixture.reads.allSatisfy { $0.0 == "selected-a" })
    precondition(fixture.reads[0].1.start == instant("2026-03-08T08:00:00Z"))
    precondition(fixture.reads[0].1.end == instant("2026-03-10T07:00:00Z"))
    precondition(fixture.reads[2].1.duration == 31 * 86_400)
    precondition(fixture.visited == 5 + 6 + 6)
    let limited = try toolData(replies[0])
    precondition(limited["truncated"] as? Bool == true)
    precondition((limited["events"] as! [JSONObject]).count == 1)
    let complete = try toolData(replies[1])
    precondition(complete["truncated"] as? Bool == false)
    let events = complete["events"] as! [JSONObject]
    precondition(events.compactMap { $0["title"] as? String } == ["All day", "Daily", "Daily"])
    precondition(events[0]["isAllDay"] as? Bool == true)
    precondition(events[0]["startDate"] as? String == "2026-03-08")
    precondition(events[0]["endDateExclusive"] as? String == "2026-03-09")
    precondition(events[0]["timeZone"] as? String == "America/Los_Angeles")
    precondition(events[1]["start"] as? String == "2026-03-08T18:00:00.000Z")
    precondition(events[2]["start"] as? String == "2026-03-09T18:00:00.000Z")
    fixture.revokeDuringRead = true
    let revoked = try exchange(fixture.server(), [call(4, "calendar_list_events", window)])
    let data = try toolData(revoked[0], isError: true)
    precondition(data.keys.count == 1 && data["code"] as? String == "denied")
  }

  private static func eventLimits() throws {
    let fixture = Fixture()
    fixture.records = Array(repeating: event(
      "selected-a", "Crosses start", "2026-03-08T07:30:00Z", "2026-03-08T08:30:00Z"
    ), count: 101)
    let replies = try exchange(fixture.server(), [
      call(1, "calendar_list_events", window),
      call(2, "calendar_list_events", changed(window, "limit", 100)),
    ])
    for (reply, count) in zip(replies, [50, 100]) {
      let data = try toolData(reply)
      precondition((data["events"] as! [JSONObject]).count == count)
      precondition(data["truncated"] as? Bool == true)
    }
    precondition(fixture.visited == 51 + 101)
  }
}
