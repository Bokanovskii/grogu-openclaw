import Darwin
import Foundation
import IOKit.pwr_mgt
import Virtualization
import os

@_silgen_name("launch_activate_socket")
func launchActivateSocket(
  _ name: UnsafePointer<CChar>, _ descriptors: UnsafeMutablePointer<UnsafeMutablePointer<Int32>?>,
  _ count: UnsafeMutablePointer<Int>
) -> Int32

let workerBase = "/private/var/db/ai.grogu.member-worker"
// launchd binds the socket only where this account may create files, so the endpoint
// lives in a root-owned, worker-group-writable directory the protected client can traverse.
let workerSocketDirectory = "/private/var/db/ai.grogu.member-worker-socket"
let workerSocket = workerSocketDirectory + "/control.sock"
let workerVersion = "member-worker-private-v1"
let workerUID: uid_t = 498
let memberFilesGroup = "groguMemberFiles"
let protectedMemberFilesPath = "/Users/groguProtected/state/member-files"
let guestPort: UInt32 = 4051
let frameLimit = 96 * 1024
let nativeTurnFrameLimit = 512 * 1024
let chunkLimit = 48 * 1024
let journalRestoreChunkLimit = chunkLimit * 32
let journalRestoreFrameLimit = journalRestoreChunkLimit * 4 / 3 + frameLimit
let workspaceLimit = 256 * 1024 * 1024
let maxNativeJournalBytes = 8 * 1024 * 1024 * 1024

// Source-qualified candidate only, never a flag, caller digest, or worker self-hash.
// Freeze this marker before measuring final worker bytes; signer, payload pins, and
// installed acceptance remain separate gates before member enablement.
let productionDistribution: String? = "member-worker-source-qualified-candidate-v1"

struct PeerIdentity {
  let uid: uid_t
  let gid: gid_t
}

func protectedPeer(_ base: Int32) throws -> PeerIdentity {
  let fd = openat(base, "protected-peer.plist", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
  try require(fd >= 0, "Installed protected peer custody is absent.")
  defer { close(fd) }
  try inspectResource(fd, owner: 0, group: workerUID, mode: 0o440, directory: false)
  var info = stat()
  try require(
    fstat(fd, &info) == 0 && info.st_size > 0 && info.st_size <= 4096,
    "Installed peer metadata is invalid.")
  let data = try FileHandle(fileDescriptor: fd, closeOnDealloc: false).readToEnd() ?? Data()
  guard
    let metadata = try PropertyListSerialization.propertyList(from: data, format: nil)
      as? [String: Any],
    let expectedUID = metadata["uid"] as? UInt32, let expectedGID = metadata["gid"] as? UInt32
  else { throw WorkerError.refused("Installed peer metadata is incomplete.") }
  guard let record = getpwnam("groguProtected") else {
    throw WorkerError.refused("The existing protected service identity is absent.")
  }
  try require(
    record.pointee.pw_uid != 0 && record.pointee.pw_uid != workerUID
      && record.pointee.pw_uid == expectedUID && record.pointee.pw_gid == expectedGID,
    "The protected service must retain its separate unprivileged identity.")
  return PeerIdentity(uid: record.pointee.pw_uid, gid: record.pointee.pw_gid)
}

func authenticatePeer(_ fd: Int32, identity: PeerIdentity) throws {
  var uid: uid_t = 0
  var gid: gid_t = 0
  try require(
    getpeereid(fd, &uid, &gid) == 0 && uid == identity.uid && gid == identity.gid,
    "Only the existing protected service account can use worker control.")
}

func noExtendedACL(_ fd: Int32) throws {
  guard let acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED) else {
    try require(errno == ENOENT, "Cannot inspect native permissions.")
    return
  }
  acl_free(UnsafeMutableRawPointer(acl))
  throw WorkerError.refused("Extended ACLs are not admitted.")
}

func inspectResource(_ fd: Int32, owner: uid_t, group: gid_t?, mode: mode_t, directory: Bool) throws
{
  var info = stat()
  try require(fstat(fd, &info) == 0, "Cannot inspect worker custody.")
  try require(
    info.st_uid == owner && (group == nil || info.st_gid == group)
      && info.st_mode & 0o777 == mode
      && info.st_mode & S_IFMT == (directory ? S_IFDIR : S_IFREG)
      && (directory || info.st_nlink == 1),
    "Unexpected worker resource ownership, permissions, type, or links.")
  try noExtendedACL(fd)
}

func openCustodyDirectory(_ path: String) throws -> Int32 {
  var fd = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
  try require(fd >= 0, "Cannot open custody root.")
  do {
    for part in path.split(separator: "/") {
      let child = openat(fd, String(part), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
      try require(child >= 0, "Missing fixed custody directory.")
      close(fd)
      fd = child
      var info = stat()
      try require(
        fstat(fd, &info) == 0 && info.st_uid == 0 && info.st_mode & 0o022 == 0,
        "Custody ancestors must remain root-owned and not writable by others.")
      try noExtendedACL(fd)
    }
    return fd
  } catch {
    close(fd)
    throw error
  }
}

let diskFreeFloorBytes: Int64 = 1024 * 1024 * 1024
private let hostDiskAdmissionFloorBytes = 10 * 1024 * 1024 * 1024

func hostDiskAvailableBytes(_ fd: Int32) throws -> Int64 {
  var volume = statfs()
  try require(fstatfs(fd, &volume) == 0, "Cannot inspect available host disk space.")
  return Int64(volume.f_bavail) * Int64(volume.f_bsize)
}

func admitDiskReservation(size: Int64, available: Int64) throws {
  try require(
    (size == legacyDiskBytes || size == diskBytes) && available >= diskFreeFloorBytes,
    "The worker disk has an unexpected size or the host has less than 1 GiB free.")
}

func borrowDisk(_ state: Int32) throws -> Int32 {
  let fd = openat(state, "disk.img", O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
  try require(fd >= 0, "The installer-owned disk is absent.")
  do {
    try inspectResource(fd, owner: workerUID, group: workerUID, mode: 0o600, directory: false)
    if flock(fd, LOCK_EX | LOCK_NB) != 0 {
      try require(errno == EWOULDBLOCK, "Cannot lock the installer-owned disk.")
      try releaseOrphanedVM(fd)
      try require(flock(fd, LOCK_EX | LOCK_NB) == 0, "Another worker owns this disk.")
    }
    return fd
  } catch {
    close(fd)
    throw error
  }
}

// Same-user processes, other than this one, that have the disk open. Other users'
// processes are not listed; root's installer excludes the worker with the flock instead.
func diskHolders(_ disk: Int32) throws -> [pid_t] {
  var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
  try require(fcntl(disk, F_GETPATH, &path) == 0, "Cannot locate the borrowed disk.")
  let stride = MemoryLayout<pid_t>.stride
  var pids = [pid_t](repeating: 0, count: 256)
  let bytes = proc_listpidspath(
    UInt32(PROC_ALL_PIDS), 0, path, 0, &pids, Int32(pids.count * stride))
  try require(bytes >= 0 && Int(bytes) < pids.count * stride, "Cannot list the disk's open processes.")
  return pids.prefix(Int(bytes) / stride).filter { $0 > 0 && $0 != getpid() }
}

let virtualizationHelper = "/System/Library/Frameworks/Virtualization.framework/Versions/A/"
  + "XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/"
  + "com.apple.Virtualization.VirtualMachine"

// Virtualization's VM helper shares the worker's open disk description, and
// with it the flock. A worker that exited without a confirmed stop can leave
// that helper running a VM nothing controls. Only when every visible holder is
// such a helper (so no worker is alive) is it killed: the same forced power-off
// as `vm.stop`, followed by the boot-time root check.
func releaseOrphanedVM(
  _ disk: Int32, helper: String = virtualizationHelper, deadline: TimeInterval = 10
) throws {
  let holders = try diskHolders(disk)
  let paths = holders.map { pid -> String in
    var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
    return length > 0 ? String(cString: buffer) : ""
  }
  try require(!holders.isEmpty && paths.allSatisfy { $0 == helper }, "Another worker owns this disk.")
  workerLog.error("GROGU_VM_STOP:phase=borrow reason=orphaned-vm decision=terminate holders=\(holders.count, privacy: .public)")
  for pid in holders {
    try require(kill(pid, SIGKILL) == 0 || errno == ESRCH, "Cannot stop the orphaned VM.")
  }
  let end = Date().addingTimeInterval(deadline)
  while try !diskHolders(disk).isEmpty {
    try require(Date() < end, "The orphaned VM did not release the disk.")
    usleep(20_000)
  }
}

func prepareDiskForBoot(_ fd: Int32) throws {
  var info = stat()
  try require(fstat(fd, &info) == 0, "Cannot inspect the borrowed disk reservation.")
  try admitDiskReservation(size: info.st_size, available: hostDiskAvailableBytes(fd))
  if Int64(info.st_size) == legacyDiskBytes {
    // The disk lock is still held and the VM has not attached this descriptor.
    // Only the file length changes; the guest checks ext4 and grows it on boot.
    try require(ftruncate(fd, diskBytes) == 0,
      "Cannot grow the retained worker disk. Retry with the same disk.")
  }
  // A prior launch can stop after changing the length but before flushing it.
  try require(fsync(fd) == 0, "Cannot flush the retained worker disk before boot.")
}

struct WorkerDiskBoot {
  private static let marker = "com.grogu.member-worker.vm-owner"
  static let cleanStopMarker = "com.grogu.member-worker.clean-stop"
  static let panicMarker = "com.grogu.member-worker.last-panic"
  private static let filesystemMarker = "com.grogu.member-worker.root-check-failed"
  private static let workspaceRecoveryMarker = "com.grogu.member-worker.workspace-io-retry"
  private static let workspaceRecoveryWindowSeconds: Int64 = 3_600
  let boot: UUID

  static func current() throws -> Self {
    var bytes = [CChar](repeating: 0, count: 37)
    var length = bytes.count
    try require(sysctlbyname("kern.bootsessionuuid", &bytes, &length, nil, 0) == 0
      && length == bytes.count && bytes.last == 0, "Cannot identify the current host boot.")
    guard let boot = bytes.withUnsafeBufferPointer({ UUID(uuidString: String(cString: $0.baseAddress!)) })
    else { throw WorkerError.refused("The current host boot identifier is invalid.") }
    return Self(boot: boot)
  }

  // The caller holds the exclusive disk lock. A process crash releases that lock,
  // but the VM helper shares it. A same-boot record is released only once no
  // other process has the disk open; otherwise confirmed teardown or a host reboot releases it.
  func claim(_ disk: Int32) throws {
    var previous = [UInt8](repeating: 0, count: 39)
    let count = fgetxattr(disk, Self.marker, &previous, previous.count, 0, 0)
    if count == -1 {
      try require(errno == ENOATTR, "Cannot read the previous VM stop record.")
    } else {
      let record = String(decoding: previous.prefix(count), as: UTF8.self)
      let uuid = record.hasPrefix("v2:") ? String(record.dropFirst(3)) : record
      guard let owner = UUID(uuidString: uuid)
      else { throw WorkerError.refused("The previous VM stop record is invalid.") }
      if owner == boot {
        try require(try diskHolders(disk).isEmpty,
                    "Previous VM stop is unconfirmed. Retain disk custody for inspection.")
        workerLog.error("GROGU_VM_STOP:phase=claim reason=stop-unconfirmed decision=reclaim")
      }
    }
    try require(fremovexattr(disk, Self.cleanStopMarker, 0) == 0 || errno == ENOATTR,
                "Cannot clear the previous clean shutdown receipt.")
    let result = Array("v2:\(boot.uuidString)".utf8).withUnsafeBytes {
      fsetxattr(disk, Self.marker, $0.baseAddress, $0.count, 0, 0)
    }
    try require(result == 0 && fsync(disk) == 0, "Cannot record disk ownership before VM boot.")
  }

  static func recordPanic(
    _ disk: Int32, bootId: String, reason: GuestPanicReason, unixSeconds: Int64
  ) throws {
    try recordFault(disk, attribute: panicMarker, bootId: bootId, reason: reason.rawValue,
                    unixSeconds: unixSeconds)
  }

  static func recordStorageFault(
    _ disk: Int32, bootId: String, reason: GuestStorageFault, unixSeconds: Int64
  ) throws {
    try recordFault(disk, attribute: "com.grogu.member-worker.last-storage-\(reason.rawValue)",
                    bootId: bootId, reason: reason.rawValue, unixSeconds: unixSeconds)
  }

  private static func recordFault(
    _ disk: Int32, attribute: String, bootId: String, reason: String, unixSeconds: Int64
  ) throws {
    try require(UUID(uuidString: bootId) != nil && unixSeconds > 0, "Invalid guest fault receipt.")
    let receipt = "v1:\(bootId):\(unixSeconds):\(reason)"
    let result = Array(receipt.utf8).withUnsafeBytes {
      fsetxattr(disk, attribute, $0.baseAddress, $0.count, 0, 0)
    }
    try require(result == 0 && fsync(disk) == 0, "Cannot persist the guest fault receipt.")
  }

  static func filesystemBlocked(_ disk: Int32) throws -> Bool {
    var status: UInt8 = 0
    let count = fgetxattr(disk, filesystemMarker, &status, 1, 0, 0)
    if count == -1 && errno == ENOATTR { return false }
    try require(count == 1 && status == 1, "The root-check failure fence is invalid.")
    return true
  }

  static func recordFilesystemFailure(_ disk: Int32) throws {
    var status: UInt8 = 1
    try require(fsetxattr(disk, filesystemMarker, &status, 1, 0, 0) == 0 && fsync(disk) == 0,
      "Cannot persist the root-check failure fence.")
  }

  static func recordWorkspaceIOFailure(_ disk: Int32, unixSeconds: Int64) throws {
    var bytes = [UInt8](repeating: 0, count: 20)
    let count = fgetxattr(disk, workspaceRecoveryMarker, &bytes, bytes.count, 0, 0)
    if count > 0, let previous = Int64(String(decoding: bytes.prefix(count), as: UTF8.self)),
      previous > 0, previous <= unixSeconds, unixSeconds - previous < workspaceRecoveryWindowSeconds
    {
      try recordFilesystemFailure(disk)
      workerLog.error("Workspace disk I/O failed again within an hour. Disk recovery is required.")
      return
    }
    let result = Array(String(unixSeconds).utf8).withUnsafeBytes {
      fsetxattr(disk, workspaceRecoveryMarker, $0.baseAddress, $0.count, 0, 0)
    }
    try require(result == 0 && fsync(disk) == 0, "Cannot persist the workspace disk retry receipt.")
  }

  static func settle(_ disk: Int32, cleanGuestShutdown: Bool = false) throws {
    if cleanGuestShutdown {
      let boot = try current().boot
      var info = stat()
      try require(fstat(disk, &info) == 0, "Cannot identify the stopped disk.")
      let mtime = info.st_mtimespec
      let receipt = "\(boot.uuidString):\(info.st_dev):\(info.st_ino):\(info.st_size)"
        + ":\(mtime.tv_sec):\(mtime.tv_nsec)"
      let result = Array(receipt.utf8).withUnsafeBytes {
        fsetxattr(disk, Self.cleanStopMarker, $0.baseAddress, $0.count, 0, 0)
      }
      try require(result == 0, "Cannot record a clean guest shutdown.")
    }
    try require(fremovexattr(disk, marker, 0) == 0 && fsync(disk) == 0,
                "Cannot settle the VM stop record.")
  }
}

func activatedListener(identity: PeerIdentity) throws -> Int32 {
  let parent = try openCustodyDirectory("/private/var/db")
  defer { close(parent) }
  var descriptors: UnsafeMutablePointer<Int32>?
  var count = 0
  let result = "Control".withCString { launchActivateSocket($0, &descriptors, &count) }
  defer { free(descriptors) }
  guard result == 0, count == 1, let descriptors else {
    if let descriptors { for index in 0..<count { close(descriptors[index]) } }
    throw WorkerError.refused("Exactly one launchd Control socket is required.")
  }
  let fd = descriptors[0]
  do {
    var address = sockaddr_un()
    var length = socklen_t(MemoryLayout<sockaddr_un>.size)
    let bound = withUnsafeMutablePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &length) }
    }
    var kind: Int32 = 0
    var kindLength = socklen_t(MemoryLayout<Int32>.size)
    var directory = stat()
    try require(
      lstat(workerSocketDirectory, &directory) == 0 && directory.st_mode & S_IFMT == S_IFDIR
        && directory.st_uid == 0 && directory.st_gid == workerUID
        && directory.st_mode & 0o7777 == 0o731,
      "The activated endpoint directory differs from fixed custody.")
    var info = stat()
    try require(
      // launchd binds in a private temporary directory and renames the socket into place,
      // so the bound name never equals the fixed path; the root-owned plist defines it.
      // Darwin has no SO_ACCEPTCONN getsockopt; SockPassive makes launchd pass a listener.
      bound == 0 && address.sun_family == AF_UNIX
        && getsockopt(fd, SOL_SOCKET, SO_TYPE, &kind, &kindLength) == 0 && kind == SOCK_STREAM
        && lstat(workerSocket, &info) == 0 && info.st_mode & S_IFMT == S_IFSOCK
        && info.st_uid == identity.uid && info.st_gid == identity.gid
        && info.st_mode & 0o777 == 0o600,
      "The activated endpoint differs from fixed protected-service custody.")
    try require(fcntl(fd, F_SETFL, O_NONBLOCK) == 0, "Cannot bound socket acceptance.")
    return fd
  } catch {
    close(fd)
    throw error
  }
}

// launchd initgroups places every local account in these computed macOS groups:
// everyone (12), localaccounts (61), _lpoperator (100), which nests both, and
// File Sharing groups that nest everyone. None grants account-specific access.
let implicitAccountGroups: Set<gid_t> = [12, 61, 100]
let implicitSharingGroupPrefix = "com.apple.sharepoint.group."

func admitWorkerGroups(
  _ groups: [gid_t], primary: gid_t, groupName: (gid_t) -> String?,
  directMembers: (gid_t) -> [String]
) throws {
  try require(
    primary == workerUID && groups.contains(workerUID),
    "The worker requires its fixed primary group.")
  for group in groups where group != workerUID && !implicitAccountGroups.contains(group) {
    if groupName(group) == memberFilesGroup {
      try require(Set(directMembers(group)) == ["groguProtected", "groguMemberWorker"],
        "The member files group must contain only the two installed services.")
      continue
    }
    try require(
      groupName(group)?.hasPrefix(implicitSharingGroupPrefix) == true
        && !directMembers(group).contains("groguMemberWorker"),
      "The worker cannot acquire supplemental groups.")
  }
}

func installedMemberFilesRoot(groups: [gid_t], peer: PeerIdentity) throws -> URL? {
  guard let record = getgrnam(memberFilesGroup) else {
    return nil
  }
  let group = record.pointee.gr_gid
  try require(groups.contains(group), "The worker is missing the installed member files group.")
  for path in ["/Users/groguProtected", "/Users/groguProtected/state", protectedMemberFilesPath] {
    var info = stat()
    let mode: mode_t = path == protectedMemberFilesPath ? 0o750 : 0o710
    try require(lstat(path, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR
      && info.st_uid == peer.uid && info.st_gid == group && info.st_mode & 0o7777 == mode,
      "The protected member files share has not been prepared.")
  }
  let fd = open(protectedMemberFilesPath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
  try require(fd >= 0, "Cannot read the protected member files share.")
  defer { close(fd) }
  try inspectResource(fd, owner: peer.uid, group: group, mode: 0o750, directory: true)
  return URL(fileURLWithPath: protectedMemberFilesPath, isDirectory: true)
}

func currentWorkerGroups() throws -> [gid_t] {
  let count = getgroups(0, nil)
  try require(count > 0 && count <= 64, "The worker cannot inspect its groups.")
  var groups = [gid_t](repeating: 0, count: Int(count))
  let actual = getgroups(count, &groups)
  try require(actual > 0 && actual <= count, "The worker cannot inspect its groups.")
  return Array(groups.prefix(Int(actual)))
}

func nativeGroupName(_ group: gid_t) -> String? {
  guard let record = getgrgid(group), let name = record.pointee.gr_name else { return nil }
  return String(cString: name)
}

func nativeDirectMembers(_ group: gid_t) -> [String] {
  guard let record = getgrgid(group), var member = record.pointee.gr_mem else { return [] }
  var names: [String] = []
  while let name = member.pointee {
    names.append(String(cString: name))
    member += 1
  }
  return names
}

struct ControlRequest {
  private struct InvalidNativeSessionReply: Error {}

  enum GuestExchange {
    case settled(delivered: Bool)
    case refuseClient
    case closeUnconfirmed(reason: String, replyWaitMs: UInt64)
    case finishVM(Error)
  }

  private static let copilotEventLimit = 32
  private static let copilotTextBytes = 512
  private static let readinessOps: Set<String> = [
    "readiness", "readiness.networkless", "readiness.orchestration", "readiness.native",
    "readiness.nativeJournal", "readiness.disk",
  ]
  let object: [String: Any]
  let op: String
  let requestId: String
  let bytes: Data
  let requestFrameLimit: Int
  let includeBootGeneration: Bool
  let includeMemoryTelemetry: Bool
  let expectedBootGeneration: String?
  var isOptionalReadiness: Bool {
    Self.readinessOps.contains(op) && op != "readiness"
  }
  var requiresOrchestrationAdmission: Bool {
    op == "orchestration.start" || op == "orchestration.exchange"
  }
  var sendTransitRequestId: String? {
    guard op == "native.exchange", let frame = object["frame"] as? [String: Any],
      frame["type"] as? String == "turn", (try? boolean(frame["traceWarmSdk"])) == true,
      canonicalUUID(frame["clientTurnId"])
    else { return nil }
    return frame["clientTurnId"] as? String
  }

  init(_ bytes: Data) throws {
    var object = try privateJSONObject(bytes, maximum: journalRestoreFrameLimit)
    guard object["version"] as? String == workerVersion,
      let op = object["op"] as? String
    else { throw WorkerError.refused("Invalid private worker request.") }
    switch op {
    case "native.journal.restore": requestFrameLimit = journalRestoreFrameLimit
    case "native.exchange" where ((object["frame"] as? [String: Any])?["type"] as? String) == "turn":
      requestFrameLimit = nativeTurnFrameLimit
    default: requestFrameLimit = frameLimit
    }
    try require(bytes.count <= requestFrameLimit, "Private request frame exceeds its limit.")
    var keys: Set<String> = ["version", "requestId", "op"]
    guard let requestId = object["requestId"] as? String, canonicalUUID(requestId) else {
      throw WorkerError.refused("A canonical request UUID is required.")
    }
    if !Self.readinessOps.contains(op) {
      keys.insert("workspaceId")
      try require(canonicalUUID(object["workspaceId"]), "A canonical workspace UUID is required.")
    }
    if let include = object.removeValue(forKey: "includeBootGeneration") {
      try require(
        ["readiness.native", "readiness.nativeJournal"].contains(op) && boolean(include),
        "Invalid boot generation probe.")
      includeBootGeneration = true
    } else {
      includeBootGeneration = false
    }
    if let include = object.removeValue(forKey: "includeMemoryTelemetry") {
      try require(op == "readiness" && boolean(include), "Invalid memory telemetry probe.")
      includeMemoryTelemetry = true
    } else {
      includeMemoryTelemetry = false
    }
    if let expected = object.removeValue(forKey: "expectedBootGeneration") {
      try require(
        !Self.readinessOps.contains(op) && canonicalUUID(expected),
        "Invalid expected boot generation.")
      expectedBootGeneration = expected as? String
    } else {
      expectedBootGeneration = nil
    }
    if let routing = object["journalRouting"] {
      try require(
        op == "readiness.nativeJournal" && boolean(routing),
        "Invalid native journal routing probe.")
      keys.insert("journalRouting")
    }
    switch op {
    case "readiness", "readiness.networkless", "readiness.orchestration", "readiness.native",
      "readiness.nativeJournal", "readiness.disk",
      "workspace.close", "workspace.keepalive": break
    case "workspace.open":
      keys.insert("memberKey")
      try require(canonicalUUID(object["memberKey"]), "An opaque scheduling UUID is required.")
      if let priority = object["priority"] {
        keys.insert("priority")
        try require(
          priority as? String == "warm" || priority as? String == "chat-warm",
          "Invalid speculative workspace priority.")
      }
      if let journalBytes = object["journalBytes"] {
        keys.insert("journalBytes")
        let bytes = try boundedInteger(journalBytes, maximum: maxNativeJournalBytes)
        if let journalFork = object["journalFork"] {
          keys.insert("journalFork")
          try require(bytes > 0 && boolean(journalFork), "Invalid journal fork reservation.")
        }
      }
    case "workspace.write":
      keys.formUnion(["path", "transferId", "offset", "totalBytes", "sha256", "data"])
      try require(canonicalUUID(object["transferId"]), "A canonical transfer UUID is required.")
      let total = try boundedInteger(object["totalBytes"], maximum: workspaceLimit)
      let offset = try boundedInteger(object["offset"], maximum: total)
      let data = try chunk(object["data"])
      let digest = object["sha256"] as? String ?? ""
      try require(
        offset + data.count <= total && (!data.isEmpty || total == 0)
          && digest.utf8.count == 64
          && digest.allSatisfy({ "0123456789abcdef".contains($0) }), "Invalid exact-byte transfer.")
    case "workspace.read":
      keys.formUnion(["path", "offset", "limit"])
      _ = try boundedInteger(object["offset"], maximum: workspaceLimit)
      _ = try boundedInteger(object["limit"], maximum: chunkLimit, minimum: 1)
    case "native.journal.manifest":
      keys.formUnion(["jobId", "leaseId"])
      try require(canonicalUUID(object["jobId"]) && canonicalUUID(object["leaseId"]),
        "A bound SDK journal job and lease are required.")
    case "native.journal.read", "native.journal.restore":
      keys.formUnion(["jobId", "leaseId", "name", "offset"])
      try require(canonicalUUID(object["jobId"]) && canonicalUUID(object["leaseId"]),
        "A bound SDK journal job and lease are required.")
      try require(["events.jsonl", "workspace.yaml"].contains(object["name"] as? String ?? ""),
        "Invalid SDK journal file name.")
      if op == "native.journal.read" {
        _ = try journalOffset(object["offset"])
        keys.insert("limit")
        _ = try boundedInteger(object["limit"], maximum: chunkLimit, minimum: 1)
      } else {
        keys.insert("chunk")
        guard let record = object["chunk"] as? [String: Any],
          Set(record.keys) == ["data", "eof", "totalBytes"]
        else { throw WorkerError.refused("Invalid SDK journal restore chunk.") }
        let offset = try journalOffset(object["offset"], chunkBytes: journalRestoreChunkLimit)
        _ = try journalChunkEnd(
          record, offset: offset, limit: journalRestoreChunkLimit, restore: true)
      }
    case "workspace.edit":
      keys.formUnion(["path", "start", "end", "data"])
      let start = try boundedInteger(object["start"], maximum: 2 * 1024 * 1024)
      _ = try boundedInteger(object["end"], maximum: 2 * 1024 * 1024, minimum: start)
      _ = try chunk(object["data"])
    case "workspace.execute", "workspace.executeLocal":
      keys.formUnion(["jobId", "language", "path"])
      let language = object["language"] as? String ?? ""
      try require(
        ["bash", "python", "node"].contains(language)
          || (op == "workspace.execute" && language == "browser"),
        "Execution requires a fixed guest language.")
    case "workspace.status", "workspace.cancel", "orchestration.start", "native.start", "native.claim":
      keys.insert("jobId")
      if op == "native.start", let workspace = object["chatWorkspace"] {
        keys.insert("chatWorkspace")
        guard let fields = workspace as? [String: Any] else {
          throw WorkerError.refused("Invalid native chat workspace.")
        }
        let directory = fields["profileDirectory"] as? String ?? ""
        try require(Set(fields.keys) == Set(["profileDirectory", "chatId"])
          && directory.utf8.count == 64
          && directory.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
          && canonicalUUID(fields["chatId"]),
          "Invalid native chat workspace.")
      }
      if op == "native.start", let trace = object["traceSdk"] {
        keys.insert("traceSdk")
        try require(try boolean(trace), "Invalid native SDK timing flag.")
      }
      if op == "native.start", let cache = object["sdkCache"] {
        keys.insert("sdkCache")
        try require(object["traceSdk"] == nil
          && (cache as? String == "seed" || canonicalUUID(cache)), "Invalid native idle cache request.")
      }
      if op == "native.start", let journal = object["journal"] {
        keys.insert("journal")
        guard let fields = journal as? [String: Any] else {
          throw WorkerError.refused("Invalid native journal request.")
        }
        try require(object["sdkCache"] == nil && object["traceSdk"] == nil && canonicalUUID(fields["leaseId"]),
          "Invalid native journal lease.")
        try require(Set(fields.keys) == Set(["sessionId", "leaseId", "restore"])
          && canonicalUUID(fields["sessionId"]), "Invalid native journal request.")
        _ = try boolean(fields["restore"])
      }
    case "native.exchange":
      keys.formUnion(["jobId", "frame"])
      if !(object["frame"] is NSNull) {
        guard let frame = object["frame"] as? [String: Any],
          let type = frame["type"] as? String,
          let fields = [
            "open": ["sessionId", "model", "github", "sparky"],
            "turn": ["turnId", "model", "prompt", "tools"],
            "imageChunk": ["turnId", "mimeType", "data", "last"],
            "sparkyResponse": ["turnId", "requestId", "phase"],
            "seatsResponse": ["turnId", "requestId"],
            "toolResult": ["turnId", "callId", "text"],
            "steer": ["turnId", "steeringId", "prompt"],
            "withdrawSteer": ["turnId", "steeringId"],
            "stopSteeringTurn": ["turnId"],
            "workspaceFileRead": ["turnId", "callId", "offset"],
            "workspaceFileWrite": ["turnId", "callId", "path", "offset", "totalBytes", "data"],
            "historyImport": ["turnId", "text", "message"],
            "historyImportChunk": ["turnId", "data", "last"],
            "historyCompact": ["turnId"],
            "historyFork": ["turnId"],
            "historyTruncate": ["turnId", "eventId"],
            "firstMessageCommitted": ["turnId", "messageId"],
            "continueSettledTurn": ["turnId", "selection"],
            "park": ["turnId"],
            "close": [],
          ][type]
        else { throw WorkerError.refused("Invalid native session frame.") }
        var keys = Set(fields + ["type"])
        if type == "historyFork", frame["eventId"] != nil {
          keys.insert("eventId")
        }
        if type == "steer" || type == "withdrawSteer" {
          try require(canonicalUUID(frame["turnId"]) && canonicalUUID(frame["steeringId"]),
            "Invalid native steering binding.")
        }
        if type == "stopSteeringTurn" {
          try require(canonicalUUID(frame["turnId"]), "Invalid native steering Stop binding.")
        }
        if type == "steer" {
          guard let prompt = frame["prompt"] as? String, !prompt.isEmpty, prompt.utf16.count <= 32768
          else { throw WorkerError.refused("Invalid native steering prompt.") }
          if let display = frame["displayPrompt"] {
            keys.insert("displayPrompt")
            guard let text = display as? String, !text.isEmpty, text.utf16.count <= 32768
            else { throw WorkerError.refused("Invalid native steering display prompt.") }
          }
        }
        if type == "open", let prepare = frame["prepareSdk"] {
          keys.insert("prepareSdk")
          try require(try boolean(prepare), "Invalid native SDK preparation flag.")
        }
        if type == "open", let alternate = frame["alternateGithub"] {
          keys.insert("alternateGithub")
          try require(frame["prepareSdk"] != nil && frame["historyOnly"] == nil
            && nativeGithubCredential(frame["github"]) && nativeGithubCredential(alternate),
            "Invalid alternate native Copilot credential.")
        }
        if type == "open", let search = frame["githubSearchStartup"] {
          keys.insert("githubSearchStartup")
          try require(["bounded", "disabled"].contains(search as? String ?? "")
            && frame["prepareSdk"] == nil && frame["historyOnly"] == nil
            && frame["github"] is [String: Any], "Invalid GitHub search startup mode.")
        }
        if type == "open", let history = frame["historyOnly"] {
          keys.insert("historyOnly")
          let compaction = frame["historyCompaction"]
          let github = frame["github"]
          let sparky = frame["sparky"]
          if let compaction {
            keys.insert("historyCompaction")
            try require(try boolean(compaction)
              && ((github is [String: Any] && sparky is NSNull)
                || (github is NSNull && sparky is [String: Any])),
              "Invalid SDK journal compaction route.")
          }
          try require(try boolean(history) && frame["prepareSdk"] == nil
            && (compaction != nil || (github is NSNull && sparky is NSNull)),
            "Invalid SDK journal editor open.")
        }
        if type == "park", let resident = frame["resident"] {
          keys.insert("resident")
          try require(try boolean(resident), "Invalid native SDK resident retention flag.")
        }
        if type == "turn" {
          keys.formUnion(["reasoningEffort", "contextSize", "imageCount", "clientTurnId"]
            .filter { frame[$0] != nil })
          if let promptContext = frame["promptContext"] {
            keys.insert("promptContext")
            try require(canonicalUUID(frame["clientTurnId"])
              && (promptContext as? String).map { !$0.isEmpty && $0.utf8.count <= 64 * 1024 } == true,
              "Invalid native SDK prompt context.")
          }
          if let github = frame["github"] {
            keys.insert("github")
            try require(nativeGithubCredential(github), "Invalid native turn Copilot credential.")
          }
          if let preload = frame["preloadSkill"] {
            keys.insert("preloadSkill")
            try require(preload as? String == "automations", "Invalid native SDK skill preload.")
          }
          if let displayPrompt = frame["displayPrompt"] {
            keys.insert("displayPrompt")
            try require(canonicalUUID(frame["clientTurnId"])
              && (displayPrompt as? String).map { $0.utf8.count <= 64 * 1024 } == true,
              "Invalid native SDK display prompt.")
          }
          if let client = frame["clientTurnId"] {
            try require(canonicalUUID(client), "Invalid logical SDK turn ID.")
          }
          if let commitFirstMessage = frame["commitFirstMessage"] {
            keys.insert("commitFirstMessage")
            try require(try canonicalUUID(frame["clientTurnId"]) && boolean(commitFirstMessage),
              "Invalid first-message publication flag.")
          }
          if let resumeFirstMessage = frame["resumeFirstMessage"] {
            keys.insert("resumeFirstMessage")
            try require(try canonicalUUID(frame["clientTurnId"]) && boolean(resumeFirstMessage)
              && frame["commitFirstMessage"] == nil && frame["imageCount"] == nil,
              "Invalid committed first-message continuation.")
          }
          if let tier = frame["contextTier"] {
            keys.insert("contextTier")
            try require(["default", "long_context"].contains(tier as? String ?? "")
              && frame["contextSize"] == nil, "Invalid native context tier.")
          }
          if let traceWarm = frame["traceWarmSdk"] {
            keys.insert("traceWarmSdk")
            try require(try boolean(traceWarm), "Invalid promoted native SDK timing flag.")
          }
          if let recordModelCalls = frame["recordModelCalls"] {
            keys.insert("recordModelCalls")
            try require(try boolean(recordModelCalls), "Invalid native SDK model timing flag.")
          }
          if let finalAnswerOnly = frame["finalAnswerOnly"] {
            keys.insert("finalAnswerOnly")
            try require(try boolean(finalAnswerOnly), "Invalid native SDK final answer flag.")
          }
          if let compactAutomation = frame["compactAutomation"] {
            keys.insert("compactAutomation")
            try require(try boolean(compactAutomation)
              && (frame["model"] as? String)?.hasPrefix("sparky/") == true,
              "Invalid automation compaction flag.")
          }
          if let seats = frame["seatsAero"] {
            keys.insert("seatsAero")
            try require(try boolean(seats), "Invalid native Seats.aero turn flag.")
          }
          if let loaded = frame["loadedPlugins"] {
            keys.insert("loadedPlugins")
            let isSlug: (Any?) -> Bool = { value in
              (value as? String)?.range(of: "^[a-z0-9][a-z0-9-]{0,63}$", options: .regularExpression) != nil
            }
            try require((loaded as? [[String: Any]]).map { entries in
              entries.count <= 16 && entries.allSatisfy {
                Set($0.keys) == ["plugin", "skill"] && isSlug($0["plugin"]) && isSlug($0["skill"])
              }
            } == true, "Invalid native loaded plugins.")
          }
          if let summary = frame["reasoningSummary"] {
            keys.insert("reasoningSummary")
            try require(summary as? String == "concise", "Invalid native reasoning summary.")
          }
          if let stream = frame["streamReasoning"] {
            keys.insert("streamReasoning")
            try require(try boolean(stream), "Invalid native reasoning stream flag.")
          }
        }
        if type == "sparkyResponse" {
          try require(canonicalUUID(frame["turnId"]) && canonicalUUID(frame["requestId"]),
            "Invalid native Sparky response binding.")
          switch frame["phase"] as? String {
          case "status":
            keys.formUnion(["status", "contentType"])
            _ = try boundedInteger(frame["status"], maximum: 599, minimum: 200)
            try require(["text/event-stream", "application/json"].contains(frame["contentType"] as? String ?? ""),
              "Invalid native Sparky response type.")
            if let retry = frame["retryAfter"] {
              keys.insert("retryAfter")
              try require(((retry as? String)?.utf8.count ?? 129) <= 128, "Invalid Sparky retry delay.")
            }
          case "data":
            keys.insert("data")
            try require(try !chunk(frame["data"]).isEmpty, "Empty native Sparky response chunk.")
          case "end", "idle", "disconnect": break
          default: throw WorkerError.refused("Invalid native Sparky response phase.")
          }
        }
        if type == "seatsResponse" {
          try require(canonicalUUID(frame["turnId"]) && canonicalUUID(frame["requestId"]),
            "Invalid native Seats.aero response binding.")
          let legacy = frame["phase"] == nil
          if !legacy { keys.insert("phase") }
          let phase = legacy ? "status" : frame["phase"] as? String
          switch phase {
          case "status":
            keys.insert("status")
            _ = try boundedInteger(frame["status"], maximum: 599, minimum: 200)
            for name in ["contentType", "sessionId", "protocolVersion"] {
              if let header = frame[name] {
                keys.insert(name)
                try require(((header as? String)?.utf8.count ?? 257) <= 256,
                  "Invalid native Seats.aero response header.")
              }
            }
          case "data", "end", "error": break
          default: throw WorkerError.refused("Invalid native Seats.aero response phase.")
          }
          if phase == "data" || (legacy && frame["data"] != nil) {
            keys.insert("data")
            try require(try !chunk(frame["data"]).isEmpty, "Empty native Seats.aero response chunk.")
          }
        }
        try require(Set(frame.keys) == keys, "Unexpected native session frame fields.")
        if type == "park" {
          try require(canonicalUUID(frame["turnId"]), "Invalid native idle retention binding.")
        }
        if type == "workspaceFileRead" {
          try require(canonicalUUID(frame["turnId"]) && nativeCallID(frame["callId"]),
            "Invalid native workspace file binding.")
          _ = try boundedInteger(frame["offset"], maximum: 8 * 1024 * 1024 - 1)
        }
        if type == "workspaceFileWrite" {
          try require(canonicalUUID(frame["turnId"]) && nativeCallID(frame["callId"]),
            "Invalid native workspace file binding.")
          let total = try boundedInteger(frame["totalBytes"], maximum: 8 * 1024 * 1024)
          let offset = try boundedInteger(frame["offset"], maximum: total)
          let data = try chunk(frame["data"])
          let path = frame["path"] as? String ?? ""
          try require(path.range(of: #"^saved-[a-f0-9-]{36}-[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"#,
            options: .regularExpression) != nil
            && data.count == min(chunkLimit, total - offset) && (offset < total || total == 0),
            "Invalid native workspace file data.")
        }
        if type == "historyTruncate" {
          try require(canonicalUUID(frame["turnId"]) && canonicalUUID(frame["eventId"]),
            "Invalid native journal truncate binding.")
        }
        if type == "historyFork" {
          try require(canonicalUUID(frame["turnId"])
            && (frame["eventId"] == nil || canonicalUUID(frame["eventId"])),
            "Invalid native journal fork binding.")
        }
        if type == "historyCompact" {
          try require(canonicalUUID(frame["turnId"]), "Invalid native journal compaction binding.")
        }
        if type == "firstMessageCommitted" {
          try require(canonicalUUID(frame["turnId"]) && canonicalUUID(frame["messageId"]),
            "Invalid native first-message publication binding.")
        }
        if type == "continueSettledTurn" {
          try require(canonicalUUID(frame["turnId"]), "Invalid native reply continuation binding.")
          if !(frame["selection"] is NSNull) {
            guard let selection = frame["selection"] as? [String: Any],
              Set(selection.keys).isSubset(
                of: ["model", "github", "reasoningEffort", "automationReply", "resumeAutomation"]),
              let model = selection["model"] as? String,
              model.range(of: "\\A[A-Za-z0-9_./-]{1,128}\\z", options: .regularExpression) != nil,
              selection["reasoningEffort"] == nil || nativeCallID(selection["reasoningEffort"]),
              selection["automationReply"] == nil ||
                ["decide", "post"].contains(selection["automationReply"] as? String ?? ""),
              selection["resumeAutomation"] == nil ||
                (model == "gpt-6-luna" && (try? boolean(selection["resumeAutomation"])) == true),
              nativeGithubCredential(selection["github"])
            else { throw WorkerError.refused("Invalid native reply continuation selection.") }
          }
        }
        if type == "historyImportChunk" {
          try require(canonicalUUID(frame["turnId"]), "Invalid native journal import chunk binding.")
          try require(try !chunk(frame["data"]).isEmpty, "Empty native journal import chunk.")
          _ = try boolean(frame["last"])
        }
        if type == "historyImport" {
          guard canonicalUUID(frame["turnId"]), frame["text"] is String,
            let message = frame["message"] as? [String: Any]
          else { throw WorkerError.refused("Invalid native journal import.") }
          switch message["role"] as? String {
          case "user":
            try require(Set(message.keys).isSubset(of: ["role", "imageCount"]),
              "Invalid imported native user message.")
            if let count = message["imageCount"] {
              _ = try boundedInteger(count, maximum: 10, minimum: 1)
            }
          case "assistant":
            try require(Set(message.keys).isSubset(of: ["role", "messageId", "sourceTurnId", "toolRequests"])
              && canonicalUUID(message["messageId"])
              && (message["sourceTurnId"] == nil || canonicalUUID(message["sourceTurnId"]))
              && (message["toolRequests"] == nil
                || (canonicalUUID(message["sourceTurnId"])
                  && message["toolRequests"] is [[String: Any]])),
              "Invalid imported native assistant message.")
          case "tool":
            try require(canonicalUUID(message["sourceTurnId"]), "Invalid imported native tool turn.")
            if message["phase"] as? String == "start" {
              try require(Set(message.keys) == ["role", "phase", "sourceTurnId", "request"]
                && message["request"] is [String: Any] && frame["text"] as? String == "",
                "Invalid imported native tool invocation.")
            } else {
              try require(message["phase"] as? String == "complete"
                && Set(message.keys) == ["role", "phase", "sourceTurnId", "toolCallId", "success"]
                && nativeCallID(message["toolCallId"]),
                "Invalid imported native tool completion.")
              _ = try boolean(message["success"])
            }
          default:
            throw WorkerError.refused("Invalid native journal import role.")
          }
        }
        if type == "imageChunk" {
          try require(try !chunk(frame["data"]).isEmpty, "Empty native image chunk.")
          _ = try boolean(frame["last"])
        }
        if let count = frame["imageCount"] {
          _ = try boundedInteger(count, maximum: 10, minimum: 1)
        }
      }
    case "orchestration.exchange":
      keys.formUnion(["jobId", "afterSequence"])
      _ = try boundedInteger(object["afterSequence"], maximum: Self.copilotEventLimit)
    case "workspace.output":
      keys.formUnion(["jobId", "offset", "limit"])
      _ = try boundedInteger(object["offset"], maximum: 65536)
      _ = try boundedInteger(object["limit"], maximum: chunkLimit, minimum: 1)
    case "network.exchange":
      keys.formUnion(["jobId", "channelId", "networkVersion", "messages", "maxMessages"])
      try require(
        canonicalUUID(object["channelId"]) && object["networkVersion"] as? String == networkVersion,
        "Invalid private network channel binding.")
      _ = try boundedInteger(object["maxMessages"], maximum: 8, minimum: 1)
      try validateNetworkMessages(object["messages"], host: true, maximum: 8)
    default: throw WorkerError.refused("Unknown private worker operation.")
    }
    try require(Set(object.keys) == keys, "Unexpected private worker fields.")
    if keys.contains("jobId") { try require(canonicalUUID(object["jobId"]), "Invalid job UUID.") }
    if keys.contains("path") {
      try require(relativePath(object["path"]), "Invalid workspace path.")
    }
    self.object = object
    self.op = op
    self.requestId = requestId
    // The guest admits the unchanged restore envelope after Swift checks its boot fence.
    if includeBootGeneration || includeMemoryTelemetry
      || (expectedBootGeneration != nil && op != "native.journal.restore") {
      let guestBytes = try JSONSerialization.data(
        withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
      try require(guestBytes.count <= requestFrameLimit, "Private guest request frame exceeds its limit.")
      self.bytes = guestBytes
    } else {
      self.bytes = bytes
    }
  }

  func notReady(filesystemBlocked: Bool = false) throws -> Data {
    try JSONSerialization.data(
      withJSONObject: refusal(filesystemBlocked ? "filesystem-unavailable" : "not-ready"),
      options: [.sortedKeys])
  }

  func closeUnconfirmed() throws -> Data {
    try JSONSerialization.data(
      withJSONObject: refusal("workspace-close-unconfirmed"), options: [.sortedKeys])
  }

  private func refusal(_ reason: String) -> [String: Any] {
    var result: [String: Any] = ["version": workerVersion, "error": reason]
    for key in ["requestId", "op", "workspaceId", "jobId", "channelId", "networkVersion"] {
      if let value = object[key] { result[key] = value }
    }
    return result
  }

  func nativeStartTermination(_ error: Error, exitCode: Int32) throws -> Data {
    try require(op == "native.start", "Termination details require a native start request.")
    let errorClass: String
    if case WorkerError.bootClockOutsideInterval = error {
      errorClass = "boot_clock_outside_interval"
    } else {
      errorClass = "guest_exchange_unconfirmed"
    }
    var result = refusal("execution-failed")
    result["termination"] = ["exitCode": exitCode, "errorClass": errorClass]
    return try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
  }

  func diskPressure(_ pressure: GuestDiskWarnings.Pressure?) throws -> Data {
    guard let pressure else { return try notReady() }
    return try JSONSerialization.data(withJSONObject: [
      "version": workerVersion, "requestId": requestId, "op": op, "pressure": pressure.rawValue,
    ])
  }

  func forwardResponse(
    _ bytes: Data, toClient client: Int32, seconds: UInt64 = 5, bootGeneration: String? = nil,
    memoryTelemetry: [WorkerMemorySample] = [],
    onValidated: (Bool) throws -> Void = { _ in }
  ) throws -> Bool {
    let accepted: Bool
    var reply = bytes
    do {
      accepted = try validateResponse(bytes)
    } catch is InvalidNativeSessionReply {
      workerLog.error("Refused a malformed native session event (invalid-native-reply).")
      reply = try JSONSerialization.data(
        withJSONObject: refusal("invalid-native-reply"), options: [.sortedKeys])
      accepted = false
    }
    if includeBootGeneration && accepted {
      try require(canonicalUUID(bootGeneration), "Authenticated boot generation is absent.")
      var result = try privateJSONObject(reply)
      result["bootGeneration"] = bootGeneration
      reply = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    }
    if includeMemoryTelemetry && accepted {
      var result = try privateJSONObject(reply)
      result["memoryTelemetry"] = memoryTelemetry.map(\.wire)
      reply = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    }
    try require(
      !reply.isEmpty && reply.count <= frameLimit, "Private reply exceeds its frame limit.")
    try onValidated(accepted)
    do {
      try FramedSocket(client, seconds: seconds).writeFrame(reply)
      return true
    } catch {
      return false
    }
  }

  func readGuestReply(from guest: FramedSocket) throws -> Data {
    try guest.readFrame(renewingFor: op == "workspace.open" ? 12 : nil)
  }

  func exchangeWithGuest(
    write: (Data) throws -> Void,
    read: () throws -> Data,
    toClient client: Int32,
    bootGeneration: String,
    memoryTelemetry: [WorkerMemorySample] = [],
    onValidated: (Bool) throws -> Void
  ) -> GuestExchange {
    do {
      // Any part of the member frame can cross the transport once its write starts.
      try write(bytes)
      let replyStarted = DispatchTime.now().uptimeNanoseconds
      let response: Data
      do {
        response = try read()
      } catch FramedSocket.EndOfStream.beforeFrame where isOptionalReadiness {
        // Older guest relays close on unknown operations.
        response = try notReady()
      } catch where op == "workspace.close" {
        let reason: String
        switch error {
        case FramedSocket.EndOfStream.beforeFrame: reason = "peer-closed"
        case let interruption as FramedSocket.Interruption: reason = interruption.rawValue
        default: throw error
        }
        return .closeUnconfirmed(
          reason: reason,
          replyWaitMs: (DispatchTime.now().uptimeNanoseconds - replyStarted) / 1_000_000)
      }
      return .settled(delivered: try forwardResponse(
        response, toClient: client, bootGeneration: bootGeneration, memoryTelemetry: memoryTelemetry,
        onValidated: onValidated))
    } catch {
      // Plain readiness neither dispatches work nor changes admission.
      return op == "readiness" ? .refuseClient : .finishVM(error)
    }
  }

  @discardableResult
  func validateResponse(_ bytes: Data) throws -> Bool {
    let result = try privateJSONObject(bytes)
    var keys: Set<String> = ["version", "requestId", "op"]
    for key in [
      "version", "requestId", "op", "workspaceId", "jobId", "channelId", "networkVersion",
    ] {
      if let expected = object[key] as? String {
        keys.insert(key)
        try require(result[key] as? String == expected, "Guest response binding differs.")
      }
    }
    if let error = result["error"] as? String {
      keys.insert("error")
      try require(
        [
          "invalid-request", "capacity", "not-found", "conflict", "not-ready",
          "execution-failed", "internal-error", "workspace-missing",
        ].contains(error) || (op == "workspace.open" && error == "workspace-open-failed")
          || (error == "storage-full" && (
            op == "native.journal.manifest"
              || op == "native.journal.restore"
              || (op == "workspace.open" && object["journalBytes"] != nil)
              || op == "native.exchange"
          ))
          || (op == "workspace.close" && error == "workspace-scratch-retained"),
        "Unknown guest error.")
      if error == "workspace-open-failed" {
        keys.insert("workspaceOpenDiagnostic")
        try require(
          (result["workspaceOpenDiagnostic"] as? String)?.range(
            of: #"^\#(GuestDeathConsole.workspaceOpenFault)\z"#, options: .regularExpression) != nil,
          "Invalid guest workspace open failure.")
      }
      if op == "workspace.open" && error == "capacity", let diagnostic = result["workspaceOpenDiagnostic"] {
        keys.insert("workspaceOpenDiagnostic")
        try require(
          (diagnostic as? String)?.range(
            of: #"^\#(GuestDeathConsole.workspaceOpenCapacity)\z"#, options: .regularExpression) != nil,
          "Invalid guest workspace capacity refusal.")
      }
      if op == "workspace.open" && error == "storage-full" {
        keys.formUnion(["workspaceOpenDiagnostic", "scratchBytes"])
        try require(["admission:scratch-reserve", "admission:journal-limit"].contains(
          result["workspaceOpenDiagnostic"] as? String ?? ""),
          "Invalid journal scratch refusal.")
        _ = try boundedInteger(result["scratchBytes"], maximum: 3 * maxNativeJournalBytes,
          minimum: workspaceLimit)
      }
      if let termination = result["admissionTermination"] as? [String: Any] {
        keys.insert("admissionTermination")
        try require(
          op == "native.exchange" && object["frame"] is NSNull && error == "execution-failed"
            && Set(termination.keys).isSubset(of: ["stage", "exitCode", "signal", "stderr"])
            && ["launch", "bind", "early-exit"].contains(termination["stage"] as? String ?? "")
            && (termination["exitCode"] == nil || termination["signal"] == nil),
          "Invalid native admission termination.")
        if let status = termination["exitCode"] {
          _ = try boundedInteger(status, maximum: 255)
        }
        if let signal = termination["signal"] {
          _ = try boundedInteger(signal, maximum: 127, minimum: 1)
        }
        if let stderr = termination["stderr"] {
          try require(
            ["runtime-failed", "unclassified"].contains(stderr as? String ?? ""),
            "Invalid native admission stderr classification.")
        }
      }
    } else {
      switch op {
      case "readiness", "readiness.networkless", "readiness.orchestration", "readiness.native",
        "readiness.nativeJournal":
        keys.insert("ready")
        try require(try boolean(result["ready"]), "Production guest relay is not ready.")
        if op == "readiness.native", let sdkCache = result["sdkCache"] {
          keys.insert("sdkCache")
          try require(try boolean(sdkCache), "Invalid native SDK cache capability.")
        }
        if op == "readiness.native" {
          for capability in ["memoryAdmission", "warmAdmission", "residentAdmission", "contextTiers"]
            where result[capability] != nil {
            keys.insert(capability)
            try require(try boolean(result[capability]), "Invalid native admission capability.")
          }
        }
        if op == "readiness.nativeJournal", object["journalRouting"] != nil {
          keys.insert("journalRouting")
          try require(try boolean(result["journalRouting"]), "Native journal routing is unavailable.")
        }
      case "native.claim":
        keys.insert("claimed")
        if try !boolean(result["claimed"]) {
          keys.insert("refusal")
          try require(
            [
              "workspace-missing", "native-job-missing", "idle-expired", "not-warm",
              "not-prepared", "preempted", "job-mismatch", "workspace-retired",
              "job-cancelled", "job-settled", "job-expired", "engine-unavailable",
              "channel-unavailable", "conflicting-job",
            ].contains(result["refusal"] as? String ?? ""),
            "Invalid native claim refusal.")
        }
      case "workspace.open":
        keys.insert("opened")
        try require(try boolean(result["opened"]), "Workspace was not opened.")
        if let capability = result["scratchKeepalive"] {
          keys.insert("scratchKeepalive")
          try require(try boolean(capability), "Invalid scratch renewal capability.")
        }
        if object["journalBytes"] != nil {
          keys.formUnion(["scratchBytes", "journalLimitBytes"])
          let scratchBytes = try boundedInteger(result["scratchBytes"], maximum: maxNativeJournalBytes,
            minimum: workspaceLimit)
          _ = try boundedInteger(result["journalLimitBytes"], maximum: scratchBytes, minimum: 1)
        }
      case "workspace.keepalive":
        keys.insert("retained")
        try require(try boolean(result["retained"]), "Workspace ownership was not renewed.")
      case "workspace.write":
        keys.formUnion(["nextOffset", "complete"])
        let total = try boundedInteger(object["totalBytes"], maximum: workspaceLimit)
        let expected =
          try boundedInteger(object["offset"], maximum: total) + chunk(object["data"]).count
        let next = try boundedInteger(result["nextOffset"], maximum: total)
        try require(
          next == expected && boolean(result["complete"]) == (next == total),
          "Guest did not acknowledge the exact transferred bytes.")
      case "workspace.read", "workspace.output":
        keys.formUnion(["data", "eof", "totalBytes"])
        let total = try boundedInteger(
          result["totalBytes"], maximum: op == "workspace.output" ? 65536 : workspaceLimit)
        let offset = try boundedInteger(object["offset"], maximum: total)
        let data = try chunk(result["data"])
        let limit = try boundedInteger(object["limit"], maximum: chunkLimit)
        let eof = try boolean(result["eof"])
        let atEnd = offset + data.count == total
        // A running job can have no currently buffered output without reaching EOF.
        try require(
          data.count <= limit && offset + data.count <= total
            && (eof ? atEnd : op == "workspace.output" || !atEnd),
          "Invalid returned file chunk.")
      case "native.journal.read":
        keys.formUnion(["data", "eof", "totalBytes"])
        let offset = try journalOffset(object["offset"])
        let limit = try boundedInteger(object["limit"], maximum: chunkLimit, minimum: 1)
        _ = try journalChunkEnd(result, offset: offset, limit: limit)
      case "native.journal.manifest":
        keys.formUnion(["leaseId", "sdkSessionId", "files"])
        guard let files = result["files"] as? [[String: Any]],
          result["leaseId"] as? String == object["leaseId"] as? String,
          canonicalUUID(result["sdkSessionId"]), files.count == 2,
          Set(files.compactMap { $0["name"] as? String }) == ["events.jsonl", "workspace.yaml"]
        else { throw WorkerError.refused("Invalid SDK journal manifest.") }
        var extent = 0
        for file in files {
          let digest = file["sha256"] as? String ?? ""
          let fields = Set(file.keys)
          try require((fields == ["name", "bytes", "sha256"]
            || fields == ["name", "bytes", "sha256", "prefix"]) && digest.utf8.count == 64
            && digest.allSatisfy({ "0123456789abcdef".contains($0) }),
            "Invalid SDK journal file manifest.")
          let bytes = try boundedInteger(file["bytes"], maximum: maxNativeJournalBytes, minimum: 1)
          if fields.contains("prefix") {
            guard let prefix = file["prefix"] as? [String: Any],
              Set(prefix.keys) == ["bytes", "sha256", "tailSha256", "recordBoundary"]
            else { throw WorkerError.refused("Invalid SDK journal prefix manifest.") }
            _ = try boolean(prefix["recordBoundary"])
            _ = try boundedInteger(prefix["bytes"], maximum: bytes - 1, minimum: 1)
            for key in ["sha256", "tailSha256"] {
              let seal = prefix[key] as? String ?? ""
              try require(seal.utf8.count == 64 && seal.allSatisfy({ "0123456789abcdef".contains($0) }),
                "Invalid SDK journal prefix checksum.")
            }
          }
          extent += bytes
        }
        try require(extent <= maxNativeJournalBytes, "SDK journal manifest exceeds scratch capacity.")
      case "native.journal.restore":
        keys.formUnion(["nextOffset", "complete"])
        guard let record = object["chunk"] as? [String: Any]
        else { throw WorkerError.refused("Invalid SDK journal restore chunk.") }
        let offset = try journalOffset(object["offset"], chunkBytes: journalRestoreChunkLimit)
        let total = try boundedInteger(
          record["totalBytes"], maximum: maxNativeJournalBytes, minimum: offset + 1)
        let end = offset + min(journalRestoreChunkLimit, total - offset)
        let next = try boundedInteger(result["nextOffset"], maximum: maxNativeJournalBytes)
        let complete = try boolean(result["complete"])
        try require(next == end && complete == boolean(record["eof"]),
          "Guest did not acknowledge the exact SDK journal bytes.")
      case "workspace.edit":
        keys.insert("writtenBytes")
        _ = try boundedInteger(result["writtenBytes"], maximum: 2 * 1024 * 1024 + chunkLimit)
      case "workspace.execute", "workspace.executeLocal", "orchestration.start", "native.start":
        keys.insert("accepted")
        try require(try boolean(result["accepted"]), "Guest did not accept execution.")
      case "native.exchange":
        keys.formUnion(["admitted", "frame"])
        try require(Set(result.keys) == keys, "Unexpected guest response fields.")
        do {
          let admitted = try boolean(result["admitted"])
          if result["frame"] is NSNull { return true }
          guard admitted, let frame = result["frame"] as? [String: Any],
            let type = frame["type"] as? String, !type.isEmpty
          else { throw InvalidNativeSessionReply() }
          // The host runtime owns the event catalog. Check bounded evidence and
          // custody receipts without restricting additive events.
          if type == "activity", let exitCode = frame["shellExitCode"] {
            try require(frame["name"] as? String == "bash"
              && ["done", "failed"].contains(frame["status"] as? String ?? ""),
              "Invalid shell completion evidence.")
            _ = try boundedInteger(exitCode, maximum: 255)
          }
          if type == "continuationReady" {
            try require(canonicalUUID(frame["turnId"]),
              "Invalid native reply continuation receipt.")
            if let value = frame["failure"] {
              guard let failure = value as? [String: Any] else {
                throw WorkerError.refused("Invalid native continuation failure.")
              }
              let failureKeys: Set<String> = ["reason", "status"]
              let reason = failure["reason"] as? String ?? ""
              try require(failureKeys.isSubset(of: Set(failure.keys)) &&
                ["timeout", "stall", "stream_disconnected", "overloaded", "server_error",
                 "http_error", "sdk_error"].contains(reason),
                "Invalid native continuation failure.")
              if reason == "overloaded" {
                _ = try boundedInteger(failure["status"], maximum: 503, minimum: 503)
              } else if reason == "server_error" {
                _ = try boundedInteger(failure["status"], maximum: 599, minimum: 500)
              } else if reason == "http_error" || reason == "sdk_error" {
                if reason == "http_error" {
                  _ = try boundedInteger(failure["status"], maximum: 400, minimum: 400)
                } else {
                  try require(failure["status"] is NSNull, "Invalid native SDK status.")
                }
                guard let detail = failure["diagnostic"] as? [String: String],
                  Set(detail.keys) == ["name", "message", "code"],
                  detail["code"] == "invalid_request_error",
                  let name = detail["name"], name.utf8.count <= 64,
                  let message = detail["message"], message.utf8.count <= 800
                else { throw WorkerError.refused("Invalid native continuation diagnostic.") }
              } else if !(failure["status"] is NSNull) {
                _ = try boundedInteger(failure["status"], maximum: 599, minimum: 100)
              }
              if let timeout = failure["timeoutMs"] {
                _ = try boundedInteger(timeout, maximum: Int.max, minimum: 1)
              }
              if let inFlight = failure["sparkyExchangeInFlight"] {
                _ = try boolean(inFlight)
              }
            }
          }
          if type == "complete", let event = frame["continuationReplyEventId"] {
            try require(canonicalUUID(frame["turnId"]) && canonicalUUID(event),
              "Invalid native continuation reply binding.")
          }
          if type == "workspaceFileChunk" {
            try require(canonicalUUID(frame["turnId"]) && nativeCallID(frame["callId"]),
              "Invalid native workspace file receipt binding.")
            _ = try boundedInteger(frame["offset"], maximum: 8 * 1024 * 1024 - 1)
            if let refusal = frame["refusal"] {
              try require(frame["data"] == nil && frame["totalBytes"] == nil && boolean(refusal),
                "Invalid native workspace file refusal.")
            } else {
              _ = try boundedInteger(frame["totalBytes"], maximum: 8 * 1024 * 1024)
              _ = try chunk(frame["data"])
            }
          }
          if type == "parked" || type == "parkSkipped" {
            try require(canonicalUUID(frame["turnId"]),
              "Invalid native idle retention receipt.")
          }
          if type == "firstMessageSaved" {
            try require(
              canonicalUUID(frame["turnId"]) && canonicalUUID(frame["messageId"]),
              "Invalid native first-message save receipt.")
          }
          if type == "historyImported" || type == "historyTruncated" || type == "historyCompacted"
              || type == "historyForked" {
            if type == "historyTruncated" {
              _ = try boundedInteger(frame["eventsRemoved"], maximum: Int.max, minimum: 1)
            }
            if type == "historyForked" {
              try require(canonicalUUID(frame["sdkSessionId"]), "Invalid native journal fork ID.")
            }
            try require(canonicalUUID(frame["turnId"]),
              "Invalid native journal mutation receipt.")
          }
          if type == "journalOpenFailed" {
            try require(["create", "resume"].contains(frame["phase"] as? String ?? "")
              && ["provider_registry", "github_identity", "model_admission", "journal_state", "unexpected"]
                .contains(frame["reason"] as? String ?? ""), "Invalid native SDK journal open refusal.")
            if let errorClass = frame["errorClass"] {
              try require(["range", "type", "aborted", "error", "non_error"]
                .contains(errorClass as? String ?? ""), "Invalid SDK error class.")
            }
            if let rpcCode = frame["rpcCode"] {
              _ = try boundedInteger(rpcCode, maximum: 2_147_483_647, minimum: -2_147_483_647)
            }
            if let sdkCode = frame["sdkCode"] {
              try require(["authentication", "authorization", "context_limit", "policy", "query",
                "quota", "rate_limit", "session_limits"].contains(sdkCode as? String ?? ""),
                "Invalid SDK error code.")
            }
            if let httpStatus = frame["httpStatus"] {
              _ = try boundedInteger(httpStatus, maximum: 599, minimum: 100)
            }
            if let identity = frame["identityFailure"] {
              guard let failure = identity as? [String: Any],
                failure["endpoint"] as? String == "copilot_user",
                frame["reason"] as? String == "github_identity"
              else { throw WorkerError.refused("Invalid SDK identity failure.") }
              switch failure["kind"] as? String {
              case "http":
                try require(Set(failure.keys).isSubset(of: ["endpoint", "kind", "httpStatus", "bodyBytes", "bodyCode"]),
                  "Invalid SDK identity HTTP failure.")
                _ = try boundedInteger(failure["httpStatus"], maximum: 599, minimum: 400)
                _ = try boundedInteger(failure["bodyBytes"], maximum: 1024, minimum: 0)
                if let bodyCode = failure["bodyCode"] {
                  try require(["bad_credentials", "requires_authentication", "token_not_permitted",
                    "integration_not_permitted", "internal_server_error", "service_unavailable",
                    "bad_gateway", "gateway_timeout"].contains(bodyCode as? String ?? ""),
                    "Invalid SDK identity error code.")
                }
              case "network", "timeout":
                try require(Set(failure.keys) == ["endpoint", "kind"], "Invalid SDK identity transport failure.")
              default:
                try require(false, "Invalid SDK identity failure kind.")
              }
            }
          }
          if type == "prepareFailed" {
            try require(["session", "model-catalog", "github-catalog", "github-auth", "github-tools"]
                .contains(frame["phase"] as? String ?? ""), "Invalid native SDK preparation failure.")
          }
        } catch {
          throw InvalidNativeSessionReply()
        }
      case "orchestration.exchange":
        if let event = result["event"] as? [String: Any] {
          keys.insert("event")
          let previous = try boundedInteger(object["afterSequence"], maximum: Self.copilotEventLimit)
          let sequence = try boundedInteger(event["sequence"], maximum: Self.copilotEventLimit)
          guard Set(event.keys) == ["sequence", "text"], sequence == previous + 1,
            let text = event["text"] as? String, !text.isEmpty,
            text.utf8.count <= Self.copilotTextBytes
          else { throw WorkerError.refused("Invalid orchestration event.") }
        } else {
          keys.insert("complete")
          _ = try boolean(result["complete"])
        }
      case "workspace.status":
        keys.formUnion([
          "state", "settled", "executionSettled", "workspaceClosed", "exitCode", "textBytes",
          "textTruncated",
        ])
        let state = result["state"] as? String ?? ""
        try require(
          ["running", "exited", "cancelled", "failed"].contains(state), "Invalid execution state.")
        let settled = try boolean(result["settled"])
        let executionSettled = try boolean(result["executionSettled"])
        let workspaceClosed = try boolean(result["workspaceClosed"])
        if let full = result["journalStorageFull"] {
          keys.insert("journalStorageFull")
          try require(state == "failed" && boolean(full),
            "Invalid native journal storage failure.")
        }
        if let receipt = result["sdkCacheReceipt"] {
          keys.insert("sdkCacheReceipt")
          try require(executionSettled && state == "exited" && canonicalUUID(receipt),
            "Invalid native idle cache status.")
        }
        try require(state != "running" || !settled, "Running execution cannot claim settlement.")
        try require(
          (!settled || executionSettled) && (!workspaceClosed || (settled && executionSettled))
            && (state != "running" || (!executionSettled && !workspaceClosed))
            && (state != "cancelled" || workspaceClosed || !settled),
          "Invalid execution or workspace settlement.")
        if !(result["exitCode"] is NSNull) {
          _ = try boundedInteger(result["exitCode"], maximum: 255)
        }
        _ = try boundedInteger(result["textBytes"], maximum: 65536)
        _ = try boolean(result["textTruncated"])
      case "workspace.cancel":
        keys.formUnion(["cancelRequested", "settled"])
        try require(try boolean(result["cancelRequested"]), "Guest did not request cancellation.")
        _ = try boolean(result["settled"])
      case "workspace.close":
        keys.formUnion(["closing", "settled"])
        try require(try boolean(result["closing"]), "Guest did not request turn cleanup.")
        _ = try boolean(result["settled"])
      case "network.exchange":
        keys.insert("messages")
        let maximum = try boundedInteger(object["maxMessages"], maximum: 8, minimum: 1)
        try validateNetworkMessages(result["messages"], host: false, maximum: maximum)
      default: throw WorkerError.refused("Unknown response operation.")
      }
    }
    try require(Set(result.keys) == keys, "Unexpected guest response fields.")
    return result["error"] == nil
  }
}

func canonicalUUID(_ value: Any?) -> Bool {
  guard let text = value as? String else { return false }
  return text != "00000000-0000-0000-0000-000000000000"
    && UUID(uuidString: text)?.uuidString.lowercased() == text
}

func relativePath(_ value: Any?) -> Bool {
  guard let path = value as? String, !path.isEmpty, path.utf8.count <= 1024 else { return false }
  let parts = path.split(separator: "/", omittingEmptySubsequences: false)
  let first = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"
  let remaining = first + ".-"
  return parts.count <= 16
    && parts.allSatisfy { part in
      guard let initial = part.first, part.utf8.count <= 128, first.contains(initial) else {
        return false
      }
      return part.allSatisfy { remaining.contains($0) }
    }
}

func boundedInteger(_ value: Any?, maximum: Int, minimum: Int = 0) throws -> Int {
  guard let number = value as? NSNumber,
    CFGetTypeID(number) != CFBooleanGetTypeID(),
    !["f", "d"].contains(String(cString: number.objCType)),
    number.doubleValue == Double(number.intValue),
    number.intValue >= minimum, number.intValue <= maximum
  else { throw WorkerError.refused("Invalid private integer bound.") }
  return number.intValue
}

func boolean(_ value: Any?) throws -> Bool {
  guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
    throw WorkerError.refused("Private Boolean must not be a numeric alias.")
  }
  return number.boolValue
}

private func journalOffset(_ value: Any?, chunkBytes: Int = chunkLimit) throws -> Int {
  let offset = try boundedInteger(value, maximum: maxNativeJournalBytes - 1)
  try require(offset % chunkBytes == 0, "Invalid SDK journal chunk offset.")
  return offset
}

private func journalChunkEnd(
  _ object: [String: Any], offset: Int, limit: Int, restore: Bool = false
) throws -> Int {
  let chunkBytes = restore ? journalRestoreChunkLimit : chunkLimit
  let total = try boundedInteger(object["totalBytes"], maximum: maxNativeJournalBytes, minimum: offset + 1)
  let expected = min(chunkBytes, total - offset)
  let end = offset + expected
  try require(expected <= limit && boolean(object["eof"]) == (end == total),
    "Invalid SDK journal chunk extent.")
  if restore {
    try validateRestoreBase64(object["data"], count: expected)
  } else {
    try require(try chunk(object["data"]).count == expected, "Invalid SDK journal chunk extent.")
  }
  return end
}

private func validateRestoreBase64(_ value: Any?, count: Int) throws {
  guard let text = value as? String, text.utf8.count == 4 * ((count + 2) / 3),
    Data(base64Encoded: text)?.count == count
  else { throw WorkerError.refused("Invalid or excessive exact-byte chunk.") }
  let padding = (3 - count % 3) % 3
  if padding != 0 {
    // A canonical final sextet has zero unused bits.
    let last = text.utf8.dropLast(padding).last
    let allowed = padding == 1 ? "AEIMQUYcgkosw048" : "AQgw"
    try require(text.utf8.suffix(padding).allSatisfy { $0 == 61 }
      && last.map { allowed.utf8.contains($0) } == true,
      "Invalid or excessive exact-byte chunk.")
  }
}

func nativeGithubCredential(_ value: Any?) -> Bool {
  guard let github = value as? [String: Any], Set(github.keys) == ["kind", "token"],
    let kind = github["kind"] as? String,
    let pattern = [
      "member-oauth": "\\Agh[ou]_[A-Za-z0-9]+\\z",
      "delegated-copilot": "\\Agithub_pat_[A-Za-z0-9_]+\\z",
    ][kind],
    let token = github["token"] as? String, token.utf8.count <= 512
  else { return false }
  return token.range(of: pattern, options: .regularExpression) != nil
}

func nativeCallID(_ value: Any?) -> Bool {
  guard let id = value as? String, (1...128).contains(id.utf8.count) else { return false }
  return id.utf8.allSatisfy {
    (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0)
      || $0 == 45 || $0 == 95
  }
}

func chunk(_ value: Any?, maximum: Int = chunkLimit) throws -> Data {
  guard let text = value as? String, text.utf8.count <= 4 * ((maximum + 2) / 3),
    let bytes = Data(base64Encoded: text), bytes.count <= maximum,
    bytes.base64EncodedString() == text
  else { throw WorkerError.refused("Invalid or excessive exact-byte chunk.") }
  return bytes
}

final class FramedSocket {
  let fd: Int32
  private var end: UInt64

  init(_ fd: Int32, seconds: UInt64) throws {
    self.fd = fd
    self.end = DispatchTime.now().uptimeNanoseconds + seconds * 1_000_000_000
    var noSignal: Int32 = 1
    try require(
      setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size)) == 0
        && fcntl(fd, F_SETFL, O_NONBLOCK) == 0, "Cannot bound control I/O.")
  }

  enum EndOfStream: Error { case beforeFrame }

  enum InvalidFrame: String, LocalizedError {
    case size = "invalid-size"
    case prefix = "prefix-write-failed"

    var errorDescription: String? {
      switch self {
      case .size: return "Private frame exceeds its limit."
      case .prefix: return "Private control frame did not start."
      }
    }
  }

  enum Interruption: String, LocalizedError {
    case deadline = "deadline"
    case pollFailed = "poll-failed"
    case peerClosed = "peer-closed"

    var errorDescription: String? {
      switch self {
      case .deadline: return "Private control deadline expired."
      case .pollFailed: return "Private control poll failed."
      case .peerClosed: return "Private control peer closed."
      }
    }
  }

  func transfer(_ bytes: inout [UInt8], writing: Bool, readingHeader: Bool = false, offset: Int = 0) throws {
    var offset = offset
    while offset < bytes.count {
      let now = DispatchTime.now().uptimeNanoseconds
      guard now < end else { throw Interruption.deadline }
      var descriptor = pollfd(fd: fd, events: Int16(writing ? POLLOUT : POLLIN), revents: 0)
      let result = poll(&descriptor, 1, Int32(min((end - now) / 1_000_000 + 1, 65000)))
      if result < 0 && errno == EINTR { continue }
      if result == 0 { throw Interruption.deadline }
      if result < 0 { throw Interruption.pollFailed }
      let size = bytes.count - offset
      let count = bytes.withUnsafeMutableBytes {
        writing
          ? write(fd, $0.baseAddress!.advanced(by: offset), size)
          : read(fd, $0.baseAddress!.advanced(by: offset), size)
      }
      if count < 0 && (errno == EINTR || errno == EAGAIN) { continue }
      if count == 0 && readingHeader && offset == 0 { throw EndOfStream.beforeFrame }
      guard count > 0 else { throw Interruption.peerClosed }
      offset += count
    }
  }

  func readFrame(maximum: Int = frameLimit, renewingFor seconds: UInt64? = nil) throws -> Data {
    if let seconds {
      // The peer can close after writing a complete reply. Reset only the deadline.
      end = DispatchTime.now().uptimeNanoseconds + seconds * 1_000_000_000
    }
    var header = [UInt8](repeating: 0, count: 4)
    try transfer(&header, writing: false, readingHeader: true)
    let size = header.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
    guard size > 0 && size <= min(maximum, journalRestoreFrameLimit) else { throw InvalidFrame.size }
    var bytes = [UInt8](repeating: 0, count: Int(size))
    try transfer(&bytes, writing: false)
    return Data(bytes)
  }

  func writeFrame(_ data: Data) throws {
    try finishFrame(data, prefixWritten: 0)
  }

  // The VM owner can commit the first bytes without blocking on guest I/O.
  func startFrame(byteCount: Int, maximum: Int = frameLimit) throws -> Int {
    guard byteCount > 0 && byteCount <= maximum else { throw InvalidFrame.size }
    guard DispatchTime.now().uptimeNanoseconds < end else { throw Interruption.deadline }
    let count = withUnsafeBytes(of: UInt32(byteCount).bigEndian) {
      write(fd, $0.baseAddress!, $0.count)
    }
    guard count > 0 else { throw InvalidFrame.prefix }
    return count
  }

  func finishFrame(_ data: Data, prefixWritten: Int, maximum: Int = frameLimit) throws {
    guard !data.isEmpty && data.count <= maximum else { throw InvalidFrame.size }
    var bytes = [UInt8](withUnsafeBytes(of: UInt32(data.count).bigEndian) { Data($0) } + data)
    try transfer(&bytes, writing: true, offset: prefixWritten)
  }
}

struct WorkerBalloon {
  private static let step: UInt64 = 512 * 1024 * 1024
  private static let tolerance: UInt64 = 128 * 1024 * 1024
  private let capacity: UInt64
  private(set) var target: UInt64
  private var baseline: UInt64?
  private(set) var awaiting = false
  private var shrinking = false
  private var healthySamples = 0
  private var pendingSince: UInt64 = 0
  private var shrinkProposal: UInt64?
  private var lastSampleAt: UInt64?
  var awaitingShrink: Bool { awaiting && shrinking }

  init(capacity: UInt64) {
    self.capacity = capacity
    self.target = capacity
  }

  var memoryBudget: UInt64? {
    guard let requested = shrinkProposal ?? (awaitingShrink ? target : nil) else {
      return nil
    }
    return baseline.map { max(1, $0 - min($0, capacity - requested + Self.tolerance)) }
  }

  mutating func update(_ sample: GuestMemory?, hostPressured: Bool, now: UInt64) -> Bool {
    let previous = target
    if let sample {
      lastSampleAt = now
      if baseline == nil { baseline = sample.total }
      guard let baseline else { return false }
      let expected = baseline - min(baseline, capacity - target)
      if sample.total + Self.tolerance >= expected && sample.total <= expected + Self.tolerance {
        awaiting = false
      }
    }
    let needsMemory = sample.map {
      $0.stalled || $0.admissionPressure || $0.available * 100 <= $0.total * 15
    } ?? false
    let stale = lastSampleAt.map { now - $0 >= 30_000_000_000 } ?? false
    let unsettled = awaiting && now - pendingSince >= 30_000_000_000
    if let proposal = shrinkProposal {
      if needsMemory || now - pendingSince >= 30_000_000_000 {
        shrinkProposal = nil
      } else if sample?.budgetReady == true {
        shrinkProposal = nil
        target = proposal
      } else {
        return false
      }
    } else if awaitingShrink {
      guard unsettled, !hostPressured else { return false }
      // Cancel a stuck shrink without reopening admission until the guest
      // confirms the restored allocation.
      target = capacity
    } else if !hostPressured && (stale || unsettled) {
      // Stop stepping when feedback is lost. The ceiling is the boot allocation.
      target = capacity
    } else if awaiting {
      return false
    } else if needsMemory && !hostPressured && target < capacity {
      target += min(Self.step, capacity - target)
    } else if let sample, !needsMemory, target > WorkerMemoryEnvelope.floor,
      sample.available >= Self.step + max(512 * 1024 * 1024, sample.total / 4)
    {
      healthySamples += 1
      if healthySamples >= 3 {
        shrinkProposal = max(WorkerMemoryEnvelope.floor, target - Self.step)
        pendingSince = now
        healthySamples = 0
      }
    } else {
      healthySamples = 0
    }
    guard previous != target else { return false }
    shrinking = target < previous || awaitingShrink
    awaiting = true
    pendingSince = now
    healthySamples = 0
    return true
  }
}

enum GuestHandshakeStage: String {
  case socket = "handshake-socket"
  case clockSend = "handshake-clock-send"
  case encode = "handshake-encode"
  case write = "handshake-write"
  case read = "handshake-read"
  case eof = "handshake-eof"
  case clockReceive = "handshake-clock-receive"
  case validate = "handshake-validate"
  case notReady = "handshake-not-ready"
  case custody = "handshake-custody"
  case dispatchPrefix = "dispatch-prefix"
}

struct GuestHandshakeRefusal {
  let stage: String
  let field: String
  let reason: String
  var clockDiagnostic = ""

  func logMessage(boot: String, generation: UInt64) -> String {
    "Guest transport unavailable before member dispatch: stage=\(stage) field=\(field) reason=\(reason) boot=\(boot) generation=\(generation)\(clockDiagnostic)"
  }
}

struct GuestClockCorrectionSchedule {
  enum Outcome: Hashable { case busy, failed }
  private var nextAttempt: UInt64 = 0
  private var reported: Set<Outcome> = []

  mutating func begin(now: UInt64) -> Bool? {
    guard now >= nextAttempt else { return nil }
    let first = nextAttempt == 0
    nextAttempt = now + 60_000_000_000
    return first
  }

  mutating func record(_ outcome: Outcome) -> Bool {
    reported.insert(outcome).inserted
  }
}

func prepareGuestDispatch<T>(
  _ prepare: (inout GuestHandshakeStage, inout BootProofFailure?) throws -> T,
  reconnect: (GuestHandshakeRefusal) -> Void
) -> T? {
  var stage = GuestHandshakeStage.socket
  var proofFailure: BootProofFailure?
  func refuse(_ field: String, _ reason: String, clockDiagnostic: String = "") {
    reconnect(GuestHandshakeRefusal(
      stage: stage.rawValue, field: field, reason: reason, clockDiagnostic: clockDiagnostic))
  }
  do {
    return try prepare(&stage, &proofFailure)
  } catch FramedSocket.EndOfStream.beforeFrame where stage == .read {
    stage = .eof
    refuse("frame", "peer-closed")
  } catch let interruption as FramedSocket.Interruption {
    refuse("socket", interruption.rawValue)
  } catch let frame as FramedSocket.InvalidFrame {
    refuse("frame", frame.rawValue)
  } catch {
    if let proofFailure {
      refuse(proofFailure.field, proofFailure.reason, clockDiagnostic: proofFailure.clockDiagnostic)
    } else {
      switch stage {
      case .clockSend, .clockReceive: refuse("hostClock", "capture-failed")
      case .encode: refuse("frame", "encode-failed")
      case .notReady: refuse("ready", "false")
      case .custody: refuse("generation", "custody-revoked")
      case .validate: refuse("proof", "invalid")
      case .socket: refuse("socket", "setup-failed")
      case .read, .write, .eof, .dispatchPrefix: refuse("frame", "invalid-or-incomplete")
      }
    }
  }
  return nil
}

// Only this owner touches VM state. Socket I/O runs off the main queue.
final class WorkerControls {
  private let listener: Int32
  private let peer: PeerIdentity
  private var accepting: DispatchSourceRead?
  private var clients = Set<Int32>()
  private var stopped = false

  init(listener: Int32, peer: PeerIdentity) {
    self.listener = listener
    self.peer = peer
  }

  func start(dispatch: @escaping (ControlRequest, Int32) -> Void, failed: @escaping () -> Void) {
    let source = DispatchSource.makeReadSource(fileDescriptor: listener, queue: .main)
    source.setEventHandler {
      guard !self.stopped else { return }
      for _ in 0..<4 {
        let fd = accept(self.listener, nil, nil)
        if fd < 0 {
          if errno != EAGAIN && errno != EINTR { failed() }
          return
        }
        do {
          try authenticatePeer(fd, identity: self.peer)
          try require(self.clients.count < 4, "Worker control is at capacity.")
          self.clients.insert(fd)
          DispatchQueue.global().async {
            do {
              let request = try ControlRequest(
                FramedSocket(fd, seconds: 5).readFrame(maximum: journalRestoreFrameLimit))
              DispatchQueue.main.async {
                if self.stopped { self.complete(fd) } else { dispatch(request, fd) }
              }
            } catch let depth as PrivateJSONDepthError {
              self.reply(fd) {
                try JSONSerialization.data(withJSONObject: [
                  "version": workerVersion, "error": "request-too-deep", "path": depth.path,
                ], options: [.sortedKeys])
              }
            } catch {
              self.reply(fd) {
                try JSONSerialization.data(withJSONObject: [
                  "version": workerVersion, "error": "invalid-request",
                ], options: [.sortedKeys])
              }
            }
          }
        } catch { close(fd) }
      }
    }
    accepting = source
    source.resume()
  }

  func reply(_ client: Int32, payload: @escaping () throws -> Data, completed: (() -> Void)? = nil) {
    DispatchQueue.global().async {
      do { try FramedSocket(client, seconds: 5).writeFrame(try payload()) }
      catch { workerLog.error("Private control refusal could not be delivered.") }
      DispatchQueue.main.async {
        if let completed { completed() } else { self.complete(client) }
      }
    }
  }

  func refuseFilesystem(_ request: ControlRequest, client: Int32) {
    reply(client) { try request.notReady(filesystemBlocked: true) }
  }

  func complete(_ client: Int32) {
    if clients.remove(client) != nil { close(client) }
  }

  func stop() {
    stopped = true
    accepting?.cancel()
    accepting = nil
    for fd in clients { shutdown(fd, SHUT_RDWR) }
  }
}

struct WorkerMemorySample {
  let facts: [String: Int]
  let boot: Bool
  let sampleSeriesId: String
  let balloonTargetBytes: UInt64?
  let hostFreeBytes: UInt64?
  let sampleId = UUID().uuidString.lowercased()
  let sampledAtMs = Int(Date().timeIntervalSince1970 * 1000)

  var wire: [String: Any] {
    var result: [String: Any] = facts.mapValues { $0 as Any }
    result["boot"] = boot
    result["sampleSeriesId"] = sampleSeriesId
    result["balloonTargetBytes"] = balloonTargetBytes.map { $0 as Any } ?? NSNull()
    result["hostFreeBytes"] = hostFreeBytes.map { $0 as Any } ?? NSNull()
    result["sampleId"] = sampleId
    result["sampledAtMs"] = sampledAtMs
    return result
  }
}

private func hostFreeMemoryBytes() -> UInt64? {
  let host = mach_host_self()
  defer { mach_port_deallocate(mach_task_self_, host) }
  var stats = vm_statistics64_data_t()
  var count = mach_msg_type_number_t(
    MemoryLayout<vm_statistics64_data_t>.size / MemoryLayout<integer_t>.size)
  let status = withUnsafeMutablePointer(to: &stats) { pointer in
    pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
      host_statistics64(host, HOST_VM_INFO64, $0, &count)
    }
  }
  return status == KERN_SUCCESS ? UInt64(stats.free_count) * UInt64(vm_kernel_page_size) : nil
}

final class WorkerService: VMOwner {
  let listener: Int32
  let disk: Int32
  let peer: PeerIdentity
  let console: Pipe
  let rootCheck = RootCheckConsole()
  private var consoleReader: GuestConsoleReader?
  #if MEMBER_WORKER_TEST
  var proofConsole: (@Sendable (Data) -> Void)?
  var proofClockReady: (() -> Bool)?
  var proofStopped: ((Bool) -> Void)?
  #endif
  lazy var controls = WorkerControls(listener: listener, peer: peer)
  var guests: [Int32: VZVirtioSocketConnection] = [:]
  var startup = WorkerStartup(now: DispatchTime.now().uptimeNanoseconds)
  var bootConnection: VZVirtioSocketConnection?
  var bootProbePending = false
  var clockRefreshRequested = false
  private var clockCorrectionPending = false
  private var clockCorrectionSchedule = GuestClockCorrectionSchedule()
  private var powerPort: IONotificationPortRef?
  private var powerConnection: io_connect_t = 0
  private var powerNotifier: io_object_t = 0
  private var hostSleeping = false
  private var guestResuming = false
  private let maintenanceLog = Logger(subsystem: "ai.grogu.member-worker", category: "guest-disk")
  private let memoryLog = Logger(subsystem: "ai.grogu.member-worker", category: "guest-memory")
  private var balloonPolicy: WorkerBalloon?
  private var balloon: VZVirtioTraditionalMemoryBalloonDevice?
  private var hostPressure: DispatchSourceMemoryPressure?
  private var hostPressured = false
  private var memorySampleFailed = false
  private var memoryTelemetry: [WorkerMemorySample] = []
  private var nextMemoryTelemetryAt = DispatchTime(uptimeNanoseconds: 0)
  var memoryTelemetryDue: Bool { DispatchTime.now() >= nextMemoryTelemetryAt }
  private let memorySampleSeriesId = UUID().uuidString.lowercased()
  private var balloonUnsettled = 0
  private var maintenanceConnection: VZVirtioSocketConnection?
  private var maintenanceSequence = 0
  private var guestDiskWarnings = GuestDiskWarnings()
  private var lastHostDiskLow = false
  private var diskPressureSample: (pressure: GuestDiskWarnings.Pressure, expires: DispatchTime)?
  private var maintenanceProbeFailed = false
  private var networklessAdmitted = false
  private var orchestrationAdmitted = false
  private var recoveringGuestFault = false
  private let recordedDiskBoot: Bool
  var clockTransportAvailable: Bool { !hostSleeping && !guestResuming && vm.state == .running }
  override var starting: Bool { super.starting || !clockTransportAvailable || !startup.admitted }

  init(
    configuration: VZVirtualMachineConfiguration, listener: Int32, disk: Int32,
    peer: PeerIdentity, console: Pipe, recordedDiskBoot: Bool = false
  ) {
    self.listener = listener
    self.disk = disk
    self.peer = peer
    self.console = console
    self.recordedDiskBoot = recordedDiskBoot
    if !configuration.memoryBalloonDevices.isEmpty {
      balloonPolicy = WorkerBalloon(capacity: configuration.memorySize)
    }
    super.init(configuration: configuration, diskCustody: recordedDiskBoot ? .installed : .disposable)
  }

  @MainActor func run() {
    powerConnection = IORegisterForSystemPower(
      Unmanaged.passUnretained(self).toOpaque(), &powerPort,
      { context, _, message, argument in
        guard let context else { return }
        Unmanaged<WorkerService>.fromOpaque(context).takeUnretainedValue()
          .receivePowerMessage(message, argument: argument)
      }, &powerNotifier)
    guard powerConnection != 0, let powerPort else {
      vmStartPending = false
      finish(code: 69, message: "Host sleep notifications are unavailable.")
      return
    }
    IONotificationPortSetDispatchQueue(powerPort, .main)
    do {
      consoleReader = try makeConsoleReader()
    } catch {
      vmStartPending = false
      finish(code: 69, message: "Guest console reader is unavailable.")
      return
    }
    DispatchQueue.main.asyncAfter(deadline: DispatchTime(uptimeNanoseconds: startup.deadline)) {
      if !self.startup.hasAdmitted { self.finishBootTimeout() }
    }
    controls.start(dispatch: dispatch) {
      self.finish(code: 74, message: "Worker socket acceptance failed.")
    }
    startVM()
  }

  @MainActor func makeConsoleReader() throws -> GuestConsoleReader {
    let rootCheck = self.rootCheck
    let guestDeath = self.guestDeathConsole
    let receiptDisk = recordedDiskBoot ? disk : nil
    let bootId = startup.bootId
    let recover: @MainActor @Sendable () -> Void = { [weak self] in
      guard let self else { return }
      self.finish(
        code: 69, message: "Guest kernel panic. Worker will restart on demand.",
        supersedesGracefulStop: self.recoveringGuestFault)
    }
    let recoverUnrecoverableGuest: @MainActor @Sendable (String) -> Void = { [weak self] reason in
      guard let self, self.startup.hasAdmitted, !self.finishing else { return }
      self.recoveringGuestFault = true
      let cause: String
      switch reason {
      case "service-exit": cause = "Guest service exited unexpectedly"
      case "cold-start-deadline": cause = "Guest service generation missed its cold-start deadline"
      default: cause = "Guest engine stopped admitting work (\(reason))"
      }
      self.finish(
        code: 69, message: "\(cause). Worker will restart on demand after VM shutdown.",
        graceful: true, stopFailurePolicy: .recoverGuest)
    }
    let stopForFilesystem: @MainActor @Sendable (RootCheckConsole.Result) -> Void = { [weak self] result in
      self?.finish(code: 69, message: "Guest root check failed (\(result.rawValue)). Disk recovery is required.")
    }
    #if MEMBER_WORKER_TEST
    let proofConsole = self.proofConsole
    #endif
    return try GuestConsoleReader(descriptor: console.fileHandleForReading.fileDescriptor) { bytes in
      #if MEMBER_WORKER_TEST
      proofConsole?(bytes)
      #endif
      if let result = rootCheck.consume(bytes) {
        workerLog.notice("Guest root check: \(result.rawValue, privacy: .public)")
        if result == .error || result == .failed {
          DispatchQueue.main.async { stopForFilesystem(result) }
        }
      }
      for report in guestDeath.consume(bytes, onPanic: { reason, initExitCode in
        workerLog.fault("Guest kernel panic classification: \(reason.rawValue, privacy: .public)")
        if let initExitCode {
          let status = String(format: "0x%08x", initExitCode)
          workerLog.fault("Guest PID 1 wait status: \(status, privacy: .public)")
        }
        if let receiptDisk {
          do {
            try WorkerDiskBoot.recordPanic(
              receiptDisk, bootId: bootId, reason: reason,
              unixSeconds: Int64(Date().timeIntervalSince1970))
          } catch {
            workerLog.error("Could not persist the bounded guest panic receipt.")
          }
        }
        DispatchQueue.main.async(execute: recover)
      }, onUnrecoverableGuest: { reason in
        DispatchQueue.main.async { recoverUnrecoverableGuest(reason) }
      }) {
        if let receiptDisk, report.hasPrefix(GuestStorageFault.diagnosticPrefix),
          let fault = GuestStorageFault(rawValue: String(
            report.dropFirst(GuestStorageFault.diagnosticPrefix.count)))
        {
          do {
            try WorkerDiskBoot.recordStorageFault(
              receiptDisk, bootId: bootId, reason: fault,
              unixSeconds: Int64(Date().timeIntervalSince1970))
          } catch {
            workerLog.error("Could not persist the bounded guest storage fault receipt.")
          }
        }
        if report.hasPrefix("GROGU_") {
          workerLog.notice("Guest diagnostic: \(report, privacy: .public)")
        } else {
          workerLog.error("Guest death receipt: \(report, privacy: .public)")
        }
      }
    }
  }

  private func receivePowerMessage(_ message: UInt32, argument: UnsafeMutableRawPointer?) {
    // IOMessage.h macros are not imported by Swift.
    switch message {
    case 0xe0000270: // kIOMessageCanSystemSleep
      IOAllowPowerChange(powerConnection, Int(bitPattern: argument))
    case 0xe0000280: // kIOMessageSystemWillSleep
      hostSleeping = true
      IOAllowPowerChange(powerConnection, Int(bitPattern: argument))
    case 0xe0000300: // kIOMessageSystemHasPoweredOn
      hostSleeping = false
      refreshGuestClock()
    default: break
    }
  }

  // Resume through the owner so no stale clock proof survives the completion.
  func resumeGuest(completion: @escaping (Result<Void, Error>) -> Void) {
    guard !guestResuming && !finishing else {
      completion(.failure(WorkerError.refused("Guest resume is unavailable.")))
      return
    }
    guestResuming = true
    vm.resume { result in
      self.guestResuming = false
      if case .success = result { self.refreshGuestClock() }
      completion(result)
    }
  }

  func refreshGuestClock() {
    guard !finishing else { return }
    let wasAdmitted = startup.admitted
    if startup.refreshClock(now: DispatchTime.now().uptimeNanoseconds) {
      clockCorrectionSchedule = GuestClockCorrectionSchedule()
      clockRefreshRequested = false
      if let bootConnection {
        shutdown(bootConnection.fileDescriptor, SHUT_RDWR)
        self.bootConnection = nil
      }
      bootProbePending = false
      diskPressureSample = nil
      if let maintenanceConnection {
        shutdown(maintenanceConnection.fileDescriptor, SHUT_RDWR)
      }
      if wasAdmitted {
        let deadline = startup.deadline
        DispatchQueue.main.asyncAfter(deadline: DispatchTime(uptimeNanoseconds: deadline)) {
          if !self.finishing && !self.startup.admitted && self.startup.deadline == deadline {
            self.finishBootTimeout()
          }
        }
      }
    } else if startup.phase == .clock && bootProbePending {
      clockRefreshRequested = true
    }
    probeBoot()
  }

  private func correctGuestClock(_ drift: BootProofFailure, boot: BootExchange, generation: UInt64) {
    guard !starting && !finishing && !clockCorrectionPending,
      startup.generation == generation, startup.clockEpoch == boot.clock?.sample.unixNs,
      let correction = try? startup.clockCorrection(),
      let device = vm.socketDevices.first as? VZVirtioSocketDevice,
      let first = clockCorrectionSchedule.begin(now: DispatchTime.now().uptimeNanoseconds)
    else { return }
    clockCorrectionPending = true
    if first {
      workerLog.notice("Admitted guest clock drift detected: field=\(drift.field, privacy: .public) reason=\(drift.reason, privacy: .public) boot=\(boot.bootId, privacy: .public) generation=\(generation, privacy: .public)\(drift.clockDiagnostic, privacy: .public)")
    }
    var connecting = true
    DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(5)) {
      guard connecting else { return }
      connecting = false
      self.clockCorrectionPending = false
      if self.startup.generation == generation && self.clockCorrectionSchedule.record(.failed) {
        workerLog.error("Admitted guest clock correction connection timed out.")
      }
    }
    device.connect(toPort: guestPort) { result in
      guard connecting, !self.finishing, self.startup.generation == generation else {
        if connecting { self.clockCorrectionPending = false }
        connecting = false
        if case .success(let connection) = result { connection.close() }
        return
      }
      connecting = false
      guard case .success(let connection) = result else {
        self.clockCorrectionPending = false
        if self.clockCorrectionSchedule.record(.failed) {
          workerLog.error("Admitted guest clock correction connection failed.")
        }
        return
      }
      self.bootConnection = connection
      DispatchQueue.global().async {
        var failure: BootProofFailure?
        let result = Result {
          let socket = try FramedSocket(connection.fileDescriptor, seconds: 5)
          let sent = try HostClockSample.capture()
          try socket.writeFrame(correction.request(sent))
          let reply = try socket.readFrame(maximum: bootFrameLimit)
          return try correction.validate(reply, sent: sent, received: HostClockSample.capture()) {
            failure = $0
          }
        }
        let diagnostic = failure.map { " field=\($0.field) reason=\($0.reason)\($0.clockDiagnostic)" } ?? ""
        DispatchQueue.main.async {
          connection.close()
          self.clockCorrectionPending = false
          guard !self.finishing, self.startup.generation == generation else { return }
          self.bootConnection = nil
          do {
            let proof = try result.get()
            let now = DispatchTime.now().uptimeNanoseconds
            if case .clockDeferred = proof.result, now < proof.expiresAt {
              if self.clockCorrectionSchedule.record(.busy) {
                workerLog.notice("Admitted guest clock correction deferred: clock-busy.")
              }
              return
            }
            try self.startup.acceptClockCorrection(proof, now: now)
            self.clockCorrectionSchedule = GuestClockCorrectionSchedule()
            workerLog.notice("Admitted guest clock correction confirmed: boot=\(boot.bootId, privacy: .public) generation=\(generation, privacy: .public)")
          } catch {
            if self.clockCorrectionSchedule.record(.failed) {
              workerLog.error("Admitted guest clock correction was not confirmed.\(diagnostic, privacy: .public)")
            }
          }
        }
      }
    }
  }

  override func started() {
    if balloonPolicy != nil {
      guard let balloon = vm.memoryBalloonDevices.first as? VZVirtioTraditionalMemoryBalloonDevice
      else {
        finish(code: 69, message: "The worker memory balloon is unavailable.", graceful: true)
        return
      }
      self.balloon = balloon
      let source = DispatchSource.makeMemoryPressureSource(
        eventMask: [.normal, .warning, .critical], queue: .main)
      hostPressure = source
      source.setEventHandler { [weak self] in
        guard let self, let events = self.hostPressure?.data else { return }
        self.hostPressured = events.contains(.warning) || events.contains(.critical)
      }
      source.resume()
    }
    probeBoot()
  }

  func sampleHostDiskLow() -> Bool? {
    do {
      return try hostDiskAvailableBytes(disk) < hostDiskAdmissionFloorBytes
    } catch {
      maintenanceLog.error("Host disk space is unavailable. Keeping the last known disk pressure.")
      return nil
    }
  }

  func recordMaintenance(_ status: GuestMaintenance, hostDiskLow: Bool?) {
    let interval = balloonPolicy == nil && !startup.supportsHostDiskPressure ? 300 : 5
    if let hostDiskLow { lastHostDiskLow = hostDiskLow }
    let available = status.freeBytes + status.reclaimableWarmBytes
    let warnings = guestDiskWarnings.sample(
      freeBytes: available, spaceBlocked: status.spaceBlocked || lastHostDiskLow)
    if let pressure = guestDiskWarnings.pressure {
      diskPressureSample = (pressure, .now() + .seconds(interval + 10))
    }
    if status.sequence > maintenanceSequence {
      maintenanceSequence = status.sequence
      if status.result == .failed {
        maintenanceLog.error("Guest disk cleanup failed; \(status.freeBytes, privacy: .public) bytes free.")
      } else {
        maintenanceLog.notice(
          "Guest disk cleanup: \(status.result.rawValue, privacy: .public); \(status.freeBytes, privacy: .public) bytes free.")
      }
    }
    if let tier = warnings.due {
      switch tier {
      case .warning:
        maintenanceLog.notice(
          "Guest disk below the work margin; \(available, privacy: .public) bytes free after reclaimable warm work.")
      case .critical:
        if lastHostDiskLow {
          maintenanceLog.error("Mac disk space is below the 10 GiB floor for new guest work.")
        } else {
          maintenanceLog.error(
            "Guest disk space is blocking work or critically low; \(available, privacy: .public) bytes free after reclaimable warm work.")
        }
      }
    }
    if warnings.recovered {
      maintenanceLog.notice("Guest disk recovered above the warning threshold.")
    }
  }

  func scheduleMaintenanceProbe() {
    let interval = balloonPolicy == nil && !startup.supportsHostDiskPressure ? 300 : 5
    DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(interval)) { self.probeMaintenance() }
  }

  private func recordMemory(_ sample: GuestMemory?) {
    guard var policy = balloonPolicy, let balloon else { return }
    if sample == nil && !memorySampleFailed {
      memoryLog.error("Authenticated guest memory sample is unavailable.")
    }
    memorySampleFailed = sample == nil
    let wasAwaiting = policy.awaiting
    if policy.update(sample, hostPressured: hostPressured, now: DispatchTime.now().uptimeNanoseconds) {
      balloon.targetVirtualMachineMemorySize = policy.target
      memoryLog.notice("Requested guest memory target \(policy.target, privacy: .public) bytes.")
      balloonUnsettled = 0
    } else if policy.awaiting {
      balloonUnsettled += 1
      if balloonUnsettled == 6 {
        if policy.awaitingShrink {
          memoryLog.error(
            "Guest has not confirmed the shrink. Workspace admission remains paused. Check the balloon driver and recycle the worker if it does not recover.")
        } else {
          memoryLog.error("Guest has not confirmed the last memory target.")
        }
      }
    } else if wasAwaiting, let sample {
      memoryLog.notice("Guest confirmed memory target with \(sample.total, privacy: .public) bytes usable.")
    }
    balloonPolicy = policy
  }

  func recordMemoryTelemetry(_ sample: [String: Int]?) {
    let now = DispatchTime.now()
    guard let sample, now >= nextMemoryTelemetryAt else {
      return
    }
    let snapshot = WorkerMemorySample(
      facts: sample, boot: memoryTelemetry.isEmpty, sampleSeriesId: memorySampleSeriesId,
      balloonTargetBytes: balloonPolicy?.target, hostFreeBytes: hostFreeMemoryBytes())
    if memoryTelemetry.count == 2 { memoryTelemetry.removeLast() }
    memoryTelemetry.append(snapshot)
    nextMemoryTelemetryAt = now + .seconds(300)
  }

  private func probeMaintenance() {
    guard !finishing else { return }
    guard !starting,
      let device = vm.socketDevices.first as? VZVirtioSocketDevice,
      let exchange = try? startup.exchange(
        sampleMemory: balloonPolicy != nil, memoryBudget: balloonPolicy?.memoryBudget,
        hostDiskLow: startup.supportsHostDiskPressure ? sampleHostDiskLow() : nil,
        sampleMemoryTelemetry: memoryTelemetryDue)
    else { scheduleMaintenanceProbe(); return }
    let generation = startup.generation
    func complete(_ proof: BootProof?, reschedule: Bool = true) {
      guard !finishing else { return }
      guard !starting && generation == startup.generation else {
        if reschedule { scheduleMaintenanceProbe() }
        return
      }
      if let drift = proof?.clockDrift {
        correctGuestClock(drift, boot: exchange, generation: generation)
      }
      if let status = proof?.maintenance {
        maintenanceProbeFailed = false
        recordMaintenance(status, hostDiskLow: exchange.hostDiskLow)
      } else {
        diskPressureSample = nil
        if !maintenanceProbeFailed {
          maintenanceProbeFailed = true
          maintenanceLog.error("Authenticated guest disk status is unavailable.")
        }
      }
      let fresh = proof.map { DispatchTime.now().uptimeNanoseconds < $0.expiresAt } ?? false
      recordMemory(fresh ? proof?.memory : nil)
      if fresh { recordMemoryTelemetry(proof?.memoryTelemetry) }
      if reschedule { scheduleMaintenanceProbe() }
    }
    var connecting = true
    DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(5)) {
      guard connecting else { return }
      connecting = false
      complete(nil, reschedule: false)
    }
    device.connect(toPort: guestPort) { result in
      guard connecting && !self.finishing else {
        if case .success(let connection) = result { connection.close() }
        if !self.finishing { self.scheduleMaintenanceProbe() }
        return
      }
      connecting = false
      guard case .success(let connection) = result else { complete(nil); return }
      self.maintenanceConnection = connection
      DispatchQueue.global().async {
        let proof: BootProof?
        do {
          let socket = try FramedSocket(connection.fileDescriptor, seconds: 5)
          let sent = try HostClockSample.capture()
          try socket.writeFrame(exchange.request(sent))
          let bytes = try socket.readFrame(maximum: bootFrameLimit)
          proof = try exchange.validate(bytes, sent: sent, received: HostClockSample.capture())
        } catch {
          proof = nil
        }
        DispatchQueue.main.async {
          connection.close()
          self.maintenanceConnection = nil
          complete(proof)
        }
      }
    }
  }

  func finishBootTimeout() {
    let phase = vmStartPending ? "vm-start" : startup.phase.rawValue
    if phase == "hello", let result = rootCheck.seal(), result == .error || result == .failed {
      finish(code: 124, message: "Worker boot deadline expired (\(phase), \(result.rawValue)).")
      return
    }
    finish(code: 124, message: "Worker boot deadline expired (\(phase)).")
  }

  func dispatch(_ request: ControlRequest, client: Int32) {
    guard !finishing else {
      complete(client)
      return
    }
    if request.op == "readiness.disk" {
      let pressure = diskPressureSample.flatMap {
        !starting && DispatchTime.now() < $0.expires ? $0.pressure : nil
      }
      DispatchQueue.global().async {
        do {
          try FramedSocket(client, seconds: 5).writeFrame(request.diskPressure(pressure))
        } catch {
          FileHandle.standardError.write(Data("Worker disk pressure could not be delivered.\n".utf8))
        }
        DispatchQueue.main.async { self.complete(client) }
      }
      return
    }
    if starting || (request.requiresOrchestrationAdmission && !orchestrationAdmitted)
      || (request.op == "workspace.executeLocal" && !networklessAdmitted)
      || (request.expectedBootGeneration.map { $0 != startup.bootId } ?? false)
    {
      refuseUnavailable(request, client: client)
      return
    }
    guard let device = vm.socketDevices.first as? VZVirtioSocketDevice else {
      reconnect(request, client: client, stage: "transport")
      return
    }
    let memoryTelemetry = request.includeMemoryTelemetry ? self.memoryTelemetry : []
    var connecting = true
    DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(5)) {
      guard connecting, !self.finishing else { return }
      connecting = false
      self.reconnect(request, client: client, stage: "connect-timeout")
    }
    device.connect(toPort: guestPort) { result in
      guard connecting else {
        if case .success(let connection) = result { connection.close() }
        return
      }
      connecting = false
      guard !self.finishing else {
        if case .success(let connection) = result { connection.close() }
        self.complete(client)
        return
      }
      switch result {
      case .failure: self.reconnect(request, client: client, stage: "connect")
      case .success(let connection):
        self.guests[client] = connection
        let boot: BootExchange
        let clockGeneration = self.startup.generation
        do { boot = try self.startup.exchange(control: true) }
        catch {
          self.reconnect(request, client: client, stage: "boot-custody")
          return
        }
        DispatchQueue.global().async {
          let sendTransitRequestId = request.sendTransitRequestId
          guard let (guest, proof, prefixWritten, frameFromReadyNs, readyRoundTripNs) =
            prepareGuestDispatch({ stage, failure in
            let guest = try FramedSocket(connection.fileDescriptor, seconds: 5)
            stage = .clockSend
            let sent = try HostClockSample.capture()
            stage = .encode
            let requestFrame = try boot.request(sent)
            stage = .write
            try guest.writeFrame(requestFrame)
            stage = .read
            let ready = try guest.readFrame(maximum: bootFrameLimit)
            stage = .clockReceive
            let received = try HostClockSample.capture()
            stage = .validate
            let proof = try boot.validate(ready, sent: sent, received: received) { failure = $0 }
            stage = .notReady
            guard case .ready(true) = proof.result else {
              throw WorkerError.refused("Guest lost admitted boot readiness.")
            }
            stage = .custody
            let (prefixWritten, frameStarted) = try DispatchQueue.main.sync {
              if self.finishing {
                failure = BootProofFailure(field: "workerState", reason: "finishing")
              } else if self.starting {
                failure = BootProofFailure(field: "workerState", reason: "starting")
              } else if self.startup.generation != clockGeneration {
                failure = BootProofFailure(field: "generation", reason: "changed")
              } else if DispatchTime.now().uptimeNanoseconds >= proof.expiresAt {
                failure = BootProofFailure(field: "expiresAt", reason: "deadline")
              }
              try require(failure == nil, "Worker boot custody was revoked.")
              if let drift = proof.clockDrift {
                self.correctGuestClock(drift, boot: boot, generation: clockGeneration)
              }
              stage = .dispatchPrefix
              let frameStarted = sendTransitRequestId.map { _ in DispatchTime.now().uptimeNanoseconds }
              return (try guest.startFrame(
                byteCount: request.bytes.count, maximum: request.requestFrameLimit), frameStarted)
            }
            return (guest, proof, prefixWritten, frameStarted.map { $0 - sent.monotonicNs },
                    received.monotonicNs - sent.monotonicNs)
          }, reconnect: { refusal in
            DispatchQueue.main.async {
              self.reconnect(request, client: client, refusal: refusal,
                             boot: boot.bootId, generation: clockGeneration)
            }
          }) else { return }
          let exchange = request.exchangeWithGuest(
            write: {
              try guest.finishFrame(
                $0, prefixWritten: prefixWritten, maximum: request.requestFrameLimit)
            },
            read: { try request.readGuestReply(from: guest) },
            toClient: client, bootGeneration: boot.bootId, memoryTelemetry: memoryTelemetry
          ) { accepted in
            try DispatchQueue.main.sync {
              try require(
                !self.finishing && self.startup.hasAdmitted
                  && self.startup.bootId == boot.bootId,
                "Worker boot custody was revoked before reply.")
              if request.isOptionalReadiness || request.requiresOrchestrationAdmission {
                try require(DispatchTime.now().uptimeNanoseconds < proof.expiresAt,
                            "Worker boot custody was revoked before reply.")
              }
              if request.op == "readiness.networkless" { self.networklessAdmitted = accepted }
              if request.op == "readiness.orchestration" { self.orchestrationAdmitted = accepted }
            }
          }
          if let sendTransitRequestId, let frameFromReadyNs {
            workerLog.notice("GROGU_SEND_TRANSIT_HOST:\(boot.bootId, privacy: .public):\(request.requestId, privacy: .public):\(sendTransitRequestId, privacy: .public):\(frameFromReadyNs, privacy: .public):\(readyRoundTripNs, privacy: .public)")
          }
          switch exchange {
          case .settled(let delivered):
            if !delivered {
              workerLog.notice("Settled guest reply could not be delivered to its host client.")
            }
            DispatchQueue.main.async { self.complete(client) }
          case .refuseClient:
            DispatchQueue.main.async {
              guard !self.finishing else { return }
              self.guests.removeValue(forKey: client)?.close()
              self.refuseUnavailable(request, client: client)
            }
          case .closeUnconfirmed(let reason, let replyWaitMs):
            workerLog.error("Workspace close unconfirmed: phase=reply reason=\(reason, privacy: .public) waitMs=\(replyWaitMs) requestId=\(request.requestId, privacy: .public) boot=\(boot.bootId, privacy: .public)")
            DispatchQueue.main.async {
              guard !self.finishing else { return }
              self.guests.removeValue(forKey: client)?.close()
              self.controls.reply(client, payload: request.closeUnconfirmed) { self.complete(client) }
            }
          case .finishVM(let error):
            DispatchQueue.main.async {
              self.finishUnsettledExchange(request, client: client, error: error)
            }
          }
        }
      }
    }
  }

  func finishUnsettledExchange(_ request: ControlRequest, client: Int32, error: Error) {
    guard !finishing else { return }
    let exitCode: Int32 = 70
    if request.op == "native.start" {
      do {
        let reply = try request.nativeStartTermination(error, exitCode: exitCode)
        try FramedSocket(client, seconds: 1).writeFrame(reply)
      } catch {
        workerLog.notice("Native start termination could not be delivered to its host client.")
      }
    }
    // Revoke admission without replaying the request or discarding live filesystem writes.
    finish(
      code: exitCode,
      message: "Guest exchange or job settlement is unconfirmed (\(request.op)): \(error.localizedDescription)",
      graceful: true, stopFailurePolicy: .recoverGuest)
  }

  private func reconnect(_ request: ControlRequest, client: Int32, stage: String) {
    let refusal = GuestHandshakeRefusal(
      stage: stage, field: stage == "boot-custody" ? "generation" : "socket",
      reason: stage == "connect-timeout" ? "deadline" : "unavailable")
    reconnect(request, client: client, refusal: refusal, boot: startup.bootId, generation: startup.generation)
  }

  private func reconnect(
    _ request: ControlRequest, client: Int32, refusal: GuestHandshakeRefusal,
    boot: String, generation: UInt64
  ) {
    workerLog.error("\(refusal.logMessage(boot: boot, generation: generation), privacy: .public)")
    guard !finishing else {
      complete(client)
      return
    }
    guests.removeValue(forKey: client)?.close()
    refuseUnavailable(request, client: client)
  }

  private func refuseUnavailable(_ request: ControlRequest, client: Int32) {
    controls.reply(client, payload: { try request.notReady() }) { self.complete(client) }
  }

  func complete(_ client: Int32) {
    guests.removeValue(forKey: client)?.close()
    controls.complete(client)
  }

  override func interruptIO() {
    startup.close()
    if let powerPort {
      IODeregisterForSystemPower(&powerNotifier)
      IONotificationPortDestroy(powerPort)
      IOServiceClose(powerConnection)
      self.powerPort = nil
    }
    hostPressure?.cancel()
    hostPressure = nil
    if let bootConnection { shutdown(bootConnection.fileDescriptor, SHUT_RDWR) }
    if let maintenanceConnection { shutdown(maintenanceConnection.fileDescriptor, SHUT_RDWR) }
    controls.stop()
    for connection in guests.values { shutdown(connection.fileDescriptor, SHUT_RDWR) }
  }

  func stopForRelease() {
    finish(code: 0, message: "Worker release shutdown requested.", graceful: true,
           stopFailurePolicy: .recoverGuest)
  }

  override func settle() {
    // The installer owns this disk even after confirmed VM destruction.
    // Process exit closes I/O descriptors only after pending work loses the VM.
    consoleReader?.finish()
    let check = rootCheck.seal()
    if recordedDiskBoot {
      do {
        // On fence persistence failure, retain the existing VM-owner interlock.
        if check == .error || check == .failed {
          try WorkerDiskBoot.recordFilesystemFailure(disk)
        } else if guestDeathConsole.sawWorkspaceIOFailure() {
          try WorkerDiskBoot.recordWorkspaceIOFailure(disk, unixSeconds: Int64(time(nil)))
        }
        try WorkerDiskBoot.settle(disk, cleanGuestShutdown: guestShutdownCompleted)
      }
      catch {
        workerLog.error("Worker disk stop record did not settle: \(error.localizedDescription, privacy: .public)")
        exit(70)
      }
    }
    #if MEMBER_WORKER_TEST
    proofStopped?(guestShutdownCompleted)
    #endif
    FileHandle.standardError.write(
      Data(
        "\(message) Worker stopped. Installed disk retained; member readiness is not implied.\n"
          .utf8))
    exit(exitCode)
  }

}

#if MEMBER_WORKER_SERVICE && !MEMBER_WORKER_TEST
  @main
  enum ProductionMemberWorker {
    static func main() {
      guard CommandLine.arguments.count == 1 else {
        FileHandle.standardError.write(
          Data("The installed member worker accepts no arguments.\n".utf8))
        exit(64)
      }
      do {
        try require(
          productionDistribution != nil,
          "Native candidate source qualification is absent. Worker boot is disabled.")
        try require(
          CommandLine.arguments[0] == workerBase + "/payload/worker"
            && getuid() == workerUID && geteuid() == workerUID && getgid() == workerUID
            && getegid() == workerUID && VZVirtualMachine.isSupported,
          "The worker requires its fixed unprivileged arm64 service identity.")
        let groups = try currentWorkerGroups()
        try admitWorkerGroups(
          groups, primary: getegid(), groupName: nativeGroupName,
          directMembers: nativeDirectMembers)
        let base = try openCustodyDirectory(workerBase)
        defer { close(base) }
        try inspectResource(base, owner: 0, group: workerUID, mode: 0o750, directory: true)
        let peer = try protectedPeer(base)
        let memberFilesRoot = try installedMemberFilesRoot(groups: groups, peer: peer)
        let payload = try openCustodyDirectory(workerBase + "/payload")
        defer { close(payload) }
        try inspectResource(payload, owner: 0, group: workerUID, mode: 0o750, directory: true)
        for name in ["worker", "kernel", "initrd", "seed.iso", "control.iso"] {
          let fd = openat(payload, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
          try require(fd >= 0, "A fixed production payload is absent.")
          defer { close(fd) }
          try inspectResource(
            fd, owner: 0, group: workerUID,
            mode: name == "worker" ? 0o550 : 0o440, directory: false)
        }
        let state = try openCustodyDirectory(workerBase + "/state")
        defer { close(state) }
        try inspectResource(state, owner: 0, group: workerUID, mode: 0o750, directory: true)
        let disk = try borrowDisk(state)
        let listener = try activatedListener(identity: peer)
        if try WorkerDiskBoot.filesystemBlocked(disk) {
          let controls = WorkerControls(listener: listener, peer: peer)
          controls.start(dispatch: controls.refuseFilesystem) {
            workerLog.error("Worker socket acceptance failed while the disk was fenced.")
            exit(74)
          }
          // There is no VM to settle; process exit releases the disk lock and sockets.
          withExtendedLifetime(controls) { dispatchMain() }
        }
        try prepareDiskForBoot(disk)
        // Claim before Virtualization can hand the disk to this launch's own VM helper.
        try WorkerDiskBoot.current().claim(disk)
        let console = Pipe()
        let configuration = try makeConfiguration(
          stage: URL(fileURLWithPath: workerBase + "/payload"),
          disk: URL(fileURLWithPath: "/dev/fd/\(disk)"), console: console, control: true,
          production: true, nativeNetwork: true, memory: .elastic, memberFilesRoot: memberFilesRoot)
        let service = WorkerService(
          configuration: configuration, listener: listener, disk: disk,
          peer: peer, console: console, recordedDiskBoot: true)
        var signals: [DispatchSourceSignal] = []
        for number in [SIGINT, SIGTERM, SIGUSR2] {
          signal(number, SIG_IGN)
          let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
          source.setEventHandler {
            if number == SIGUSR2 {
              service.stopForRelease()
            } else {
              service.finish(code: 128 + number, message: "Worker interrupted.", graceful: true)
            }
          }
          source.resume()
          signals.append(source)
        }
        DispatchQueue.main.async { service.run() }
        withExtendedLifetime((service, signals)) { dispatchMain() }
      } catch {
        workerLog.error("Worker refused: \(error.localizedDescription, privacy: .public)")
        FileHandle.standardError.write(Data("Worker refused: \(error.localizedDescription)\n".utf8))
        exit(69)
      }
    }
  }
#endif
