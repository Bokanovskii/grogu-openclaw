import Foundation

if #available(macOS 14.0, *) {
  if CommandLine.arguments.dropFirst().first == "--authorization-status" {
    guard CommandLine.arguments.count == 2,
      Bundle.main.bundleIdentifier == "ai.grogu.calendar-reader",
      ProcessInfo.processInfo.environment["GROGU_CALENDAR_READ_MODE"] == nil,
      let channel = calendarAuthorizationProbeChannel()
    else { exit(1) }
    var status = EventKitStore.authorizationProbeByte()
    guard write(channel.fileDescriptor, &status, 1) == 1 else { exit(1) }
    // Keep this executable alive until the release controller verifies its identity.
    var discard: UInt8 = 0
    _ = read(channel.fileDescriptor, &discard, 1)
    exit(0)
  }
  let mode: CalendarMCP.Mode
  switch ProcessInfo.processInfo.environment["GROGU_CALENDAR_READ_MODE"] {
  case nil: mode = .foreground
  case CalendarMCP.Mode.scheduled.rawValue: mode = .scheduled
  default:
    FileHandle.standardError.write(Data("Invalid Calendar reader mode.\n".utf8))
    exit(1)
  }
  if mode == .foreground, CommandLine.arguments.count == 1,
    Bundle.main.bundleIdentifier == "ai.grogu.calendar-reader"
  {
    MainActor.assumeIsolated {
      CalendarPermission.run()
    }
    exit(0)
  }
  let reader = CalendarReader(
    selectedIds: Array(CommandLine.arguments.dropFirst()),
    authorization: EventKitStore.authorization,
    makeStore: { EventKitStore() },
    timeZone: { NSTimeZone.default }
  )
  try CalendarMCP(reader: reader, mode: mode).serve(read: { readLine() }) { line in
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
  }
} else {
  FileHandle.standardError.write(Data("Calendar MCP requires macOS 14 or later.\n".utf8))
  exit(1)
}
