import Darwin
import Foundation
import Virtualization

let diskBytes: Int64 = 8 * 1024 * 1024 * 1024
let request = Data("grogu-prototype-health-v1\n".utf8)
let response = Data("noble-arm64-networkless-v1\n".utf8)

enum WorkerError: Error, LocalizedError {
  case refused(String)
  var errorDescription: String? {
    switch self {
    case .refused(let message): return message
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

func reserveDisk(stage: URL) throws -> URL {
  let url = stage.appendingPathComponent("run/disk.img")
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
  let input = try FileHandle(forReadingFrom: stage.appendingPathComponent("root.img"))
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
  return url
}

func validateIsolation(_ configuration: VZVirtualMachineConfiguration, control: Bool = false)
  throws
{
  try require(
    configuration.cpuCount == 2 && configuration.memorySize == 2 * 1024 * 1024 * 1024
      && configuration.networkDevices.isEmpty && configuration.directorySharingDevices.isEmpty
      && configuration.socketDevices.count == 1
      && configuration.socketDevices[0] is VZVirtioSocketDeviceConfiguration
      && configuration.storageDevices.count == (control ? 3 : 2)
      && configuration.storageDevices.allSatisfy({ $0 is VZVirtioBlockDeviceConfiguration })
      && configuration.entropyDevices.count == 1 && configuration.serialPorts.count == 1
      && configuration.entropyDevices[0] is VZVirtioEntropyDeviceConfiguration
      && configuration.serialPorts[0] is VZVirtioConsoleDeviceSerialPortConfiguration
      && configuration.memoryBalloonDevices.isEmpty && configuration.graphicsDevices.isEmpty
      && configuration.audioDevices.isEmpty && configuration.keyboards.isEmpty
      && configuration.pointingDevices.isEmpty && configuration.usbControllers.isEmpty,
    "The prototype device configuration violates isolation."
  )
  let root = configuration.storageDevices[0].attachment as? VZDiskImageStorageDeviceAttachment
  let seed = configuration.storageDevices[1].attachment as? VZDiskImageStorageDeviceAttachment
  try require(
    root?.isReadOnly == false && seed?.isReadOnly == true,
    "The prototype requires a private writable root and read-only boot seed.")
  if control {
    let medium = configuration.storageDevices[2].attachment as? VZDiskImageStorageDeviceAttachment
    try require(medium?.isReadOnly == true, "Production control media must be read-only.")
  }
  try configuration.validate()
}

func makeConfiguration(stage: URL, disk: URL, console: Pipe, control: Bool = false) throws
  -> VZVirtualMachineConfiguration
{
  let configuration = VZVirtualMachineConfiguration()
  let boot = VZLinuxBootLoader(kernelURL: stage.appendingPathComponent("kernel"))
  boot.initialRamdiskURL = stage.appendingPathComponent("initrd")
  // Noble's cloud image waits for an online interface unless this networkless boot masks the waiter.
  boot.commandLine =
    "console=hvc0 root=/dev/vda rw rootwait ds=nocloud net.ifnames=0 systemd.mask=systemd-networkd-wait-online.service"
  configuration.bootLoader = boot
  configuration.cpuCount = 2
  configuration.memorySize = 2 * 1024 * 1024 * 1024
  configuration.networkDevices = []
  configuration.directorySharingDevices = []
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
  try validateIsolation(configuration, control: control)
  return configuration
}

// All VM operations and stop settlement belong to this main-queue owner.
class VMOwner: NSObject, VZVirtualMachineDelegate {
  let vm: VZVirtualMachine
  var finishing = false
  var starting = true
  var exitCode: Int32 = 1
  var message = "Worker failed."

  init(configuration: VZVirtualMachineConfiguration) {
    vm = VZVirtualMachine(configuration: configuration)
    super.init()
    vm.delegate = self
  }

  func startVM() {
    vm.start { result in
      self.starting = false
      switch result {
      case .success:
        if self.finishing { self.stop() } else { self.started() }
      case .failure(let error):
        self.finish(code: 69, message: "VM start failed: \(error.localizedDescription)")
      }
    }
  }

  func started() {}
  func interruptIO() {}
  func settle() { exit(exitCode) }

  func finish(code: Int32, message: String) {
    guard !finishing else { return }
    finishing = true
    exitCode = code
    self.message = message
    interruptIO()
    DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(5)) {
      FileHandle.standardError.write(
        Data("VM stop unconfirmed. Retain disk custody for inspection.\n".utf8))
      exit(70)
    }
    if !starting { stop() }
  }

  func stop() {
    if vm.state == .stopped || vm.state == .error {
      settle()
      return
    }
    guard vm.canStop else { return }
    vm.stop { error in
      guard error == nil else {
        FileHandle.standardError.write(Data("VM stop failed. Retain disk custody.\n".utf8))
        exit(70)
      }
      self.settle()
    }
  }

  func guestDidStop(_ virtualMachine: VZVirtualMachine) {
    finish(code: 69, message: "Guest stopped.")
  }

  func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
    finish(code: 69, message: "Guest failed: \(error.localizedDescription)")
  }
}

final class Prototype: VMOwner {
  let stage: URL
  let deadline: Int
  let console: Pipe
  var consoleTail = Data()
  var connection: VZVirtioSocketConnection?

  init(configuration: VZVirtualMachineConfiguration, stage: URL, deadline: Int, console: Pipe) {
    self.stage = stage
    self.deadline = deadline
    self.console = console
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
          let succeeded = exchangeHealth(fd: connection.fileDescriptor)
          DispatchQueue.main.async {
            self.finish(
              code: succeeded ? 0 : 65,
              message: succeeded
                ? "Bounded Noble virtio handshake passed." : "Invalid or expired health handshake.")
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

func exchangeHealth(fd: Int32) -> Bool {
  var noSignal: Int32 = 1
  guard
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size)) == 0,
    fcntl(fd, F_SETFL, O_NONBLOCK) == 0
  else { return false }
  let end = DispatchTime.now().uptimeNanoseconds + 5_000_000_000
  func transfer(_ bytes: inout [UInt8], writing: Bool) -> Bool {
    var offset = 0
    while offset < bytes.count {
      let now = DispatchTime.now().uptimeNanoseconds
      guard now < end else { return false }
      var descriptor = pollfd(fd: fd, events: Int16(writing ? POLLOUT : POLLIN), revents: 0)
      let remaining = Int32(min((end - now) / 1_000_000 + 1, 5000))
      guard poll(&descriptor, 1, remaining) > 0 else { return false }
      let size = bytes.count - offset
      let count = bytes.withUnsafeMutableBytes { buffer in
        writing
          ? write(fd, buffer.baseAddress!.advanced(by: offset), size)
          : read(fd, buffer.baseAddress!.advanced(by: offset), size)
      }
      if count < 0 && (errno == EAGAIN || errno == EINTR) { continue }
      guard count > 0 else { return false }
      offset += count
    }
    return true
  }
  var outgoing = [UInt8](
    withUnsafeBytes(of: UInt32(request.count).bigEndian) { Data($0) } + request)
  guard transfer(&outgoing, writing: true) else { return false }
  var header = [UInt8](repeating: 0, count: 4)
  guard transfer(&header, writing: false) else { return false }
  let count = header.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
  guard count <= 256 && count == response.count else { return false }
  var incoming = [UInt8](repeating: 0, count: Int(count))
  return transfer(&incoming, writing: false) && Data(incoming) == response
}

#if !MEMBER_WORKER_TEST && !MEMBER_WORKER_SERVICE
  @main
  enum MemberWorker {
    static func main() {
      guard CommandLine.arguments.count == 3,
        let deadline = Int(CommandLine.arguments[2]), (1...120).contains(deadline)
      else {
        FileHandle.standardError.write(
          Data("Usage: member-worker /absolute/private/stage DEADLINE_SECONDS(1...120)\n".utf8))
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
          try require(
            mkdir(stage.appendingPathComponent("run").path, 0o700) == 0,
            "A prototype run already owns this stage. Inspect it instead of replacing it.")
          ownsRun = true
          let disk = try reserveDisk(stage: stage)
          let console = Pipe()
          let configuration = try makeConfiguration(stage: stage, disk: disk, console: console)
          print(
            "configuration: cpu=2 memory=2147483648 disk=8589934592 reserved=true nic=0 shares=0 vsock=1 seed=read-only snapshots=0"
          )
          fflush(stdout)
          let prototype = Prototype(
            configuration: configuration, stage: stage, deadline: deadline, console: console)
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
