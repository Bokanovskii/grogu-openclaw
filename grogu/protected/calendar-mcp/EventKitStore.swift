import EventKit
import Foundation

@available(macOS 14.0, *)
struct EventKitStore: CalendarStore {
  private let store = EKEventStore()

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

  func enumerateEvents(
    calendarId: String, window: DateInterval, includeScheduledFields: Bool,
    visit: (CalendarEvent) -> Bool
  ) throws {
    guard let calendar = eventCalendar(id: calendarId) else {
      let state = Self.authorization()
      throw state == .ready ? CalendarState.unavailable : state
    }
    let predicate = store.predicateForEvents(withStart: window.start, end: window.end, calendars: [calendar])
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
          calendarId: id, title: event.title ?? "", start: start, end: end, isAllDay: event.isAllDay
        )
        if includeScheduledFields && id.utf8.elementsEqual(calendarId.utf8) {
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
