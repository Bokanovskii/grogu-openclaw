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
    let wrongFields: [[String: Any]] = [
      ["port": 18789], ["serviceUid": 502], ["admissionDir": "/fixtures/other"],
      ["tls": ["ca": pins["ca"]!, "cert": "/fixtures/runtime.pem", "key": pins["key"]!]],
      ["provider": provider.merging(["mode": "seaglass-messages-only"]) { _, new in new }],
      ["provider": provider.merging(["command": "/fixtures/wrapper"]) { _, new in new }],
      ["provider": provider.merging(["env": ["DYLD_INSERT_LIBRARIES": "/fixtures/extra"]]) { _, new in new }],
    ]
    for fields in wrongFields {
      do {
        _ = try plan(manifest.merging(fields) { _, new in new })
        fatalError("Personal reader accepted an unqualified manifest.")
      } catch ReaderLaunchError.refused {}
    }
    print("personal reader launch contract passed (synthetic)")
  }
}
