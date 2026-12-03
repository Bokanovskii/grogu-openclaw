import CryptoKit
import Darwin
import Foundation
import Security

private let root = "/private/var/db/ai.grogu.personal-reader"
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
    provider["mode"] as? String == "apple-calendar",
    provider["command"] as? String == calendar,
    let environment = provider["env"] as? [String: String], environment.isEmpty
  else { throw ReaderLaunchError.refused }
  return [
    node, "--import", source + "/scripts/tsx.mjs",
    source + "/grogu/protected/personal-mcp-service-main.ts", "--config", root + "/manifest.json",
  ]
}

private func trustedFile(_ path: String, mode: mode_t? = nil) throws -> FileHandle {
  var parent = (path as NSString).deletingLastPathComponent
  while true {
    var info = stat()
    guard lstat(parent, &info) == 0, info.st_uid == 0, info.st_mode & S_IFMT == S_IFDIR,
      info.st_mode & 0o022 == 0
    else { throw ReaderLaunchError.refused }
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
  return handle
}

private func checkDigest(_ path: String, _ expected: String) throws {
  let handle = try trustedFile(path)
  var digest = SHA256()
  while let bytes = try handle.read(upToCount: 128 * 1024), !bytes.isEmpty {
    digest.update(data: bytes)
  }
  guard digest.finalize().map({ String(format: "%02x", $0) }).joined() == expected
  else { throw ReaderLaunchError.refused }
}

private func checkCalendarIdentity() throws {
  _ = try trustedFile(calendar)
  _ = try trustedFile(calendarApp + "/Contents/Info.plist")
  var code: SecStaticCode?
  var requirement: SecRequirement?
  guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: calendarApp) as CFURL, [], &code)
      == errSecSuccess, let code,
    SecRequirementCreateWithString(ReaderPins.calendarRequirement as CFString, [], &requirement)
      == errSecSuccess, let requirement,
    SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSCheckAllArchitectures), requirement)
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
  try checkDigest(command[0], ReaderPins.nodeDigest)
  try checkDigest(command[2], ReaderPins.loaderDigest)
  try checkDigest(command[3], ReaderPins.entryDigest)
  try checkCalendarIdentity()
  let argv = command.map { strdup($0) }
  defer { argv.forEach { free($0) } }
  guard argv.allSatisfy({ $0 != nil }) else { throw ReaderLaunchError.refused }
  var arguments = argv + [nil]
  var environment: [UnsafeMutablePointer<CChar>?] = [nil]
  execve(command[0], &arguments, &environment)
  throw ReaderLaunchError.refused
}
