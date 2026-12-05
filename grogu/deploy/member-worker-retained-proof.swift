import Darwin
import Foundation
import Virtualization

// This entry point is not linked into either shipped worker.
@main
enum RetainedWorkerProof {
  static func main() {
    do {
      umask(0o077)
      let args = CommandLine.arguments
      try require(args.count == 5 && args[1].hasPrefix("/") && args[2].hasPrefix("/") && getuid() != 0
        && getuid() == geteuid() && VZVirtualMachine.isSupported,
        "Use an absolute private proof stage on a native unprivileged arm64 host.")
      let stage = URL(fileURLWithPath: args[1], isDirectory: true)
      try require(stage.resolvingSymlinksInPath() == stage.standardizedFileURL,
        "The proof stage must not traverse symlinks.")
      let inputs = URL(fileURLWithPath: args[2], isDirectory: true)
      let phase = args[3]
      try require(phase == "old" || phase == "next", "Unknown proof boot.")
      guard let listener = Int32(args[4]), listener > STDERR_FILENO else {
        throw WorkerError.refused("The private diagnostic listener is missing.")
      }
      let media = inputs.appendingPathComponent(phase, isDirectory: true)
      let run = stage.appendingPathComponent("run", isDirectory: true)
      for directory in [stage, run] { try inspectPrivate(directory, directory: true) }
      let image = run.appendingPathComponent("disk.img")
      if phase == "old" {
        try reserveDisk(rootImage: media.appendingPathComponent("root.img"), at: image)
      }
      try inspectPrivate(image, directory: false)
      let disk = open(image.path, O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
      try require(disk >= 0 && flock(disk, LOCK_EX | LOCK_NB) == 0,
        "The diagnostic does not own its retained disk.")
      var info = stat()
      var volume = statfs()
      try require(fstat(disk, &info) == 0 && fstatfs(disk, &volume) == 0,
        "Cannot inspect the diagnostic disk.")
      try admitDiskReservation(size: Int64(info.st_size), allocated: Int64(info.st_blocks) * 512,
        available: Int64(volume.f_bavail) * Int64(volume.f_bsize))
      try require(fcntl(listener, F_SETFL, O_NONBLOCK) == 0, "The diagnostic listener is invalid.")
      let console = Pipe()
      let configuration = try makeConfiguration(stage: media,
        disk: URL(fileURLWithPath: "/dev/fd/\(disk)"), console: console, control: true, production: true)
      if phase == "old" {
        // The admitted old guest still starts the legacy unit.
        let legacyMask = " systemd.mask=grogu-member-worker.service"
        guard let boot = configuration.bootLoader as? VZLinuxBootLoader,
          boot.commandLine.hasSuffix(legacyMask)
        else { throw WorkerError.refused("The retained boot configuration changed.") }
        boot.commandLine = String(boot.commandLine.dropLast(legacyMask.count))
        try validateIsolation(configuration, control: true)
      }
      let service = WorkerService(configuration: configuration, listener: listener, disk: disk,
        peer: PeerIdentity(uid: getuid(), gid: getgid()), console: console)
      signal(SIGTERM, SIG_IGN)
      let stop = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
      stop.setEventHandler { service.finish(code: 143, message: "Disposable diagnostic ended.") }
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
