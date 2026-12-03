import Foundation

if #available(macOS 14.0, *) {
  if CommandLine.arguments.count == 1,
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
  try CalendarMCP(reader: reader).serve(read: { readLine() }) { line in
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
  }
} else {
  FileHandle.standardError.write(Data("Calendar MCP requires macOS 14 or later.\n".utf8))
  exit(1)
}
