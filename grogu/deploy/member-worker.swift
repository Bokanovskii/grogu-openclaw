import CoreFoundation
import CryptoKit
import Darwin
import Foundation
import Virtualization
import os

let diskBytes: Int64 = 8 * 1024 * 1024 * 1024
let workerLog = Logger(subsystem: "ai.grogu.member-worker", category: "worker")
let request = Data("grogu-prototype-health-v1\n".utf8)
let response = Data("noble-arm64-networkless-v1\n".utf8)

enum WorkerError: Error, LocalizedError {
  case refused(String)
  case bootClockOutsideInterval
  var errorDescription: String? {
    switch self {
    case .refused(let message): return message
    case .bootClockOutsideInterval:
      return "Guest clock readback is outside the measured boot interval."
    }
  }
}

func require(_ condition: Bool, _ message: String) throws {
  guard condition else { throw WorkerError.refused(message) }
}

func inspectPrivate(_ url: URL, directory: Bool) throws {
  var info = stat()
  try require(lstat(url.path, &info) == 0, "A staging input is unavailable.")
  try require(
    info.st_uid == getuid() && (directory || info.st_nlink == 1)
      && info.st_mode & S_IFMT == (directory ? S_IFDIR : S_IFREG)
      && info.st_mode & 0o777 == (directory ? 0o700 : 0o600),
    "Staging requires private operator-owned directories and regular unlinked files."
  )
}

func reserveDisk(rootImage: URL, at url: URL) throws {
  let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  try require(fd >= 0, "Cannot create the exclusive prototype disk.")
  defer { close(fd) }
  // F_ALLOCATEALL refuses partial reservation. No truncate-only or sparse fallback is allowed.
  var allocation = fstore_t(
    fst_flags: UInt32(F_ALLOCATEALL), fst_posmode: F_PEOFPOSMODE,
    fst_offset: 0, fst_length: diskBytes, fst_bytesalloc: 0
  )
  try require(fcntl(fd, F_PREALLOCATE, &allocation) == 0, "Cannot reserve all 8 GiB on the host.")
  try require(ftruncate(fd, diskBytes) == 0, "Cannot set the fixed disk capacity.")
  let input = try FileHandle(forReadingFrom: rootImage)
  defer { try? input.close() }
  var copied: Int64 = 0
  while let data = try input.read(upToCount: 1024 * 1024), !data.isEmpty {
    copied += Int64(data.count)
    try require(copied <= diskBytes, "The root image exceeds 8 GiB.")
    try data.withUnsafeBytes { bytes in
      var offset = 0
      while offset < bytes.count {
        let count = write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
        try require(count > 0, "Cannot write the reserved disk.")
        offset += count
      }
    }
  }
  var info = stat()
  try require(fsync(fd) == 0 && fstat(fd, &info) == 0, "Cannot settle the disk reservation.")
  try require(
    info.st_size == diskBytes && Int64(info.st_blocks) * 512 >= diskBytes,
    "The host did not retain the complete 8 GiB reservation.")
}

enum WorkerMemoryEnvelope {
  case fixed
  case elastic

  static let floor: UInt64 = 2 * 1024 * 1024 * 1024
  static let hostReserve: UInt64 = 6 * 1024 * 1024 * 1024
  static let wireMaximum: Int = 9_007_199_254_740_991

  static func capacity(physicalMemory: UInt64) -> UInt64 {
    guard physicalMemory >= hostReserve + floor else { return 0 }
    let bootPage: UInt64 = 1024 * 1024
    return min(physicalMemory - hostReserve, VZVirtualMachineConfiguration.maximumAllowedMemorySize)
      / bootPage * bootPage
  }

  var maximum: UInt64 {
    switch self {
    case .fixed: return Self.floor
    case .elastic: return Self.capacity(physicalMemory: ProcessInfo.processInfo.physicalMemory)
    }
  }

  func validate(_ configuration: VZVirtualMachineConfiguration) throws {
    let devices = configuration.memoryBalloonDevices
    try require(configuration.memorySize == maximum, "Unexpected worker memory ceiling.")
    switch self {
    case .fixed:
      try require(devices.isEmpty, "Unexpected fixed worker balloon device.")
    case .elastic:
      try require(devices.count == 1 && devices[0] is VZVirtioTraditionalMemoryBalloonDeviceConfiguration,
        "Elastic memory requires one Virtio memory balloon.")
    }
  }
}

let memberFilesShareTag = "grogu-member-files"

func validateIsolation(
  _ configuration: VZVirtualMachineConfiguration, control: Bool = false,
  nativeNetwork: Bool = false, memory: WorkerMemoryEnvelope = .fixed,
  memberFilesRoot: URL? = nil
)
  throws
{
  try memory.validate(configuration)
  let network = configuration.networkDevices
  let matchesNetwork = nativeNetwork
    ? network.count == 1 && network[0].attachment is VZNATNetworkDeviceAttachment
    : network.isEmpty
  try require(
    configuration.cpuCount == 2
      && matchesNetwork
      && configuration.directorySharingDevices.count == (memberFilesRoot == nil ? 0 : 1)
      && configuration.socketDevices.count == 1
      && configuration.socketDevices[0] is VZVirtioSocketDeviceConfiguration
      && configuration.storageDevices.count == (control ? 3 : 2)
      && configuration.storageDevices.allSatisfy({ $0 is VZVirtioBlockDeviceConfiguration })
      && configuration.entropyDevices.count == 1 && configuration.serialPorts.count == 1
      && configuration.entropyDevices[0] is VZVirtioEntropyDeviceConfiguration
      && configuration.serialPorts[0] is VZVirtioConsoleDeviceSerialPortConfiguration
      && configuration.graphicsDevices.isEmpty
      && configuration.audioDevices.isEmpty && configuration.keyboards.isEmpty
      && configuration.pointingDevices.isEmpty && configuration.usbControllers.isEmpty,
    "The prototype device configuration violates isolation."
  )
  if let memberFilesRoot {
    let device = configuration.directorySharingDevices.first as? VZVirtioFileSystemDeviceConfiguration
    let share = device?.share as? VZSingleDirectoryShare
    try require(
      control && device?.tag == memberFilesShareTag && share?.directory.url == memberFilesRoot
        && share?.directory.isReadOnly == true,
      "The worker requires only the admitted read-only member files share.")
  }
  let root = configuration.storageDevices[0].attachment as? VZDiskImageStorageDeviceAttachment
  let seed = configuration.storageDevices[1].attachment as? VZDiskImageStorageDeviceAttachment
  try require(
    root?.isReadOnly == false && seed?.isReadOnly == true,
    "The prototype requires a private writable root and read-only boot seed.")
  if control {
    let media = configuration.storageDevices[2].attachment as? VZDiskImageStorageDeviceAttachment
    try require(media?.isReadOnly == true, "Trusted inputs require read-only block media.")
  }
  try configuration.validate()
}

func makeConfiguration(
  stage: URL, disk: URL, console: Pipe, control: Bool = false, production: Bool = false,
  nativeNetwork: Bool = false, memory: WorkerMemoryEnvelope = .fixed, memberFilesRoot: URL? = nil
) throws
  -> VZVirtualMachineConfiguration
{
  try require(!production || control, "Production boot requires read-only control media.")
  try require(!nativeNetwork || production, "Native job networking requires production boot.")
  try require(memberFilesRoot == nil || production, "Member files sharing requires production boot.")
  if case .elastic = memory {
    try require(production && nativeNetwork, "Elastic memory requires native replacement media.")
    try require(memory.maximum >= WorkerMemoryEnvelope.floor,
      "The host cannot boot the worker and retain the host memory reserve.")
  }
  let configuration = VZVirtualMachineConfiguration()
  let boot = VZLinuxBootLoader(kernelURL: stage.appendingPathComponent("kernel"))
  boot.initialRamdiskURL = stage.appendingPathComponent("initrd")
  // Noble's cloud image waits for an online interface unless this networkless boot masks the waiter.
  boot.commandLine =
    "console=hvc0 root=/dev/vda rw rootwait ds=nocloud net.ifnames=0 systemd.mask=systemd-networkd-wait-online.service"
  if production {
    boot.commandLine +=
      " systemd.mask=dpkg-db-backup.service systemd.mask=dpkg-db-backup.timer"
      + " systemd.mask=apt-daily.timer systemd.mask=apt-daily-upgrade.timer"
      + " systemd.mask=apt-daily.service systemd.mask=apt-daily-upgrade.service"
      + " systemd.mask=unattended-upgrades.service"
      + " systemd.mask=snapd.service systemd.mask=snapd.socket"
      + " systemd.mask=grogu-member-worker.service"
      + " systemd.mask=grogu-member-runtime.service"
  }
  configuration.bootLoader = boot
  configuration.cpuCount = 2
  configuration.memorySize = memory.maximum
  if case .elastic = memory {
    configuration.memoryBalloonDevices = [VZVirtioTraditionalMemoryBalloonDeviceConfiguration()]
  }
  configuration.networkDevices = []
  if nativeNetwork {
    boot.commandLine += " grogu.member_network=nat"
    let network = VZVirtioNetworkDeviceConfiguration()
    network.attachment = VZNATNetworkDeviceAttachment()
    configuration.networkDevices = [network]
  }
  if let memberFilesRoot {
    boot.commandLine += " grogu.member_files=\(memberFilesShareTag)"
    let device = VZVirtioFileSystemDeviceConfiguration(tag: memberFilesShareTag)
    device.share = VZSingleDirectoryShare(
      directory: VZSharedDirectory(url: memberFilesRoot, readOnly: true))
    configuration.directorySharingDevices = [device]
  } else {
    configuration.directorySharingDevices = []
  }
  configuration.socketDevices = [VZVirtioSocketDeviceConfiguration()]
  configuration.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
  configuration.storageDevices = [
    VZVirtioBlockDeviceConfiguration(
      attachment: try VZDiskImageStorageDeviceAttachment(
        url: disk, readOnly: false, cachingMode: .uncached, synchronizationMode: .full)),
    VZVirtioBlockDeviceConfiguration(
      attachment: try VZDiskImageStorageDeviceAttachment(
        url: stage.appendingPathComponent("seed.iso"), readOnly: true)),
  ]
  if control {
    configuration.storageDevices.append(
      VZVirtioBlockDeviceConfiguration(
        attachment: try VZDiskImageStorageDeviceAttachment(
          url: stage.appendingPathComponent("control.iso"), readOnly: true)))
  }
  let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
  serial.attachment = VZFileHandleSerialPortAttachment(
    fileHandleForReading: nil, fileHandleForWriting: console.fileHandleForWriting)
  configuration.serialPorts = [serial]
  try validateIsolation(
    configuration, control: control, nativeNetwork: nativeNetwork, memory: memory,
    memberFilesRoot: memberFilesRoot)
  return configuration
}

// All VM operations and stop settlement belong to this main-queue owner.
class VMOwner: NSObject, VZVirtualMachineDelegate {
  enum DiskCustody: String {
    case disposable, installed
  }

  enum StopFailurePolicy {
    case exitWorker, retainVM, recoverExchange
  }

  private enum ForcedStopReason: String {
    case immediate
    case guestDeadline = "guest-shutdown-deadline"
    case guestRequestFailed = "guest-shutdown-request-failed"
    case guestRequestUnavailable = "guest-shutdown-request-unavailable"
  }

  let vm: VZVirtualMachine
  let guestDeathConsole = GuestDeathConsole()
  private let diskCustody: DiskCustody
  var finishing = false
  var vmStartPending = true
  var starting: Bool { vmStartPending }
  var exitCode: Int32 = 1
  var message = "Worker failed."
  private var gracefulStopDeadline: DispatchTime?
  private var awaitingGuestStop = false
  private var stopFailurePolicy: StopFailurePolicy = .exitWorker
  private var recoveryForceStopPending = false
  private(set) var guestShutdownCompleted = false
  #if MEMBER_WORKER_TEST
  var proofVMStop: (
    state: () -> VZVirtualMachine.State,
    request: () throws -> Void,
    force: (@escaping (Error?) -> Void) -> Void,
    schedule: (@escaping () -> Void) -> Void
  )?
  #endif

  init(configuration: VZVirtualMachineConfiguration, diskCustody: DiskCustody = .disposable) {
    vm = VZVirtualMachine(configuration: configuration)
    self.diskCustody = diskCustody
    super.init()
    vm.delegate = self
  }

  func startVM() {
    vm.start { result in
      self.vmStartPending = false
      switch result {
      case .success:
        if self.finishing { self.stopAfterStart() } else { self.started() }
      case .failure(let error):
        if self.finishing {
          self.stopAfterStart()
        } else {
          self.finish(code: 69, message: "VM start failed: \(error.localizedDescription)")
        }
      }
    }
  }

  func started() {}
  func interruptIO() {}
  func settle() { exit(exitCode) }

  func finish(code: Int32, message: String, graceful: Bool = false,
              stopFailurePolicy: StopFailurePolicy = .exitWorker, kernelPanicSupersedesStop: Bool = false) {
    let superseding = finishing && self.stopFailurePolicy == .retainVM && kernelPanicSupersedesStop
    guard !finishing || superseding else { return }
    if superseding { awaitingGuestStop = false }
    finishing = true
    exitCode = code
    self.message = message
    self.stopFailurePolicy = stopFailurePolicy
    // launchd discards worker stderr; unified logging keeps the bounded failure reason.
    workerLog.error("Worker finishing with \(code, privacy: .public): \(message, privacy: .public)")
    if !superseding { interruptIO() }
    let stopDeadline = DispatchTime.now() + .seconds(graceful ? 25 : 0)
    gracefulStopDeadline = graceful ? stopDeadline : nil
    if stopFailurePolicy == .exitWorker {
      watchStop(until: stopDeadline + .seconds(5))
    }
    if !vmStartPending { stopAfterStart() }
  }

  private func watchStop(until deadline: DispatchTime) {
    DispatchQueue.main.asyncAfter(deadline: deadline) {
      workerLog.error("GROGU_VM_STOP:phase=watchdog reason=stop-unconfirmed decision=exit-worker custody=\(self.diskCustody.rawValue, privacy: .public) vm-state=\(self.vm.state.rawValue, privacy: .public)")
      FileHandle.standardError.write(
        Data("VM stop unconfirmed. Retain disk custody for inspection.\n".utf8))
      exit(70)
    }
  }

  private var vmStopState: VZVirtualMachine.State {
    #if MEMBER_WORKER_TEST
    if let proofVMStop { return proofVMStop.state() }
    #endif
    return vm.state
  }

  private func scheduleStopDeadline(_ deadline: DispatchTime, _ action: @escaping () -> Void) {
    #if MEMBER_WORKER_TEST
    if let proofVMStop { proofVMStop.schedule(action); return }
    #endif
    DispatchQueue.main.asyncAfter(deadline: deadline, execute: action)
  }

  private func stopAfterStart() {
    if stopFailurePolicy != .exitWorker {
      if vmStopState == .stopped || vmStopState == .error {
        settle()
        return
      }
      var requestStop: (() throws -> Void)? = vm.canRequestStop ? vm.requestStop : nil
      #if MEMBER_WORKER_TEST
      if let proofVMStop { requestStop = proofVMStop.request }
      #endif
      if let requestStop {
        do {
          guestDeathConsole.beginShutdownObservation()
          try requestStop()
          awaitingGuestStop = true
          workerLog.notice("Virtualization accepted the guest shutdown request.")
          scheduleStopDeadline(.now() + .seconds(30)) {
            if self.awaitingGuestStop {
              let observation = self.guestDeathConsole.shutdownObservation()
              if self.stopFailurePolicy == .recoverExchange {
                self.awaitingGuestStop = false
                workerLog.error("Guest shutdown exceeded its grace period. \(observation, privacy: .public)")
                self.forceStop(reason: .guestDeadline)
              } else {
                workerLog.error("Guest shutdown is still pending; leaving the VM owned. \(observation, privacy: .public) vm-state=\(self.vm.state.rawValue, privacy: .public)")
              }
            }
          }
        } catch {
          if stopFailurePolicy == .recoverExchange {
            forceStop(reason: .guestRequestFailed)
          } else {
            workerLog.error("Guest shutdown request failed; leaving the VM owned.")
          }
        }
      } else {
        if stopFailurePolicy == .recoverExchange {
          forceStop(reason: .guestRequestUnavailable)
        } else {
          workerLog.error("Guest shutdown request unavailable; leaving the VM owned.")
        }
      }
      return
    }
    guard let deadline = gracefulStopDeadline else {
      forceStop(reason: .immediate)
      return
    }
    guard DispatchTime.now() < deadline else {
      forceStop(reason: .guestDeadline)
      return
    }
    guard vm.canRequestStop else {
      forceStop(reason: .guestRequestUnavailable)
      return
    }
    do {
      try vm.requestStop()
      awaitingGuestStop = true
      DispatchQueue.main.asyncAfter(deadline: deadline) {
        guard self.awaitingGuestStop else { return }
        self.awaitingGuestStop = false
        self.forceStop(reason: .guestDeadline)
      }
    } catch {
      forceStop(reason: .guestRequestFailed)
    }
  }

  private func forceStop(reason: ForcedStopReason) {
    let state = vmStopState
    if state == .stopped || state == .error {
      settle()
      return
    }
    let now = DispatchTime.now()
    let retainOnFailure = stopFailurePolicy == .recoverExchange
    if !retainOnFailure, let deadline = gracefulStopDeadline, now < deadline {
      watchStop(until: now + .seconds(5))
    }
    var stop: ((@escaping (Error?) -> Void) -> Void)? = vm.canStop ? vm.stop(completionHandler:) : nil
    #if MEMBER_WORKER_TEST
    if let proofVMStop { stop = proofVMStop.force }
    #endif
    let decision = stop != nil ? "requested" : "unavailable"
    workerLog.error("GROGU_VM_STOP:phase=virtualization reason=\(reason.rawValue, privacy: .public) decision=\(decision, privacy: .public) custody=\(self.diskCustody.rawValue, privacy: .public) vm-state=\(state.rawValue, privacy: .public) exit-code=\(self.exitCode, privacy: .public)")
    guard let stop else {
      if retainOnFailure { reportUnconfirmedRecovery("force-stop-unavailable") }
      return
    }
    if retainOnFailure {
      recoveryForceStopPending = true
      scheduleStopDeadline(now + .seconds(5)) {
        guard self.recoveryForceStopPending else { return }
        self.reportUnconfirmedRecovery("force-stop-deadline")
      }
    }
    stop { error in
      guard error == nil else {
        if retainOnFailure {
          if self.recoveryForceStopPending {
            self.recoveryForceStopPending = false
            self.reportUnconfirmedRecovery("force-stop-failed")
          }
          return
        }
        FileHandle.standardError.write(Data("VM stop failed. Retain disk custody.\n".utf8))
        exit(70)
      }
      if retainOnFailure {
        guard self.recoveryForceStopPending
          && (self.vmStopState == .stopped || self.vmStopState == .error) else { return }
        self.recoveryForceStopPending = false
      }
      self.settle()
    }
  }

  // A late terminal callback still settles normally. Otherwise exit so the next
  // socket activation terminates the orphaned VM helper and reclaims the disk.
  private func reportUnconfirmedRecovery(_ reason: String) {
    workerLog.error("GROGU_VM_STOP:phase=recovery reason=\(reason, privacy: .public) decision=exit-worker custody=\(self.diskCustody.rawValue, privacy: .public) vm-state=\(self.vm.state.rawValue, privacy: .public)")
    scheduleStopDeadline(.now() + .seconds(30)) {
      FileHandle.standardError.write(Data("VM stop unconfirmed. Exiting for disk reclaim.\n".utf8))
      exit(70)
    }
  }

  func guestDidStop(_ virtualMachine: VZVirtualMachine) {
    if awaitingGuestStop || stopFailurePolicy != .exitWorker {
      recoveryForceStopPending = false
      guestShutdownCompleted = awaitingGuestStop
      awaitingGuestStop = false
      settle()
      return
    }
    finish(code: 69, message: "Guest stopped.")
  }

  func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
    if awaitingGuestStop || stopFailurePolicy != .exitWorker {
      recoveryForceStopPending = false
      awaitingGuestStop = false
      workerLog.error("VM failed during guest shutdown.")
      settle()
      return
    }
    finish(code: 69, message: "Guest failed: \(error.localizedDescription)")
  }
}

final class Prototype: VMOwner {
  let stage: URL
  let deadline: Int
  let console: Pipe
  let operation: String?
  let copilotProof: Bool
  var consoleTail = Data()
  var connection: VZVirtioSocketConnection?

  init(
    configuration: VZVirtualMachineConfiguration, stage: URL, deadline: Int, console: Pipe,
    operation: String? = nil, copilotProof: Bool = false
  ) {
    self.stage = stage
    self.deadline = deadline
    self.console = console
    self.operation = operation
    self.copilotProof = copilotProof
    super.init(configuration: configuration)
  }

  func run() {
    console.fileHandleForReading.readabilityHandler = { handle in
      var bytes = [UInt8](repeating: 0, count: 4096)
      let count = read(handle.fileDescriptor, &bytes, bytes.count)
      if count > 0 {
        let data = Data(bytes.prefix(count))
        DispatchQueue.main.sync {
          self.consoleTail.append(data)
          self.consoleTail = Data(self.consoleTail.suffix(16384))
        }
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(deadline)) {
      self.finish(code: 124, message: "Prototype boot/handshake deadline expired.")
    }
    startVM()
  }

  override func started() { connect() }

  override func interruptIO() {
    if let connection { shutdown(connection.fileDescriptor, SHUT_RDWR) }
  }

  func connect() {
    guard !finishing, let device = vm.socketDevices.first as? VZVirtioSocketDevice else { return }
    device.connect(toPort: 4050) { result in
      guard !self.finishing else {
        if case .success(let connection) = result { connection.close() }
        return
      }
      switch result {
      case .failure:
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(500)) { self.connect() }
      case .success(let connection):
        self.connection = connection
        // Blocking I/O runs off the VM queue with a five-second total connection deadline.
        DispatchQueue.global().async {
          let succeeded =
            self.operation.map {
              exchangeControl(
                fd: connection.fileDescriptor, stage: self.stage, operation: $0,
                seconds: self.deadline, copilotProof: self.copilotProof)
            } ?? exchangeHealth(fd: connection.fileDescriptor)
          DispatchQueue.main.async {
            self.finish(
              code: succeeded ? 0 : 65,
              message: succeeded
                ? (self.operation == nil
                  ? "Bounded Noble virtio handshake passed."
                  : "Bounded trusted guest operation passed.")
                : "Invalid, failed, or expired guest operation.")
          }
        }
      }
    }
  }

  override func settle() {
    connection?.close()
    console.fileHandleForReading.readabilityHandler = nil
    if exitCode != 0 && !consoleTail.isEmpty {
      FileHandle.standardError.write(Data("Guest console tail (at most 16 KiB):\n".utf8))
      FileHandle.standardError.write(consoleTail)
    }
    do {
      for name in ["control-report.json", "runtime.oci.tar"] {
        let source = stage.appendingPathComponent("run/\(name)")
        if FileManager.default.fileExists(atPath: source.path) {
          if operation != nil && (name == "control-report.json" || operation == "runtime")
            && (exitCode == 0 || (name == "control-report.json" && exitCode == 65))
          {
            try FileManager.default.moveItem(at: source, to: stage.appendingPathComponent(name))
          } else {
            try FileManager.default.removeItem(at: source)
          }
        }
      }
      try FileManager.default.removeItem(at: stage.appendingPathComponent("run/disk.img"))
      try FileManager.default.removeItem(at: stage.appendingPathComponent("run"))
    } catch {
      FileHandle.standardError.write(Data("VM stopped, but prototype disk cleanup failed.\n".utf8))
      exit(74)
    }
    let output = exitCode == 0 ? FileHandle.standardOutput : FileHandle.standardError
    output.write(Data("\(message) VM stopped; reserved disk removed; featureReady=false.\n".utf8))
    exit(exitCode)
  }

}

func fileDigest(_ url: URL) throws -> String {
  let input = try FileHandle(forReadingFrom: url)
  defer { try? input.close() }
  var hash = SHA256()
  while let chunk = try input.read(upToCount: 1024 * 1024), !chunk.isEmpty {
    hash.update(data: chunk)
  }
  return hash.finalize().map { String(format: "%02x", $0) }.joined()
}

struct VirtioFrames {
  let fd: Int32
  let end: UInt64

  init(fd: Int32, seconds: Int) throws {
    var noSignal: Int32 = 1
    try require(
      setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size)) == 0
        && fcntl(fd, F_SETFL, O_NONBLOCK) == 0, "The virtio connection is unavailable.")
    self.fd = fd
    self.end = DispatchTime.now().uptimeNanoseconds + UInt64(seconds) * 1_000_000_000
  }

  func transfer(_ data: inout Data, writing: Bool) throws {
    var offset = 0
    while offset < data.count {
      let now = DispatchTime.now().uptimeNanoseconds
      try require(now < end, "The virtio connection expired.")
      var descriptor = pollfd(fd: fd, events: Int16(writing ? POLLOUT : POLLIN), revents: 0)
      try require(
        poll(&descriptor, 1, Int32(min((end - now) / 1_000_000 + 1, 1000))) >= 0,
        "The virtio connection failed.")
      if descriptor.revents == 0 { continue }
      let size = data.count - offset
      let count = data.withUnsafeMutableBytes {
        writing
          ? write(fd, $0.baseAddress!.advanced(by: offset), size)
          : read(fd, $0.baseAddress!.advanced(by: offset), size)
      }
      if count < 0 && (errno == EAGAIN || errno == EINTR) { continue }
      try require(count > 0, "Truncated virtio frame.")
      offset += count
    }
  }
  func receive(limit: Int) throws -> Data {
    var header = Data(count: 4)
    try transfer(&header, writing: false)
    let count = header.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
    try require(count <= limit, "The virtio frame exceeds its bound.")
    var data = Data(count: Int(count))
    try transfer(&data, writing: false)
    return data
  }

  func send(_ data: Data) throws {
    var frame = withUnsafeBytes(of: UInt32(data.count).bigEndian) { Data($0) } + data
    try transfer(&frame, writing: true)
  }
}

func exchangeControl(
  fd: Int32, stage: URL, operation: String, seconds: Int, copilotProof: Bool = false
) -> Bool {
  do {
    let frames = try VirtioFrames(fd: fd, seconds: seconds)
    let mode = copilotProof ? "\(operation):copilot-control" : operation
    let request = Data("grogu-trusted-build-v1:\(mode)\n".utf8)
    try frames.send(request)
    var report = try frames.receive(limit: 65536)
    var forwardedText = ""
    var sequence = 0
    var streamScope: [String]?
    let eventMarker = Data("grogu-copilot-proof-event-v1\n".utf8)
    while copilotProof && report == eventMarker {
      let request = try ControlRequest(frames.receive(limit: 4096))
      let response = try frames.receive(limit: 4096)
      let scope = ["workspaceId", "jobId"].compactMap { request.object[$0] as? String }
      try require(
        request.op == "orchestration.exchange" && scope.count == 2
          && (streamScope == nil || streamScope == scope)
          && boundedInteger(request.object["afterSequence"], maximum: 32) == sequence,
        "Unexpected native stream proof request.")
      streamScope = scope
      var pair = [Int32](repeating: -1, count: 2)
      try require(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0, "Proof receiver is unavailable.")
      defer { close(pair[0]); close(pair[1]) }
      let receiver = try FramedSocket(pair[1], seconds: 2)
      try require(
        try request.forwardResponse(response, toClient: pair[0], seconds: 2),
        "The disposable proof reply was not delivered.")
      let delivered = try privateJSONObject(receiver.readFrame(maximum: 4096))
      guard let event = delivered["event"] as? [String: Any],
        let text = event["text"] as? String
      else { return false }
      forwardedText += text
      sequence += 1
      try frames.send(eventMarker)
      report = try frames.receive(limit: 65536)
    }
    guard let object = try JSONSerialization.jsonObject(with: report) as? [String: Any],
      let value = object["ok"] as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID(),
      let ok = object["ok"] as? Bool, object["operation"] as? String == operation,
      object["evidence"] is [String: Any],
      ok || object["error"] is String,
      Set(object.keys)
        == (ok ? ["ok", "operation", "evidence"] : ["ok", "operation", "evidence", "error"])
    else { return false }
    if ok && copilotProof {
      guard let evidence = object["evidence"] as? [String: Any],
        let relay = evidence["relay"] as? [String: Any]
      else { return false }
      let count = try boundedInteger(relay["hostEventsForwarded"], maximum: 32, minimum: 1)
      try require(
        count == sequence && forwardedText == "Worker complete.",
        "Swift did not forward the complete SDK proof stream.")
    }
    let reportURL = stage.appendingPathComponent("run/control-report.json")
    let artifactURL = stage.appendingPathComponent("run/runtime.oci.tar")
    let fd = open(artifactURL.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    try require(fd >= 0, "Cannot exclusively create the trusted output.")
    let artifact = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? artifact.close() }
    let artifactLimit = ok && operation == "runtime" ? 2 * 1024 * 1024 * 1024 : 0
    var bytes = 0
    var hash = SHA256()
    while true {
      let chunk = try frames.receive(limit: 1024 * 1024)
      if chunk.isEmpty { break }
      bytes += chunk.count
      try require(bytes <= artifactLimit, "Trusted output exceeds its aggregate byte budget.")
      hash.update(data: chunk)
      try artifact.write(contentsOf: chunk)
    }
    if artifactLimit > 0 {
      let digest = hash.finalize().map { String(format: "%02x", $0) }.joined()
      let evidence = object["evidence"] as? [String: Any]
      try require(
        bytes > 0 && evidence?["artifactSHA256"] as? String == digest,
        "The exported archive digest differs from the guest report.")
      try artifact.synchronize()
    } else {
      try FileManager.default.removeItem(at: artifactURL)
    }
    try report.write(to: reportURL, options: .withoutOverwriting)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: reportURL.path)
    return ok
  } catch {
    FileHandle.standardError.write(
      Data("Trusted control refused: \(error.localizedDescription)\n".utf8))
    return false
  }
}

func exchangeHealth(fd: Int32) -> Bool {
  do {
    let frames = try VirtioFrames(fd: fd, seconds: 5)
    try frames.send(request)
    return try frames.receive(limit: 256) == response
  } catch {
    return false
  }
}

#if !MEMBER_WORKER_TEST && !MEMBER_WORKER_SERVICE
  @main
  enum MemberWorker {
    static func main() {
      let arguments = CommandLine.arguments
      let copilotProof = arguments.count == 6 && arguments[5] == "--copilot-control-proof"
      let operation = (arguments.count == 5 || copilotProof) && arguments[3] == "--control"
        ? arguments[4] : nil
      guard arguments.count == 3 || operation != nil,
        !copilotProof || operation == "relay-proof",
        operation == nil
          || ["bootstrap", "apt-plan", "runtime", "proof", "sandbox", "capacity", "relay-proof"]
            .contains(
              operation!),
        let deadline = Int(arguments[2]), (1...(operation == nil ? 120 : 1200)).contains(deadline)
      else {
        FileHandle.standardError.write(
          Data(
            "Usage: member-worker /absolute/private/stage DEADLINE_SECONDS [--control bootstrap|apt-plan|runtime|proof|sandbox|capacity|relay-proof [--copilot-control-proof]]\n"
              .utf8))
        exit(64)
      }

      let stage = URL(fileURLWithPath: CommandLine.arguments[1])
      var activePrototype: Prototype?
      var pendingSignal: Int32?
      var signals: [DispatchSourceSignal] = []
      for number in [SIGINT, SIGTERM] {
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
        source.setEventHandler {
          pendingSignal = number
          activePrototype?.finish(code: 128 + number, message: "Prototype interrupted.")
        }
        source.resume()
        signals.append(source)
      }
      DispatchQueue.main.async {
        var ownsRun = false
        do {
          try require(
            CommandLine.arguments[1].hasPrefix("/") && getuid() != 0
              && VZVirtualMachine.isSupported,
            "Use an arm64 operator host with Apple Virtualization, without sudo.")
          try inspectPrivate(stage, directory: true)
          try require(
            stage.resolvingSymlinksInPath() == stage.standardizedFileURL,
            "Staging ancestors must not contain links.")
          for name in ["root.img", "kernel", "initrd", "seed.iso"] {
            try inspectPrivate(stage.appendingPathComponent(name), directory: false)
          }
          if operation != nil {
            for name in ["control.iso", "control.sha256"] {
              try inspectPrivate(stage.appendingPathComponent(name), directory: false)
            }
            let media = stage.appendingPathComponent("control.iso")
            let pin = try String(
              contentsOf: stage.appendingPathComponent("control.sha256"), encoding: .utf8)
            let size = try media.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            try require(
              size > 0 && size <= 2 * 1024 * 1024 * 1024 + 16 * 1024 * 1024
                && pin == fileDigest(media),
              "Read-only control media failed its digest/size contract.")
            let outputs =
              ["control-report.json"] + (operation == "runtime" ? ["runtime.oci.tar"] : [])
            for name in outputs {
              try require(
                !FileManager.default.fileExists(atPath: stage.appendingPathComponent(name).path),
                "A prior trusted output needs inspection before this operation.")
            }
          }
          try require(
            mkdir(stage.appendingPathComponent("run").path, 0o700) == 0,
            "A prototype run already owns this stage. Inspect it instead of replacing it.")
          ownsRun = true
          let disk = stage.appendingPathComponent("run/disk.img")
          try reserveDisk(rootImage: stage.appendingPathComponent("root.img"), at: disk)
          let console = Pipe()
          let configuration = try makeConfiguration(
            stage: stage, disk: disk, console: console, control: operation != nil)
          print(
            "configuration: cpu=2 memory=2147483648 disk=8589934592 reserved=true nic=0 shares=0 vsock=1 seed=read-only snapshots=0"
          )
          fflush(stdout)
          let prototype = Prototype(
            configuration: configuration, stage: stage, deadline: deadline, console: console,
            operation: operation, copilotProof: copilotProof)
          activePrototype = prototype
          prototype.run()
          if let pendingSignal {
            prototype.finish(code: 128 + pendingSignal, message: "Prototype interrupted.")
          }
        } catch {
          if ownsRun {
            do {
              let disk = stage.appendingPathComponent("run/disk.img")
              if FileManager.default.fileExists(atPath: disk.path) {
                try FileManager.default.removeItem(at: disk)
              }
              try FileManager.default.removeItem(at: stage.appendingPathComponent("run"))
            } catch {
              FileHandle.standardError.write(
                Data("Preparation failed and run cleanup requires inspection.\n".utf8))
              exit(74)
            }
          }
          FileHandle.standardError.write(
            Data("Prototype refused: \(error.localizedDescription)\n".utf8))
          exit(69)
        }
      }
      withExtendedLifetime(signals) { dispatchMain() }
    }
  }
#endif
