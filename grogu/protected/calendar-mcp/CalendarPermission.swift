import AppKit
import EventKit

@available(macOS 14.0, *)
@MainActor
enum CalendarPermission {
  static func run() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    DispatchQueue.main.async {
      app.activate()
      let prompt = NSAlert()
      prompt.messageText = "Allow Grogu Calendar Reader to read Calendar?"
      prompt.informativeText = "macOS requires Full Access to read events. Grogu only reads calendars selected during setup and does not change events."
      prompt.addButton(withTitle: "Request Full Access")
      prompt.addButton(withTitle: "Cancel")
      guard prompt.runModal() == .alertFirstButtonReturn else {
        app.terminate(nil)
        return
      }
      Task { @MainActor in
        let store = EKEventStore()
        let granted = (try? await store.requestFullAccessToEvents()) == true
        let result = NSAlert()
        result.messageText = granted ? "Calendar access is on" : "Calendar access is off"
        result.informativeText = granted
          ? "This does not turn on the Grogu connection."
          : "To change access, open System Settings > Privacy & Security > Calendars."
        result.runModal()
        app.terminate(nil)
      }
    }
    app.run()
  }
}
