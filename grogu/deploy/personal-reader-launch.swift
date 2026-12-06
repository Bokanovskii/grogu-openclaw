import CryptoKit
import Darwin
import Foundation
import Security

private let root = "/private/var/db/ai.grogu.personal-reader"
private let launcher = "/Library/PrivilegedHelperTools/ai.grogu.personal-reader"
private let calendarApp = "/Library/PrivilegedHelperTools/Grogu Calendar Reader.app"
private let calendar = calendarApp + "/Contents/MacOS/ai.grogu.calendar-reader"
private let calendarStatusSocket = "/private/var/db/ai.grogu.calendar-status/result"
private let seaglassPayload = "/Library/PrivilegedHelperTools/ai.grogu.seaglass-reader/payload"
private let seaglassMode = "seaglass-native-one-shot-v1"
private let seaglassDryRoot = "/private/var/db/ai.grogu.seaglass-dry"
private let seaglassDryEntry = "/Library/PrivilegedHelperTools/ai.grogu.seaglass-dry.mjs"
let seaglassEntry = "bin/ai.grogu.seaglass-reader"

enum ReaderLaunchError: Error {
  case refused
}

struct SeaglassSeal: Decodable {
  let files: [String: String]
  let requirements: [String: String]
}

func readerCommand(
  _ data: Data, tls: [String: String], node: String, source: String, seaglassSeal: String?
) throws -> [String] {
  guard let manifest = try JSONSerialization.jsonObject(with: data) as? [String: Any],
    manifest["serviceUid"] as? Int == 501,
    manifest["port"] as? Int == 18792,
    manifest["admissionDir"] as? String == root + "/admission",
    manifest["tls"] as? [String: String] == tls,
    let provider = manifest["provider"] as? [String: Any],
    let mode = provider["mode"] as? String
  else { throw ReaderLaunchError.refused }
  var command = [
    node, "--import", source + "/scripts/tsx.mjs",
    source + "/grogu/protected/personal-mcp-service-main.ts", "--config", root + "/manifest.json",
  ]
  switch mode {
  case "apple-calendar", "apple-calendar-scheduled-v1":
    guard provider["command"] as? String == calendar,
      let environment = provider["env"] as? [String: String], environment.isEmpty
    else { throw ReaderLaunchError.refused }
  case seaglassMode:
    guard Set(provider.keys) == ["mode", "stateDir"], provider["stateDir"] is String
    else { throw ReaderLaunchError.refused }
    try checkInstalledSeaglass(seaglassSeal)
    command.append("--" + seaglassMode)
  default:
    throw ReaderLaunchError.refused
  }
  return command
}

private func checkInstalledSeaglass(_ encoded: String?) throws {
  guard let encoded, let data = Data(base64Encoded: encoded)
  else { throw ReaderLaunchError.refused }
  let seal = try JSONDecoder().decode(SeaglassSeal.self, from: data)
  guard seal.files[seaglassEntry] != nil, seal.requirements[seaglassEntry] != nil
  else { throw ReaderLaunchError.refused }
  try checkTrustedParents(seaglassPayload, noACL: true)
  try checkSeaglassContents(seaglassPayload, seal: seal, owner: 0)
}

private func requireNoACL(_ acl: acl_t?) throws {
  guard let acl else {
    guard errno == ENOENT else { throw ReaderLaunchError.refused }
    return
  }
  defer { acl_free(UnsafeMutableRawPointer(acl)) }
  var entry: acl_entry_t?
  guard acl_get_entry(acl, Int32(ACL_FIRST_ENTRY.rawValue), &entry) == 0
  else { throw ReaderLaunchError.refused }
}

private func checkTrustedParents(_ path: String, noACL: Bool) throws {
  var parent = (path as NSString).deletingLastPathComponent
  while true {
    var info = stat()
    guard lstat(parent, &info) == 0, info.st_uid == 0, info.st_mode & S_IFMT == S_IFDIR,
      info.st_mode & 0o022 == 0
    else { throw ReaderLaunchError.refused }
    if noACL { try requireNoACL(acl_get_link_np(parent, ACL_TYPE_EXTENDED)) }
    if parent == "/" { break }
    parent = (parent as NSString).deletingLastPathComponent
  }
}

private func trustedFile(
  _ path: String, mode: mode_t? = nil, noACL: Bool = false, owner: uid_t = 0
) throws -> FileHandle {
  try checkTrustedParents(path, noACL: noACL)
  return try openTrustedFile(path, mode: mode, noACL: noACL, owner: owner)
}

private func openTrustedFile(_ path: String, mode: mode_t?, noACL: Bool, owner: uid_t) throws -> FileHandle {
  let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
  guard fd >= 0 else { throw ReaderLaunchError.refused }
  let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
  var info = stat()
  guard fstat(fd, &info) == 0 else { throw ReaderLaunchError.refused }
  try checkTrustedFileMetadata(info, mode: mode, owner: owner)
  if noACL { try requireNoACL(acl_get_fd_np(fd, ACL_TYPE_EXTENDED)) }
  return handle
}

func checkTrustedFileMetadata(_ info: stat, mode: mode_t?, owner: uid_t) throws {
  guard info.st_uid == owner, info.st_mode & S_IFMT == S_IFREG,
    info.st_nlink == 1, info.st_mode & 0o7022 == 0, mode == nil || info.st_mode & 0o7777 == mode
  else { throw ReaderLaunchError.refused }
}

func dryReaderTLSCustody(_ role: String) throws -> (owner: uid_t, mode: mode_t?) {
  switch role {
  case "ca", "cert": return (0, nil)
  case "key": return (501, 0o400)
  default: throw ReaderLaunchError.refused
  }
}

private func checkDigest(_ handle: FileHandle, _ expected: String) throws {
  var digest = SHA256()
  while let bytes = try handle.read(upToCount: 128 * 1024), !bytes.isEmpty {
    digest.update(data: bytes)
  }
  guard digest.finalize().map({ String(format: "%02x", $0) }).joined() == expected
  else { throw ReaderLaunchError.refused }
}

func checkCalendarContents(_ app: String, digests: [String: String]) throws {
  let contents = app + "/Contents"
  for (directory, names) in [
    (app, ["Contents"]),
    (contents, ["Info.plist", "MacOS", "_CodeSignature"]),
    (contents + "/MacOS", ["ai.grogu.calendar-reader"]),
    (contents + "/_CodeSignature", ["CodeResources"]),
  ] {
    guard Set(try FileManager.default.contentsOfDirectory(atPath: directory)) == Set(names)
    else { throw ReaderLaunchError.refused }
  }
  for (relative, digest) in digests {
    try checkDigest(FileHandle(forReadingFrom: URL(fileURLWithPath: app + "/" + relative)), digest)
  }
}

func checkCalendarSignature(_ app: String, requirement expected: String, strict: Bool) throws {
  let flags = kSecCSCheckAllArchitectures | (strict ? kSecCSStrictValidate : 0)
  _ = try checkCodeSignature(app, requirement: expected, flags: flags)
}

private func checkInstalledCalendar(statusOnly: Bool) throws {
  let local = ReaderPins.calendarDigests != nil
  if let digests = ReaderPins.calendarDigests {
    for relative in digests.keys {
      _ = try trustedFile(calendarApp + "/" + relative, noACL: true)
    }
    try checkCalendarContents(calendarApp, digests: digests)
  } else {
    _ = try trustedFile(calendar, noACL: statusOnly)
    _ = try trustedFile(calendarApp + "/Contents/Info.plist", noACL: statusOnly)
    if statusOnly {
      _ = try trustedFile(calendarApp + "/Contents/_CodeSignature/CodeResources", noACL: true)
    }
  }
  try checkCalendarSignature(calendarApp, requirement: ReaderPins.calendarRequirement,
    strict: local || statusOnly)
  if statusOnly {
    guard Bundle(path: calendarApp)?.executableURL?.path == calendar else {
      throw ReaderLaunchError.refused
    }
  }
}

private func launchCalendarStatus() throws -> Never {
  _ = try trustedFile(launcher, mode: 0o755, noACL: true)
  try checkInstalledCalendar(statusOnly: true)
  try checkTrustedParents(calendarStatusSocket, noACL: true)
  var address = sockaddr_un()
  let length = socklen_t(MemoryLayout<sockaddr_un>.size)
  address.sun_len = UInt8(length)
  address.sun_family = sa_family_t(AF_UNIX)
  let path = calendarStatusSocket.utf8CString
  guard path.count <= MemoryLayout.size(ofValue: address.sun_path) else {
    throw ReaderLaunchError.refused
  }
  withUnsafeMutableBytes(of: &address.sun_path) { storage in
    path.withUnsafeBytes { storage.copyBytes(from: $0) }
  }
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd > STDERR_FILENO else { throw ReaderLaunchError.refused }
  defer { close(fd) }
  var timeout = timeval(tv_sec: 15, tv_usec: 0)
  let connected = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      connect(fd, $0, length)
    }
  }
  guard connected == 0,
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0,
    dup2(fd, STDIN_FILENO) == STDIN_FILENO,
    fcntl(fd, F_SETFD, FD_CLOEXEC) == 0
  else { throw ReaderLaunchError.refused }
  try execute([calendar, "--authorization-status"])
}

private func checkCodeSignature(_ path: String, requirement expected: String, flags: UInt32) throws -> SecStaticCode {
  var code: SecStaticCode?
  var requirement: SecRequirement?
  guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code)
      == errSecSuccess, let code,
    SecRequirementCreateWithString(expected as CFString, [], &requirement)
      == errSecSuccess, let requirement,
    SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: flags), requirement)
      == errSecSuccess
  else { throw ReaderLaunchError.refused }
  return code
}

func checkSeaglassContents(_ payload: String, seal: SeaglassSeal, owner: uid_t) throws {
  var inventory: [String: Set<String>] = [:]
  for path in seal.files.keys {
    let parts = path.split(separator: "/")
    for index in parts.indices {
      inventory[parts.prefix(index).joined(separator: "/"), default: []].insert(String(parts[index]))
    }
  }
  func checkDirectory(_ relative: String) throws {
    let directory = relative.isEmpty ? payload : payload + "/" + relative
    var info = stat()
    guard lstat(directory, &info) == 0, info.st_uid == owner,
      info.st_mode & S_IFMT == S_IFDIR, info.st_mode & 0o7777 == 0o755
    else { throw ReaderLaunchError.refused }
    try requireNoACL(acl_get_link_np(directory, ACL_TYPE_EXTENDED))
    guard let expected = inventory[relative],
      Set(try FileManager.default.contentsOfDirectory(atPath: directory)) == expected
    else { throw ReaderLaunchError.refused }
    for name in expected {
      let path = relative.isEmpty ? name : relative + "/" + name
      if let digest = seal.files[path] {
        let mode: mode_t = path == seaglassEntry ? 0o755 : 0o644
        try checkDigest(openTrustedFile(payload + "/" + path, mode: mode, noACL: true, owner: owner), digest)
      } else {
        try checkDirectory(path)
      }
    }
  }
  try checkDirectory("")
  for (relative, requirement) in seal.requirements {
    let flags = kSecCSCheckAllArchitectures | kSecCSStrictValidate | SecCSFlags.considerExpiration.rawValue
    let code = try checkCodeSignature(payload + "/" + relative, requirement: requirement, flags: flags)
    if relative == seaglassEntry {
      var info: CFDictionary?
      guard SecCodeCopySigningInformation(code, [], &info) == errSecSuccess,
        let fields = info as? [String: Any],
        let flags = fields[kSecCodeInfoFlags as String] as? UInt32,
        flags & SecCodeSignatureFlags.runtime.rawValue != 0,
        fields[kSecCodeInfoEntitlements as String] == nil,
        fields[kSecCodeInfoEntitlementsDict as String] == nil
      else { throw ReaderLaunchError.refused }
    }
  }
}

func launchPersonalReader() throws {
  var console = stat()
  let arguments = Array(CommandLine.arguments.dropFirst())
  let dry = arguments == ["--seaglass-dry"]
  let calendarStatus = arguments == ["--calendar-authorization-status"]
  guard (arguments.isEmpty || dry || calendarStatus), getuid() == 501, geteuid() == 501,
    stat("/dev/console", &console) == 0, console.st_uid == 501,
    chdir("/") == 0
  else { throw ReaderLaunchError.refused }
  if calendarStatus {
    try launchCalendarStatus()
  }
  if dry {
    let pins = try trustedFile(seaglassDryRoot + "/reader-tls.json", mode: 0o644, noACL: true)
    guard let digest = ReaderPins.seaglassDryDigest,
      let data = try pins.read(upToCount: 4097), data.count <= 4096,
      try JSONDecoder().decode([String: String].self, from: data) == ReaderPins.tls
    else { throw ReaderLaunchError.refused }
    try checkInstalledSeaglass(ReaderPins.seaglassSeal)
    _ = try trustedFile(launcher, mode: 0o755, noACL: true)
    try checkDigest(trustedFile(ReaderPins.node, noACL: true), ReaderPins.nodeDigest)
    try checkDigest(trustedFile(seaglassDryEntry, mode: 0o644, noACL: true), digest)
    for (role, path) in ReaderPins.tls {
      let custody = try dryReaderTLSCustody(role)
      _ = try trustedFile(path, mode: custody.mode, noACL: true, owner: custody.owner)
    }
    try execute([ReaderPins.node, seaglassDryEntry, "reader"])
  }
  let manifest = try trustedFile(root + "/manifest.json", mode: 0o644)
  guard let data = try manifest.read(upToCount: 64 * 1024 + 1), data.count <= 64 * 1024
  else { throw ReaderLaunchError.refused }
  let command = try readerCommand(
    data, tls: ReaderPins.tls, node: ReaderPins.node, source: ReaderPins.source,
    seaglassSeal: ReaderPins.seaglassSeal)
  let sealedLaunch = command.last == "--" + seaglassMode
  let local = ReaderPins.calendarDigests != nil
  for (path, digest) in [
    (command[0], ReaderPins.nodeDigest),
    (command[2], ReaderPins.loaderDigest),
    (command[3], ReaderPins.entryDigest),
  ] {
    try checkDigest(trustedFile(path, noACL: local || sealedLaunch), digest)
  }
  if sealedLaunch || local {
    _ = try trustedFile(launcher, mode: 0o755, noACL: true)
  }
  if !sealedLaunch {
    try checkInstalledCalendar(statusOnly: false)
  }
  try execute(command)
}

private func execute(_ command: [String]) throws -> Never {
  let argv = command.map { strdup($0) }
  defer { argv.forEach { free($0) } }
  guard argv.allSatisfy({ $0 != nil }) else { throw ReaderLaunchError.refused }
  var arguments = argv + [nil]
  var environment: [UnsafeMutablePointer<CChar>?] = [nil]
  execve(command[0], &arguments, &environment)
  throw ReaderLaunchError.refused
}
