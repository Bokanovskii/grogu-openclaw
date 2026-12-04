import CryptoKit
import Darwin
import Foundation
import Security

private let root = "/private/var/db/ai.grogu.personal-reader"
private let launcher = "/Library/PrivilegedHelperTools/ai.grogu.personal-reader"
private let calendarApp = "/Library/PrivilegedHelperTools/Grogu Calendar Reader.app"
private let calendar = calendarApp + "/Contents/MacOS/ai.grogu.calendar-reader"

enum ReaderLaunchError: Error {
  case refused
}

func readerCommand(_ data: Data, tls: [String: String], node: String, source: String) throws -> [String] {
  guard let manifest = try JSONSerialization.jsonObject(with: data) as? [String: Any],
    manifest["serviceUid"] as? Int == 501,
    manifest["port"] as? Int == 18792,
    manifest["admissionDir"] as? String == root + "/admission",
    manifest["tls"] as? [String: String] == tls,
    let provider = manifest["provider"] as? [String: Any],
    let mode = provider["mode"] as? String,
    ["apple-calendar", "apple-calendar-scheduled-v1"].contains(mode),
    provider["command"] as? String == calendar,
    let environment = provider["env"] as? [String: String], environment.isEmpty
  else { throw ReaderLaunchError.refused }
  return [
    node, "--import", source + "/scripts/tsx.mjs",
    source + "/grogu/protected/personal-mcp-service-main.ts", "--config", root + "/manifest.json",
  ]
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

private func trustedFile(_ path: String, mode: mode_t? = nil, noACL: Bool = false) throws -> FileHandle {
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
  let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
  guard fd >= 0 else { throw ReaderLaunchError.refused }
  let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
  var info = stat()
  guard fstat(fd, &info) == 0, info.st_uid == 0, info.st_mode & S_IFMT == S_IFREG,
    info.st_nlink == 1, info.st_mode & 0o7022 == 0, mode == nil || info.st_mode & 0o7777 == mode
  else { throw ReaderLaunchError.refused }
  if noACL { try requireNoACL(acl_get_fd_np(fd, ACL_TYPE_EXTENDED)) }
  return handle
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
  var code: SecStaticCode?
  var requirement: SecRequirement?
  let flags = kSecCSCheckAllArchitectures | (strict ? kSecCSStrictValidate : 0)
  guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: app) as CFURL, [], &code)
      == errSecSuccess, let code,
    SecRequirementCreateWithString(expected as CFString, [], &requirement)
      == errSecSuccess, let requirement,
    SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: flags), requirement)
      == errSecSuccess
  else { throw ReaderLaunchError.refused }
}

func launchPersonalReader() throws {
  var console = stat()
  guard CommandLine.arguments.count == 1, getuid() == 501, geteuid() == 501,
    stat("/dev/console", &console) == 0, console.st_uid == 501,
    chdir("/") == 0
  else { throw ReaderLaunchError.refused }
  let manifest = try trustedFile(root + "/manifest.json", mode: 0o644)
  guard let data = try manifest.read(upToCount: 64 * 1024 + 1), data.count <= 64 * 1024
  else { throw ReaderLaunchError.refused }
  let command = try readerCommand(
    data, tls: ReaderPins.tls, node: ReaderPins.node, source: ReaderPins.source)
  let local = ReaderPins.calendarDigests != nil
  for (path, digest) in [
    (command[0], ReaderPins.nodeDigest),
    (command[2], ReaderPins.loaderDigest),
    (command[3], ReaderPins.entryDigest),
  ] {
    try checkDigest(trustedFile(path, noACL: local), digest)
  }
  if let digests = ReaderPins.calendarDigests {
    _ = try trustedFile(launcher, mode: 0o755, noACL: true)
    for relative in digests.keys {
      _ = try trustedFile(calendarApp + "/" + relative, noACL: true)
    }
    try checkCalendarContents(calendarApp, digests: digests)
  } else {
    _ = try trustedFile(calendar)
    _ = try trustedFile(calendarApp + "/Contents/Info.plist")
  }
  try checkCalendarSignature(calendarApp, requirement: ReaderPins.calendarRequirement, strict: local)
  let argv = command.map { strdup($0) }
  defer { argv.forEach { free($0) } }
  guard argv.allSatisfy({ $0 != nil }) else { throw ReaderLaunchError.refused }
  var arguments = argv + [nil]
  var environment: [UnsafeMutablePointer<CChar>?] = [nil]
  execve(command[0], &arguments, &environment)
  throw ReaderLaunchError.refused
}
