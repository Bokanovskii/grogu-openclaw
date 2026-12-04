import Foundation

@main
struct PersonalReaderLaunchTests {
  static func main() throws {
    let pins = ["ca": "/fixtures/ca.pem", "cert": "/fixtures/reader.pem", "key": "/fixtures/key.pem"]
    let root = "/private/var/db/ai.grogu.personal-reader"
    let command = "/Library/PrivilegedHelperTools/Grogu Calendar Reader.app/Contents/MacOS/ai.grogu.calendar-reader"
    let provider: [String: Any] = ["mode": "apple-calendar", "command": command, "env": [:]]
    let manifest: [String: Any] = [
      "serviceUid": 501, "port": 18792, "admissionDir": root + "/admission",
      "provider": provider, "tls": pins,
    ]
    func plan(_ fields: [String: Any]) throws -> [String] {
      try readerCommand(
        JSONSerialization.data(withJSONObject: fields),
        tls: pins, node: "/fixtures/node", source: "/fixtures/release")
    }
    let args = try plan(manifest)
    precondition(args == [
      "/fixtures/node", "--import", "/fixtures/release/scripts/tsx.mjs",
      "/fixtures/release/grogu/protected/personal-mcp-service-main.ts",
      "--config", root + "/manifest.json",
    ])
    let scheduled = provider.merging(["mode": "apple-calendar-scheduled-v1"]) { _, new in new }
    let scheduledArgs = try plan(manifest.merging(["provider": scheduled]) { _, new in new })
    precondition(scheduledArgs == args)
    let wrongFields: [[String: Any]] = [
      ["port": 18789], ["serviceUid": 502], ["admissionDir": "/fixtures/other"],
      ["tls": ["ca": pins["ca"]!, "cert": "/fixtures/runtime.pem", "key": pins["key"]!]],
      ["provider": provider.merging(["mode": "seaglass-messages-only"]) { _, new in new }],
      ["provider": provider.merging(["command": "/fixtures/wrapper"]) { _, new in new }],
      ["provider": provider.merging(["env": ["DYLD_INSERT_LIBRARIES": "/fixtures/extra"]]) { _, new in new }],
    ]
    for fields in wrongFields {
      try expectRefused {
        _ = try plan(manifest.merging(fields) { _, new in new })
      }
    }
    print("personal reader launch contract passed (synthetic)")

    guard CommandLine.arguments.count > 1 else { return }
    guard let digests = ReaderPins.calendarDigests else {
      fatalError("Local launcher did not embed Calendar digests.")
    }
    let app = CommandLine.arguments[1]
    try checkCalendarSignature(app, requirement: ReaderPins.calendarRequirement, strict: true)
    if CommandLine.arguments.contains("--reject-calendar") {
      try expectRefused { try checkCalendarContents(app, digests: digests) }
      print("re-signed Calendar app rejected against original pins")
      return
    }

    try checkCalendarContents(app, digests: digests)
    for (relative, digest) in digests {
      let file = URL(fileURLWithPath: app + "/" + relative)
      let original = try Data(contentsOf: file)
      try (original + Data([0])).write(to: file)
      try expectRefused { try checkCalendarContents(app, digests: digests) }
      try original.write(to: file)
      let wrong = String(digest.map { $0 == "0" ? "1" : "0" })
      try expectRefused {
        try checkCalendarContents(app, digests: digests.merging([relative: wrong]) { _, new in new })
      }
    }
    let extra = URL(fileURLWithPath: app + "/Contents/extra")
    try Data().write(to: extra)
    try expectRefused { try checkCalendarContents(app, digests: digests) }
    try FileManager.default.removeItem(at: extra)
    try checkCalendarContents(app, digests: digests)
    print("local Calendar signature, exact bundle, and digest refusals passed")
  }

  static func expectRefused(_ check: () throws -> Void) throws {
    do {
      try check()
      fatalError("Personal reader accepted an unqualified input.")
    } catch ReaderLaunchError.refused {}
  }
}
