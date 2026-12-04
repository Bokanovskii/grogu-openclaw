import Darwin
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
    func plan(_ fields: [String: Any], seal: String? = nil) throws -> [String] {
      try readerCommand(
        JSONSerialization.data(withJSONObject: fields),
        tls: pins, node: "/fixtures/node", source: "/fixtures/release", seaglassSeal: seal)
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
    let messages: [String: String] = [
      "mode": "seaglass-native-one-shot-v1",
      "stateDir": "/fixtures/state",
    ]
    let emptySeal = Data(#"{"files":{},"requirements":{}}"#.utf8).base64EncodedString()
    let nativeManifest = manifest.merging(["provider": messages]) { _, new in new }
    try expectRefused { _ = try plan(nativeManifest) }
    try expectRefused { _ = try plan(nativeManifest, seal: emptySeal) }
    for override: [String: Any] in [
      ["command": "/fixtures/unreviewed"],
      ["args": ["extra"]],
      ["env": ["DYLD_INSERT_LIBRARIES": "/fixtures/extra"]],
      ["mode": "seaglass-messages-only"],
    ] {
      try expectRefused {
        let changed = (messages as [String: Any]).merging(override) { _, new in new }
        _ = try plan(manifest.merging(["provider": changed]) { _, new in new }, seal: emptySeal)
      }
    }
    print("personal reader launch contract passed (synthetic)")
    try checkDryReaderTLS()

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
    try checkSeaglassFixture(CommandLine.arguments[2])
  }

  static func checkDryReaderTLS() throws {
    func check(_ role: String, owner: uid_t, mode: mode_t, type: mode_t = S_IFREG, links: nlink_t = 1) throws {
      var info = stat()
      info.st_uid = owner
      info.st_mode = type | mode
      info.st_nlink = links
      let custody = try dryReaderTLSCustody(role)
      try checkTrustedFileMetadata(info, mode: custody.mode, owner: custody.owner)
    }

    try check("key", owner: 501, mode: 0o400)
    try expectRefused { try check("key", owner: 0, mode: 0o400) }
    try expectRefused { try check("key", owner: 502, mode: 0o400) }
    let wrongModes: [mode_t] = [0o000, 0o440, 0o600]
    for mode in wrongModes {
      try expectRefused { try check("key", owner: 501, mode: mode) }
    }
    try expectRefused { try check("key", owner: 501, mode: 0o400, links: 2) }
    try expectRefused { try check("key", owner: 501, mode: 0o400, type: S_IFLNK) }
    try expectRefused { try check("key", owner: 501, mode: 0o400, type: S_IFDIR) }
    for role in ["ca", "cert"] {
      try check(role, owner: 0, mode: 0o644)
      try expectRefused { try check(role, owner: 501, mode: 0o400) }
    }
    try expectRefused { try check("other", owner: 0, mode: 0o644) }
    print("dry reader TLS custody acceptance and refusals passed (synthetic stat)")
  }

  static func checkSeaglassFixture(_ payload: String) throws {
    let seal = try JSONDecoder().decode(SeaglassSeal.self, from: Data(base64Encoded: ReaderPins.seaglassSeal!)!)
    func check(_ input: SeaglassSeal = seal, owner: uid_t = getuid()) throws {
      try checkSeaglassContents(payload, seal: input, owner: owner)
    }
    try check()
    try expectRefused { try check(owner: getuid() + 1) }
    let extensionPath = "lib/python3.13/lib-dynload/_sqlite3.so"
    let code = URL(fileURLWithPath: payload + "/" + extensionPath)
    let bytes = try Data(contentsOf: code)
    try (bytes + Data([0])).write(to: code)
    try expectRefused { try check() }
    try bytes.write(to: code)
    for requirement in [
      #"identifier "fixture._sqlite3.so.extra""#,
      #"identifier "fixture._sqlite3.so" and anchor apple generic and certificate leaf = H"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" and certificate leaf[subject.OU] = "TESTTEAM01" and certificate leaf[subject.CN] = "Apple Development: Synthetic Reader (TESTTEAM01)" and certificate 1 = H"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" and certificate 1[field.1.2.840.113635.100.6.2.1] exists"#,
    ] {
      let pins = seal.requirements.merging([extensionPath: requirement]) { _, new in new }
      try expectRefused { try check(SeaglassSeal(files: seal.files, requirements: pins)) }
    }
    precondition(chmod(code.path, 0o666) == 0)
    try expectRefused { try check() }
    precondition(chmod(code.path, 0o644) == 0)
    let extra = URL(fileURLWithPath: payload + "/deps/extra")
    try Data().write(to: extra)
    try expectRefused { try check() }
    try FileManager.default.removeItem(at: extra)
    let saved = URL(fileURLWithPath: payload).deletingLastPathComponent().appendingPathComponent("saved")
    try FileManager.default.moveItem(at: code, to: saved)
    try FileManager.default.createSymbolicLink(at: code, withDestinationURL: saved)
    try expectRefused { try check() }
    try FileManager.default.removeItem(at: code)
    try FileManager.default.moveItem(at: saved, to: code)
    try check()
    print("sealed Seaglass inventory and strict native signature refusals passed (synthetic)")
  }

  static func expectRefused(_ check: () throws -> Void) throws {
    do {
      try check()
      fatalError("Personal reader accepted an unqualified input.")
    } catch ReaderLaunchError.refused {}
  }
}
