import Darwin
import EventKit
import Foundation

func calendarAuthorizationProbeChannel() -> FileHandle? {
  let fd = STDIN_FILENO
  var uid: uid_t = 0
  var gid: gid_t = 0
  guard getuid() == 501, geteuid() == 501, getpeereid(fd, &uid, &gid) == 0, uid == 0
  else { return nil }
  var peer = sockaddr_un()
  var length = socklen_t(MemoryLayout<sockaddr_un>.size)
  let connected = withUnsafeMutablePointer(to: &peer) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getpeername(fd, $0, &length) }
  }
  guard connected == 0, peer.sun_family == sa_family_t(AF_UNIX),
    withUnsafeBytes(of: peer.sun_path, { bytes in
      bytes.prefix(while: { $0 != 0 }).elementsEqual(
        "/private/var/db/ai.grogu.calendar-status/result".utf8
      )
    })
  else { return nil }
  return .standardInput
}

@available(macOS 14.0, *)
struct EventKitStore: CalendarStore {
  private let store = EKEventStore()

  static func authorizationProbeByte() -> UInt8 {
    switch EKEventStore.authorizationStatus(for: .event) {
    case .notDetermined: return 0
    case .denied: return 1
    case .fullAccess: return 2
    case .restricted: return 3
    case .writeOnly: return 4
    @unknown default: return 255
    }
  }

  static func authorization() -> CalendarState {
    switch EKEventStore.authorizationStatus(for: .event) {
    case .fullAccess: return .ready
    case .denied, .restricted, .notDetermined, .writeOnly: return .denied
    @unknown default: return .unavailable
    }
  }

  private func eventCalendar(id: String) -> EKCalendar? {
    guard let calendar = store.calendar(withIdentifier: id),
      calendar.calendarIdentifier.utf8.elementsEqual(id.utf8),
      calendar.allowedEntityTypes.contains(.event)
    else { return nil }
    return calendar
  }

  func calendar(id: String) -> CalendarEntry? {
    eventCalendar(id: id).map { CalendarEntry(id: $0.calendarIdentifier, title: $0.title) }
  }

  func allCalendars() -> [CalendarEntry] {
    store.calendars(for: .event).map { CalendarEntry(id: $0.calendarIdentifier, title: $0.title) }
  }

  func enumerateEvents(
    calendarId: String?, window: DateInterval, includeScheduledFields: Bool,
    visit: (CalendarEvent) -> Bool
  ) throws {
    var calendar: EKCalendar?
    if let calendarId {
      guard let selected = eventCalendar(id: calendarId) else {
        let state = Self.authorization()
        throw state == .ready ? CalendarState.unavailable : state
      }
      calendar = selected
    }
    let predicate = store.predicateForEvents(
      withStart: window.start, end: window.end, calendars: calendar.map { [$0] })
    // EventKit's Objective-C callback is synchronous.
    var invalidEvent = false
    withoutActuallyEscaping(visit) { visit in
      store.enumerateEvents(matching: predicate) { event, stop in
        guard let id = event.calendar?.calendarIdentifier,
          let start = event.startDate, let end = event.endDate
        else {
          invalidEvent = true
          stop.pointee = true
          return
        }
        var row = CalendarEvent(
          calendarId: id, calendarName: event.calendar?.title, title: event.title ?? "", start: start,
          end: end, isAllDay: event.isAllDay
        )
        if includeScheduledFields, let calendar, id.utf8.elementsEqual(calendar.calendarIdentifier.utf8) {
          row.scheduledFields = ScheduledCalendarFields(
            location: event.location, calendarName: calendar.title, attendeeCount: event.attendees?.count
          )
        }
        if !visit(row) { stop.pointee = true }
      }
    }
    if invalidEvent { throw CalendarState.unavailable }
  }
}
