import Darwin
import Foundation
import Virtualization

private final class ProofConsole: @unchecked Sendable {
  private let file: FileHandle
  private let lock = NSLock()
  private var remaining = 128 * 1024
  private var clock = ProofClockConsole()

  init(path: String) throws {
    let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    try require(fd >= 0, "Cannot create the private diagnostic console log.")
    file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
  }

  func append(_ bytes: Data) {
    lock.lock()
    defer { lock.unlock() }
    clock.consume(bytes)
    guard remaining > 0 else { return }
    let bounded = bytes.prefix(remaining)
    do {
      try file.write(contentsOf: bounded)
      remaining -= bounded.count
    } catch {
      remaining = 0
      FileHandle.standardError.write(Data("Disposable console capture failed.\n".utf8))
    }
  }

  func clockReady() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return clock.synchronized
  }
}

// This entry point is not linked into either shipped worker.
@main
enum RetainedWorkerProof {
  static func main() {
    do {
      umask(0o077)
      var args = CommandLine.arguments
      let hostSendFiles = args.last == "--host-send-member-files"
      let memberFiles = hostSendFiles || args.last == "--member-files"
      if memberFiles { args.removeLast() }
      try require((args.count == 5 || args.count == 6 || args.count == 9 || args.count == 10)
        && args[1].hasPrefix("/")
        && args[2].hasPrefix("/") && getuid() != 0
        && getuid() == geteuid() && VZVirtualMachine.isSupported,
        "Use an absolute private proof stage on a native unprivileged arm64 host.")
      let stage = URL(fileURLWithPath: args[1], isDirectory: true)
      try require(stage.resolvingSymlinksInPath() == stage.standardizedFileURL,
        "The proof stage must not traverse symlinks.")
      let inputs = URL(fileURLWithPath: args[2], isDirectory: true)
      let phase = args[3]
      try require(phase == "old" || phase == "next", "Unknown proof boot.")
      try require(!memberFiles || phase == "next", "Member files require the replacement guest.")
      let previousOwnerMedia = args.count == 6
      try require(!previousOwnerMedia || (phase == "old" && args[5] == "--previous-owner-media"),
        "Unexpected retained proof mode.")
      let pinnedDisk = args.count >= 9
      try require(!pinnedDisk || (phase == "next" && args[5] == "--retained-disk"),
        "Unexpected retained disk mode.")
      let elastic = args.count == 10
      try require(!elastic || args[9] == "--elastic-memory-proof", "Unexpected elastic proof mode.")
      let memory: WorkerMemoryEnvelope = elastic ? .elastic : .fixed
      guard let listener = Int32(args[4]), listener > STDERR_FILENO else {
        throw WorkerError.refused("The private diagnostic listener is missing.")
      }
      let media = inputs.appendingPathComponent(phase, isDirectory: true)
      let run = stage.appendingPathComponent("run", isDirectory: true)
      for directory in [stage, run] { try inspectPrivate(directory, directory: true) }
      let image = run.appendingPathComponent("disk.img")
      if phase == "old" {
        try reserveDisk(rootImage: media.appendingPathComponent("root.img"), at: image,
          capacity: legacyDiskBytes)
      }
      try inspectPrivate(image, directory: false)
      let disk = open(image.path, O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
      try require(disk >= 0 && flock(disk, LOCK_EX | LOCK_NB) == 0,
        "The diagnostic does not own its retained disk.")
      var info = stat()
      try require(fstat(disk, &info) == 0, "Cannot inspect the diagnostic disk.")
      if pinnedDisk {
        try require(dev_t(args[6]) == info.st_dev && ino_t(args[7]) == info.st_ino
          && off_t(args[8]) == info.st_size && info.st_uid == getuid()
          && info.st_mode & 0o177777 == 0o100600 && info.st_nlink == 1,
          "The locked proof disk does not match its reviewed identity.")
      }
      if phase == "next" && !pinnedDisk {
        try prepareDiskForBoot(disk)
      } else {
        try admitDiskReservation(size: info.st_size, available: hostDiskAvailableBytes(disk))
      }
      try require(fcntl(listener, F_SETFL, O_NONBLOCK) == 0, "The diagnostic listener is invalid.")
      let console = Pipe()
      let nativeNetwork = phase == "next"
      let memberFilesState = hostSendFiles
        ? stage.appendingPathComponent("host-send-state", isDirectory: true) : stage
      if hostSendFiles { try inspectPrivate(memberFilesState, directory: true) }
      let memberFilesRoot = memberFiles
        ? memberFilesState.appendingPathComponent("member-files", isDirectory: true) : nil
      if let memberFilesRoot {
        let fd = open(memberFilesRoot.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        try require(fd >= 0, "The diagnostic member-files share is unavailable.")
        defer { close(fd) }
        try inspectResource(fd, owner: getuid(), group: nil, mode: 0o750, directory: true)
      }
      let configuration = try makeConfiguration(stage: media,
        disk: URL(fileURLWithPath: "/dev/fd/\(disk)"), console: console, control: true,
        production: true, nativeNetwork: nativeNetwork, memory: memory,
        memberFilesRoot: memberFilesRoot)
      guard let boot = configuration.bootLoader as? VZLinuxBootLoader else {
        throw WorkerError.refused("The retained boot configuration changed.")
      }
      if phase == "old" {
        // Boot old media normally so its enabled service remains on the retained disk.
        var masks = ["systemd.mask=grogu-member-runtime.service"]
        if !previousOwnerMedia {
          masks.append("systemd.mask=grogu-member-worker.service")
        }
        let arguments = boot.commandLine.split(separator: " ").map(String.init)
        try require(masks.allSatisfy { arguments.contains($0) }, "The retained boot configuration changed.")
        boot.commandLine = arguments.filter { !masks.contains($0) }.joined(separator: " ")
      }
      if phase == "next" || previousOwnerMedia {
        boot.commandLine += " systemd.journald.forward_to_console=1"
      }
      try validateIsolation(configuration, control: true, nativeNetwork: nativeNetwork, memory: memory,
        memberFilesRoot: memberFilesRoot)
      let service = WorkerService(configuration: configuration, listener: listener, disk: disk,
        peer: PeerIdentity(uid: getuid(), gid: getgid()), console: console)
      let capture = try ProofConsole(path: stage.appendingPathComponent("\(phase)-console.log").path)
      service.proofConsole = { capture.append($0) }
      if pinnedDisk { service.proofClockReady = { capture.clockReady() } }
      service.proofStopped = { clean in
        let report = clean ? "Disposable guest shut down cleanly.\n" : "Disposable VM stopped.\n"
        FileHandle.standardOutput.write(Data(report.utf8))
      }
      signal(SIGTERM, SIG_IGN)
      let stop = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
      stop.setEventHandler {
        service.finish(code: 143, message: "Disposable diagnostic ended.", graceful: true)
      }
      stop.resume()
      DispatchQueue.main.async {
        service.run()
        print("Disposable native control listener started.")
        fflush(stdout)
      }
      withExtendedLifetime((service, stop)) { dispatchMain() }
    } catch {
      FileHandle.standardError.write(Data("Disposable proof refused: \(error.localizedDescription)\n".utf8))
      exit(69)
    }
  }
}
