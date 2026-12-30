import Darwin
import Foundation
import Virtualization

let bootVersion = "member-worker-boot-v1"
let bootFrameLimit = 1024

enum GuestPanicReason: String {
  case outOfMemory = "out-of-memory"
  case initExit = "init-exit"
  case fatalException = "fatal-exception"
  case rootMount = "root-mount"
  case hungTask = "hung-task"
  case lockup
  case unclassified

  init(_ message: Substring) {
    let reason = message.trimmingCharacters(in: .whitespaces)
    if reason.hasPrefix("Out of memory") { self = .outOfMemory }
    else if reason.hasPrefix("Attempted to kill init!") { self = .initExit }
    else if reason.hasPrefix("Fatal exception") { self = .fatalException }
    else if reason.hasPrefix("VFS: Unable to mount root fs") { self = .rootMount }
    else if reason.hasPrefix("hung_task:") { self = .hungTask }
    else if reason.hasPrefix("softlockup:") || reason.hasPrefix("Hard LOCKUP") { self = .lockup }
    else { self = .unclassified }
  }
}

enum GuestStorageFault: String {
  case imageOpen = "image-open-io"
  case imageUnlink = "image-unlink-io"
  case blockIO = "block-io"
  case bufferIO = "buffer-io"
  case ext4 = "ext4-error"
  case journalAbort = "journal-abort"

  static let diagnosticPrefix = "GROGU_STORAGE_FAULT:"
  private static let device = #"(?:vda|loop[0-9]{1,6})"#

  init?(consoleLine: String) {
    switch consoleLine {
    case "GROGU_WORKSPACE_OPEN:image-open:errno-5:settled",
         "GROGU_WORKSPACE_OPEN:image-open:errno-5:unsettled":
      self = .imageOpen
    case "GROGU_WORKSPACE_CLOSE:image-unlink:errno-5:retained":
      self = .imageUnlink
    default:
      guard (consoleLine.contains("I/O error") || consoleLine.contains("EXT4-fs error")
        || consoleLine.contains("Aborting journal")),
        let timestamp = consoleLine.range(
        of: #"^\[\s*[0-9]{1,12}\.[0-9]{1,9}\]\s+"#, options: .regularExpression)
      else { return nil }
      let message = consoleLine[timestamp.upperBound...]
      if message.range(
        of: #"^(?:blk_update_request: )?I/O error, dev \#(Self.device), sector [0-9]"#,
        options: .regularExpression) != nil { self = .blockIO }
      else if message.range(
        of: #"^Buffer I/O error on dev \#(Self.device), logical block [0-9]"#,
        options: .regularExpression) != nil { self = .bufferIO }
      else if message.range(
        of: #"^EXT4-fs error \(device \#(Self.device)\):"#,
        options: .regularExpression) != nil { self = .ext4 }
      else if message.range(
        of: #"^Aborting journal on device \#(Self.device)-[0-9]{1,6}\.$"#,
        options: .regularExpression) != nil { self = .journalAbort }
      else { return nil }
    }
  }
}

final class GuestConsoleReader: @unchecked Sendable {
  private let descriptor: Int32
  private let consume: @Sendable (Data) -> Void
  private let queue = DispatchQueue(label: "ai.grogu.member-worker.console")
  private let source: DispatchSourceRead

  init(descriptor: Int32, consume: @escaping @Sendable (Data) -> Void) throws {
    let flags = fcntl(descriptor, F_GETFL)
    try require(flags >= 0 && fcntl(descriptor, F_SETFL, flags | O_NONBLOCK) == 0,
                "Cannot configure the guest console reader.")
    self.descriptor = descriptor
    self.consume = consume
    source = DispatchSource.makeReadSource(fileDescriptor: descriptor, queue: queue)
    source.setEventHandler { [weak self] in self?.drain(limit: 16) }
    source.resume()
  }

  func finish() {
    source.cancel()
    // The VM has stopped. Wait for any receipt write and drain the remaining pipe bytes.
    queue.sync { drain(limit: nil) }
  }

  private func drain(limit: Int?) {
    var bytes = [UInt8](repeating: 0, count: 4096)
    var chunks = 0
    while limit.map({ chunks < $0 }) ?? true {
      let count = read(descriptor, &bytes, bytes.count)
      if count > 0 {
        consume(Data(bytes.prefix(count)))
        chunks += 1
      } else if count == 0 {
        source.cancel()
        return
      } else if errno != EINTR {
        if errno != EAGAIN {
          workerLog.error("Could not read the guest console.")
          source.cancel()
        }
        return
      }
    }
  }
}

final class GuestDeathConsole: @unchecked Sendable {
  private enum StopWitness: String {
    case postStart = "post-start"
    case postStartWithExit = "post-start-with-exit"
    case postDeadline = "post-deadline"
    case unmountStart = "unmount-start"
    case unmountSettled = "unmount-settled"

    init?(_ text: String) {
      switch text {
      case "GROGU_WORKER_STOP:post-start": self = .postStart
      case "GROGU_WORKER_STOP:post-start-with-exit": self = .postStartWithExit
      default:
        let timestamp = text.range(
          of: #"^\[\s*[0-9]{1,12}\.[0-9]{1,9}\]\s+"#, options: .regularExpression)
        let message = text[(timestamp?.upperBound ?? text.startIndex)...]
        switch message {
        case "systemd[1]: grogu-member-runtime-v2.service: State 'stop-post' timed out. Terminating.":
          self = .postDeadline
        case "systemd-shutdown[1]: Unmounting file systems.": self = .unmountStart
        case "systemd-shutdown[1]: All filesystems unmounted.": self = .unmountSettled
        default: return nil
        }
      }
    }
  }

  private let lock = NSLock()
  private var line: [UInt8] = []
  private var overflow = false
  private var reportedReceipt = false
  private var reportedPanic = false
  private var filesystemDiagnostics = 0
  private var storageFaults = Set<GuestStorageFault>()
  private var shutdownDiagnostics = Set<String>()
  private var stopWitnesses = Set<StopWitness>()
  private var lastCleanupPhase: String?
  private var serviceExitObserved = false
  private var relayWindowStart: TimeInterval?
  private var relayDiagnostics = 0
  private var sawGenerationMismatch = false
  private var reportedUnrecoverableGuest = false
  private var workspaceIOFailure = false
  private static let filesystemDiagnostic = #"^GROGU_FSCK_(EXIT:[0-9]{1,3}|INODE:[1-9][0-9]{0,9}|DETAIL:(journal-replay|manual-check-required|inode-list-truncated))$"#
  private static let shutdownDiagnostic =
    #"^GROGU_WORKER_SHUTDOWN:(admission|commands|initializer|maintenance|relay|engine|daemons|settled"# +
    #"|reason:signal:SIG(INT|TERM)|reason:exception:(listen|expire|maintenance|accept|handoff|shutdown)"# +
    #":(Refused|TimeoutError|PermissionError|OSError|RuntimeError|ValueError|OverflowError|MemoryError|Exception))$"#
  private static let relayFailure =
    "\(relayPhase):\(relayReason):\(relayError)"
  private static let relayPhase =
    "(peer|member|boot-read|hello|clock|ready|boot-write|boot-ack|member-read|member-dispatch|member-write)"
  private static let relayReason = "(" + [
    "invalid-peer", "invalid-bytes", "invalid-digest", "invalid-fields", "invalid-frame",
    "invalid-handle", "invalid-json", "invalid-language", "invalid-path", "invalid-range",
    "invalid-request", "invalid-version", "unknown-operation", "transport-timeout", "truncated-frame",
    "custody-changed", "relay-replaced", "protocol-refused", "deadline", "os-error",
    "unexpected-value", "unexpected-overflow", "guest-not-root", "guest-stopping",
    "cold-start-deadline", "hello-consumed", "generation-mismatch", "bootstrap-failed",
    "clock-consumed", "clock-stale", "clock-readback", "clock-not-acknowledged", "clock-ack-changed",
    "initializer-start", "relay-unavailable", "relay-stopping", "engine-unavailable", "engine-daemon-exited",
    "engine-browser-task-budget", "engine-job-cleanup", "engine-workspace-open", "engine-workspace-cleanup",
    "engine-workspace-io",
  ].joined(separator: "|") + ")"
  private static let relayError = "(refused|timeout|io|errno-[1-9][0-9]{0,2}|value-error|overflow)"
  private static let relayDiagnostic = "^GROGU_WORKER_CLOSE:\(relayFailure)$"
  private static let transitUUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
  private static let sendTransitDiagnostic =
    "^GROGU_SEND_TRANSIT_GUEST:\(transitUUID):\(transitUUID):[0-9]{1,10}$"
  private static let workspaceOpenStage =
    #"(cgroup|image-open|fallocate|mountpoint|mkfs|loop|mount|ownership|file-worker)"#
  static let workspaceOpenFault =
    #"\#(workspaceOpenStage):(errno-(?:[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])|io|timeout|value-error|refused)"#
  static let workspaceOpenCapacity =
    #"(admission:(member-warm-custody|workspace-custody|memory-shrink|memory-pressure|scratch-reserve|startup-memory)|loop:busy|\#(workspaceOpenStage):errno-28)"#
  private static let workspaceOpenDiagnostic =
    #"^GROGU_WORKSPACE_OPEN:(\#(workspaceOpenFault)|\#(workspaceOpenCapacity)):(settled|unsettled)$"#
  private static let workspaceCloseDiagnostic =
    #"^GROGU_WORKSPACE_CLOSE:(staging|unmount|loop-detach|mountpoint|cgroup|image-unlink|job-(?:container|channel|process|cgroup|browser|task-budget|sdk-cache)):(errno-(?:[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])|io|timeout|value-error|refused):retained$"#
  private static let exitDiagnostic =
    "^GROGU_WORKER_EXIT:(clean-(exit|signal)|exit|signal|oom-kill|unclean):[0-9]{1,3}:(boot|ready|workspace-open|dispatch|reply)(:\(relayFailure))?$"
  private static let deathDiagnostic =
    #"^GROGU_WORKER_DEATH:(exit|signal|oom-kill|unclean):[0-9]{1,3}:(boot|ready|workspace-open|dispatch|reply):(-|[0-9]{1,12}(,[0-9]{1,12}){3}(;[0-9]{1,12}(,[0-9]{1,12}){3}){0,3})"# +
    "(:\(relayFailure))?$"

  func sawWorkspaceIOFailure() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return workspaceIOFailure
  }

  func beginShutdownObservation() {
    lock.lock()
    defer { lock.unlock() }
    lastCleanupPhase = nil
    serviceExitObserved = false
    stopWitnesses.removeAll()
  }

  func shutdownObservation() -> String {
    lock.lock()
    defer { lock.unlock() }
    let processExit = stopWitnesses.contains(.postStartWithExit) ? "observed" : "unobserved"
    let postStarted = stopWitnesses.contains(.postStart) || stopWitnesses.contains(.postStartWithExit)
    let post = stopWitnesses.contains(.postDeadline) ? "deadline" : postStarted ? "started" : "unobserved"
    let unmount = stopWitnesses.contains(.unmountSettled) ? "settled" :
      stopWitnesses.contains(.unmountStart) ? "started" : "unobserved"
    let serviceExit = serviceExitObserved ? "observed" : "unobserved"
    return "cleanup=\(lastCleanupPhase ?? "unobserved") process-exit=\(processExit) stop-post=\(post) " +
      "service-exit=\(serviceExit) unmount=\(unmount)"
  }

  func consume(
    _ bytes: Data, uptime: TimeInterval = ProcessInfo.processInfo.systemUptime,
    onPanic: (GuestPanicReason, UInt32?) -> Void = { _, _ in },
    onUnrecoverableGuest: (String) -> Void = { _ in }
  ) -> [String] {
    lock.lock()
    defer { lock.unlock() }
    var reports: [String] = []
    for byte in bytes {
      if byte == 10 || byte == 13 {
        let text = String(decoding: line, as: UTF8.self)
        if !overflow && (text.hasPrefix("[") || text.hasPrefix("GROGU_WORKSPACE_")),
          let fault = GuestStorageFault(consoleLine: text),
          storageFaults.insert(fault).inserted
        {
          reports.append(GuestStorageFault.diagnosticPrefix + fault.rawValue)
        }
        if !reportedPanic && text.contains("Kernel panic - not syncing:"),
          let prefix = text.range(
            of: #"^(?:\[\s?[0-9 ]+\.[0-9]+\]\s*)?Kernel panic - not syncing:"#,
            options: .regularExpression)
        {
          reports.append("kernel-panic")
          reportedPanic = true
          let message = text[prefix.upperBound...].trimmingCharacters(in: .whitespaces)
          let reason = GuestPanicReason(message[...])
          let initExitPrefix = "Attempted to kill init! exitcode=0x"
          var initExitCode: UInt32?
          if !overflow && reason == .initExit && message.hasPrefix(initExitPrefix) {
            let digits = message.dropFirst(initExitPrefix.count)
            if digits.utf8.count == 8 && digits.utf8.allSatisfy({
              (48...57).contains($0) || (97...102).contains($0)
            }) {
              initExitCode = UInt32(digits, radix: 16)
            }
          }
          onPanic(reason, initExitCode)
        } else if !overflow && !reportedReceipt && text.hasPrefix("GROGU_WORKER_DEATH:"),
          text.range(of: Self.deathDiagnostic, options: .regularExpression) != nil
        {
          reports.append(String(text.dropFirst("GROGU_WORKER_DEATH:".count)))
          reportedReceipt = true
        } else if !overflow && text.hasPrefix("GROGU_WORKER_EXIT:"),
          text.range(of: Self.exitDiagnostic, options: .regularExpression) != nil
        {
          serviceExitObserved = true
          reports.append(text)
          if !reportedUnrecoverableGuest {
            reportedUnrecoverableGuest = true
            onUnrecoverableGuest("service-exit")
          }
        } else if !overflow && text.hasPrefix("GROGU_WORKER_SHUTDOWN:"),
          text.range(of: Self.shutdownDiagnostic, options: .regularExpression) != nil
        {
          if !text.hasPrefix("GROGU_WORKER_SHUTDOWN:reason:") {
            lastCleanupPhase = String(text.dropFirst("GROGU_WORKER_SHUTDOWN:".count))
          }
          if shutdownDiagnostics.insert(text).inserted { reports.append(text) }
        } else if !overflow && text.hasPrefix("GROGU_SEND_TRANSIT_GUEST:"),
          text.range(of: Self.sendTransitDiagnostic, options: .regularExpression) != nil
        {
          reports.append(text)
        } else if !overflow &&
          (text.hasPrefix("GROGU_WORKER_STOP:") || text.contains("systemd")),
          let witness = StopWitness(text)
        {
          if stopWitnesses.insert(witness).inserted {
            reports.append("GROGU_WORKER_STOP:\(witness.rawValue)")
          }
        } else if !overflow && filesystemDiagnostics < 32 && text.hasPrefix("GROGU_FSCK_"),
          text.range(of: Self.filesystemDiagnostic, options: .regularExpression) != nil
        {
          reports.append(text)
          filesystemDiagnostics += 1
        } else if !overflow &&
          ((text.hasPrefix("GROGU_WORKER_CLOSE:")
            && text.range(of: Self.relayDiagnostic, options: .regularExpression) != nil)
            || (text.hasPrefix("GROGU_WORKSPACE_OPEN:")
              && text.range(of: Self.workspaceOpenDiagnostic, options: .regularExpression) != nil)
            || (text.hasPrefix("GROGU_WORKSPACE_CLOSE:")
              && text.range(of: Self.workspaceCloseDiagnostic, options: .regularExpression) != nil))
        {
          if text == "GROGU_WORKER_CLOSE:ready:engine-workspace-io:refused"
            || text == "GROGU_WORKER_CLOSE:member-write:engine-workspace-io:refused"
            || (text.hasPrefix("GROGU_WORKSPACE_") && text.contains(":errno-5:"))
          {
            workspaceIOFailure = true
          }
          switch text {
          case "GROGU_WORKER_CLOSE:ready:generation-mismatch:refused",
               "GROGU_WORKER_CLOSE:clock:generation-mismatch:refused":
            sawGenerationMismatch = true
          case "GROGU_WORKER_CLOSE:ready:cold-start-deadline:refused",
               "GROGU_WORKER_CLOSE:clock:cold-start-deadline:refused":
            if sawGenerationMismatch && !reportedUnrecoverableGuest {
              reportedUnrecoverableGuest = true
              onUnrecoverableGuest("cold-start-deadline")
            }
          default:
            // A ready guest never clears an engine fence or restarts a daemon within its boot.
            if text.hasPrefix("GROGU_WORKER_CLOSE:ready:engine-") && text.hasSuffix(":refused")
              && !reportedUnrecoverableGuest
            {
              reportedUnrecoverableGuest = true
              onUnrecoverableGuest(String(
                text.dropFirst("GROGU_WORKER_CLOSE:ready:".count).dropLast(":refused".count)))
            }
          }
          if relayWindowStart.map({ uptime - $0 >= 60 }) ?? true {
            relayWindowStart = uptime
            relayDiagnostics = 0
          }
          if relayDiagnostics < 16 {
            reports.append(text)
            relayDiagnostics += 1
          }
        }
        line.removeAll(keepingCapacity: true)
        overflow = false
      } else if line.count < 384 {
        line.append(byte)
      } else {
        overflow = true
      }
    }
    return reports
  }
}

// The pre-mount hook emits one fixed status. Console bytes never leave the pipe reader.
final class RootCheckConsole: @unchecked Sendable {
  enum Result: String {
    case clean = "CLEAN", repaired = "REPAIRED", error = "ERROR_FS", failed = "CHECK_FAILED"
  }

  private let lock = NSLock()
  private var line: [UInt8] = []
  private var overflow = false
  private var sealed = false
  private var result: Result?

  func consume(_ bytes: Data) -> Result? {
    lock.lock()
    defer { lock.unlock() }
    guard !sealed, result == nil else { return nil }
    for byte in bytes {
      if byte == 10 || byte == 13 {
        if !overflow {
          let text = String(decoding: line, as: UTF8.self)
          let prefix = "GROGU_ROOT_CHECK:"
          if text.hasPrefix(prefix), let parsed = Result(rawValue: String(text.dropFirst(prefix.count))) {
            result = parsed
            line.removeAll()
            return parsed
          }
        }
        line.removeAll(keepingCapacity: true)
        overflow = false
      } else if line.count < 32 {
        line.append(byte)
      } else {
        overflow = true
      }
    }
    return nil
  }

  func seal() -> Result? {
    lock.lock()
    defer { lock.unlock() }
    sealed = true
    line.removeAll()
    return result
  }
}

struct HostClockSample {
  let unixNs: Int
  let monotonicNs: UInt64

  static func capture() throws -> HostClockSample {
    var time = timespec()
    try require(
      clock_gettime(CLOCK_REALTIME, &time) == 0 && time.tv_sec > 0
        && time.tv_nsec >= 0 && time.tv_nsec < 1_000_000_000,
      "Native host clock is unavailable.")
    let (seconds, overflow) = time.tv_sec.multipliedReportingOverflow(by: 1_000_000_000)
    let (value, addedOverflow) = seconds.addingReportingOverflow(time.tv_nsec)
    try require(!overflow && !addedOverflow, "Native host clock exceeds its integer bound.")
    return HostClockSample(unixNs: value, monotonicNs: DispatchTime.now().uptimeNanoseconds)
  }
}

/// Bounded guest clock drift: 100 ppm of the elapsed host monotonic interval.
func guestDrift(_ elapsed: UInt64) -> Int { Int(min(elapsed, UInt64(Int.max)) / 10_000) }

/// The networkless guest free-runs on host monotonic time, but timed slews the host wall clock
/// (about 700 ppm after a cold boot regains NTP) and steps larger offsets. Comparisons with the
/// live host wall clock allow 1000 ppm of that slew, capped at one second.
func hostWallSlew(_ elapsed: UInt64) -> Int { Int(min(elapsed / 1_000, 1_000_000_000)) }

struct BootClock {
  let sample: HostClockSample
  let acknowledgedAt: UInt64
  let wallRoundTrip: Int
}

enum BootResult {
  case hello(String)
  case clock(BootClock)
  case clockDeferred
  case ready(Bool)
}

struct BootProof {
  let result: BootResult
  let observedAt: UInt64
  let expiresAt: UInt64
  var maintenance: GuestMaintenance? = nil
  var memory: GuestMemory? = nil
  var clockDrift: BootProofFailure? = nil
  var supportsHostDiskPressure = false
  var supportsMemoryTelemetry = false
  var memoryTelemetry: [String: Int]? = nil
}

struct GuestMemory {
  let total: UInt64
  let available: UInt64
  let stalled: Bool
  let admissionPressure: Bool
  let budgetReady: Bool

  init(_ value: Any, budgetRequested: Bool = false) throws {
    var keys: Set<String> = ["totalBytes", "availableBytes", "stalled", "admissionPressure"]
    if budgetRequested { keys.insert("budgetReady") }
    guard let object = value as? [String: Any],
      Set(object.keys) == keys
    else { throw WorkerError.refused("Invalid guest memory status.") }
    let total = try boundedInteger(
      object["totalBytes"], maximum: WorkerMemoryEnvelope.wireMaximum, minimum: 1)
    self.total = UInt64(total)
    available = UInt64(try boundedInteger(object["availableBytes"], maximum: total, minimum: 0))
    stalled = try boolean(object["stalled"])
    admissionPressure = try boolean(object["admissionPressure"])
    budgetReady = budgetRequested ? try boolean(object["budgetReady"]) : false
  }
}

struct GuestMaintenance {
  enum Result: String {
    case pending, ok, busy, failed
  }

  let sequence: Int
  let result: Result
  let freeBytes: Int
  let reclaimableWarmBytes: Int
  let spaceBlocked: Bool

  init(_ value: Any) throws {
    let legacy: Set<String> = ["sequence", "result", "freeBytes"]
    guard let object = value as? [String: Any],
      Set(object.keys) == legacy
        || Set(object.keys) == legacy.union(["reclaimableWarmBytes", "spaceBlocked"]),
      let rawResult = object["result"] as? String, let result = Result(rawValue: rawResult)
    else { throw WorkerError.refused("Invalid guest maintenance status.") }
    sequence = try boundedInteger(object["sequence"], maximum: Int.max, minimum: 0)
    freeBytes = try boundedInteger(object["freeBytes"], maximum: Int.max, minimum: 0)
    if let warm = object["reclaimableWarmBytes"] {
      reclaimableWarmBytes = try boundedInteger(warm, maximum: Int.max - freeBytes, minimum: 0)
      spaceBlocked = try boolean(object["spaceBlocked"])
    } else {
      reclaimableWarmBytes = 0
      spaceBlocked = false
    }
    try require((sequence == 0) == (result == .pending), "Invalid guest maintenance sequence.")
    self.result = result
  }
}

struct GuestDiskWarnings {
  enum Tier: Int, CaseIterable, Hashable {
    case warning = 1024
    case critical = 768

    var bytes: Int { rawValue * 1024 * 1024 }
  }

  enum Pressure: String {
    case normal, warning, critical

    init(freeBytes: Int) {
      if freeBytes < Tier.critical.bytes {
        self = .critical
      } else if freeBytes < Tier.warning.bytes {
        self = .warning
      } else {
        self = .normal
      }
    }
  }

  private(set) var pressure: Pressure?
  private var lowSamples = 0
  private var healthySince: DispatchTime?

  mutating func sample(
    freeBytes: Int, spaceBlocked: Bool = false, now: DispatchTime = .now()
  ) -> (due: Tier?, recovered: Bool) {
    let next = spaceBlocked ? .critical : Pressure(freeBytes: freeBytes)
    if next == .normal {
      lowSamples = 0
      if pressure == nil { pressure = .normal }
      guard pressure != .normal else { return (nil, false) }
      guard freeBytes >= Tier.warning.bytes + 256 * 1024 * 1024 else {
        healthySince = nil
        return (nil, false)
      }
      let start = healthySince ?? now
      healthySince = start
      if now >= start + .seconds(600) {
        pressure = .normal
        return (nil, true)
      }
      return (nil, false)
    }
    healthySince = nil
    let first = pressure == nil || pressure == .normal
    if first {
      lowSamples += 1
      guard lowSamples >= 2 || spaceBlocked else { return (nil, false) }
    }
    pressure = pressure == .critical ? .critical : next
    return (first ? (next == .critical ? .critical : .warning) : nil, false)
  }
}

struct BootProofFailure: Equatable {
  let field: String
  let reason: String
  var clockErrorNs: Int? = nil

  var clockDiagnostic: String {
    clockErrorNs.map { " clockErrorNs=\($0)" } ?? ""
  }
}

struct BootExchange {
  let op: String
  let bootId: String
  let guestBootId: String?
  let clock: BootClock?
  let control: Bool
  var sampleMemory = false
  var memoryBudget: UInt64? = nil
  var hostDiskLow: Bool? = nil
  var admitted = false
  var idleClockCorrection = false
  var sampleMemoryTelemetry = false

  func request(_ sample: HostClockSample) throws -> Data {
    var object: [String: Any] = ["version": bootVersion, "op": op, "bootId": bootId]
    if let guestBootId { object["guestBootId"] = guestBootId }
    if op == "clock" { object["sampledUnixTimeNs"] = sample.unixNs }
    if idleClockCorrection { object["idleOnly"] = true }
    if op == "ready" { object["control"] = control }
    if sampleMemory { object["sampleMemory"] = true }
    if sampleMemoryTelemetry { object["sampleMemoryTelemetry"] = true }
    if let memoryBudget { object["memoryBudgetBytes"] = memoryBudget }
    if let hostDiskLow { object["hostDiskLow"] = hostDiskLow }
    return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  func validate(
    _ data: Data, sent: HostClockSample, received: HostClockSample,
    report: (BootProofFailure) -> Void = { _ in }
  ) throws -> BootProof {
    func checking<T>(_ field: String, _ reason: String, _ operation: () throws -> T) throws -> T {
      do { return try operation() }
      catch {
        report(BootProofFailure(field: field, reason: reason))
        throw error
      }
    }

    func check(_ condition: Bool, _ field: String, _ reason: String, _ message: String) throws {
      try checking(field, reason) { try require(condition, message) }
    }

    try check(data.count <= bootFrameLimit, "frame", "too-large", "Boot proof exceeds its frame bound.")
    let deadline = "Boot exchange exceeded its measured deadline."
    try check(received.monotonicNs >= sent.monotonicNs, "hostMonotonic", "moved-backward", deadline)
    try check(received.monotonicNs - sent.monotonicNs < 5_000_000_000,
              "hostMonotonic", "deadline", deadline)
    try check(received.unixNs >= sent.unixNs, "hostWallClock", "moved-backward", deadline)
    try check(received.unixNs - sent.unixNs < 5_000_000_000, "hostWallClock", "deadline", deadline)
    let object = try checking("frame", "invalid-json") { try privateJSONObject(data) }
    let binding = "Boot proof has a stale or invalid native binding."
    try check(object["version"] as? String == bootVersion, "version", "mismatched", binding)
    try check(object["op"] as? String == op, "op", "mismatched", binding)
    try check(object["bootId"] as? String == bootId, "bootId", "mismatched", binding)
    var keys: Set<String> = ["version", "op", "bootId", "guestBootId"]
    if op == "hello" {
      let supportsHostDiskPressure = try object["hostDiskPressure"].map { try boolean($0) } ?? false
      if supportsHostDiskPressure { keys.insert("hostDiskPressure") }
      let supportsMemoryTelemetry = try object["memoryTelemetry"].map { try boolean($0) } ?? false
      if supportsMemoryTelemetry { keys.insert("memoryTelemetry") }
      guard Set(object.keys) == keys && canonicalUUID(object["guestBootId"]),
        let identity = object["guestBootId"] as? String
      else { throw WorkerError.refused("Guest boot identity is invalid.") }
      return BootProof(
        result: .hello(identity), observedAt: received.monotonicNs,
        expiresAt: sent.monotonicNs + 5_000_000_000, supportsHostDiskPressure: supportsHostDiskPressure,
        supportsMemoryTelemetry: supportsMemoryTelemetry)
    }
    try check(
      object["guestBootId"] as? String == guestBootId && guestBootId != nil,
      "guestBootId", "mismatched",
      "Guest boot generation changed.")
    keys.formUnion(["sampledUnixTimeNs", "readbackUnixTimeNs"])
    let epoch = try checking("sampledUnixTimeNs", "invalid-integer") {
      try boundedInteger(object["sampledUnixTimeNs"], maximum: Int.max, minimum: 1)
    }
    if idleClockCorrection, object["deferred"] != nil {
      try check(Set(object.keys) == keys.subtracting(["readbackUnixTimeNs"]).union(["idleOnly", "deferred"])
        && (try boolean(object["idleOnly"])) && (try boolean(object["deferred"]))
        && epoch == sent.unixNs, "deferred", "invalid", binding)
      return BootProof(result: .clockDeferred, observedAt: received.monotonicNs,
                       expiresAt: sent.monotonicNs + 5_000_000_000)
    }
    let readback = try checking("readbackUnixTimeNs", "invalid-integer") {
      try boundedInteger(object["readbackUnixTimeNs"], maximum: Int.max, minimum: 1)
    }
    let anchor: HostClockSample
    let earliest: UInt64
    let wallMinimum: Int?
    if op == "clock" {
      if idleClockCorrection {
        try check(object["idleOnly"] as? Bool == true, "idleOnly", "mismatched", binding)
        keys.insert("idleOnly")
      }
      anchor = sent
      earliest = received.monotonicNs
      wallMinimum = nil
    } else {
      guard op == "ready", let clock else {
        report(BootProofFailure(field: "clock", reason: "unacknowledged"))
        throw WorkerError.refused("Readiness requires acknowledged boot clock custody.")
      }
      anchor = clock.sample
      earliest = clock.acknowledgedAt
      try check(sent.monotonicNs >= earliest, "hostMonotonic", "before-acknowledgement",
                "Readiness preceded clock acknowledgement.")
      let wallElapsed = sent.monotonicNs > clock.sample.monotonicNs
        ? sent.monotonicNs - clock.sample.monotonicNs : 0
      wallMinimum = max(
        0,
        sent.unixNs - clock.wallRoundTrip - guestDrift(sent.monotonicNs - earliest)
          - hostWallSlew(wallElapsed))
      keys.formUnion(["control", "ready"])
      let reportedControl = try checking("control", "invalid-boolean") { try boolean(object["control"]) }
      try check(reportedControl == control, "control", "mismatched", "Boot proof control phase changed.")
      if sampleMemory {
        try require(try boolean(object["sampleMemory"]), "Boot memory request binding changed.")
        keys.insert("sampleMemory")
      }
      if sampleMemoryTelemetry {
        try require(try boolean(object["sampleMemoryTelemetry"]),
                    "Boot memory telemetry request binding changed.")
        keys.insert("sampleMemoryTelemetry")
      }
      if let memoryBudget {
        let reported = try boundedInteger(
          object["memoryBudgetBytes"], maximum: WorkerMemoryEnvelope.wireMaximum, minimum: 1)
        try require(UInt64(reported) == memoryBudget, "Boot memory budget binding changed.")
        keys.insert("memoryBudgetBytes")
      }
      if let hostDiskLow {
        let reported = try boolean(object["hostDiskLow"])
        try require(reported == hostDiskLow, "Boot disk pressure binding changed.")
        keys.insert("hostDiskLow")
      }
    }
    let unacknowledged = "Boot clock proof is stale or unacknowledged."
    let liveReady = admitted && op == "ready"
    try check(epoch == anchor.unixNs || (liveReady && epoch > anchor.unixNs),
              "sampledUnixTimeNs", "mismatched", unacknowledged)
    try check(sent.monotonicNs >= anchor.monotonicNs, "hostMonotonic", "before-clock-sample", unacknowledged)
    let minimumElapsed = sent.monotonicNs > earliest ? sent.monotonicNs - earliest : 0
    let maximumElapsed = received.monotonicNs - anchor.monotonicNs
    try check(maximumElapsed <= UInt64(Int.max - anchor.unixNs), "sampledUnixTimeNs", "interval-overflow",
              "Boot clock interval overflow.")
    // The networkless guest clock free-runs while the host wall clock is disciplined.
    let drift = guestDrift(maximumElapsed)
    let intervalFailure: BootProofFailure?
    let sampledMin = anchor.unixNs + Int(minimumElapsed) - drift
    let sampledMax = anchor.unixNs + Int(maximumElapsed)
    if epoch != anchor.unixNs {
      intervalFailure = BootProofFailure(
        field: "sampledUnixTimeNs", reason: "changed-during-admission", clockErrorNs: readback - received.unixNs)
    } else if let wallMinimum, readback < wallMinimum {
      intervalFailure = BootProofFailure(
        field: "readbackUnixTimeNs", reason: "behind-host-clock", clockErrorNs: readback - wallMinimum)
    } else if readback < sampledMin {
      intervalFailure = BootProofFailure(
        field: "readbackUnixTimeNs", reason: "behind-sampled-interval", clockErrorNs: readback - sampledMin)
    } else if readback - sampledMax > drift {
      intervalFailure = BootProofFailure(
        field: "readbackUnixTimeNs", reason: "ahead-of-sampled-interval", clockErrorNs: readback - sampledMax - drift)
    } else if readback - received.unixNs > drift + hostWallSlew(maximumElapsed) {
      intervalFailure = BootProofFailure(
        field: "readbackUnixTimeNs", reason: "ahead-of-host-clock",
        clockErrorNs: readback - received.unixNs - drift - hostWallSlew(maximumElapsed))
    } else {
      intervalFailure = nil
    }
    if let intervalFailure, !liveReady {
      report(intervalFailure)
      throw WorkerError.bootClockOutsideInterval
    }
    if op == "ready", !control, let failure = object["failure"] {
      keys.insert("failure")
      guard Set(object.keys) == keys, try boolean(object["ready"]) == false,
        let diagnostic = failure as? [String: Any], Set(diagnostic.keys) == ["phase", "reason"],
        let phase = diagnostic["phase"] as? String,
        ["bootstrap", "root", "media", "layout", "containerd", "network", "dockerd",
         "member-files", "image-import", "engine"].contains(phase),
        let reason = diagnostic["reason"] as? String, ["refused", "no-space"].contains(reason)
      else { throw WorkerError.refused("Invalid guest startup diagnostic.") }
      let label = reason == "no-space" ? "disk_full" : reason
      throw WorkerError.refused("Guest initialization failed in \(phase) (\(label)).")
    }
    var maintenance: GuestMaintenance?
    if op == "ready", !control, let value = object["maintenance"] {
      try require(try boolean(object["ready"]), "Maintenance requires guest readiness.")
      keys.insert("maintenance")
      maintenance = try GuestMaintenance(value)
    }
    var memory: GuestMemory?
    if sampleMemory, let value = object["memory"] {
      try require(!control && (try boolean(object["ready"])), "Memory requires guest readiness.")
      keys.insert("memory")
      memory = try GuestMemory(value, budgetRequested: memoryBudget != nil)
    }
    var memoryTelemetry: [String: Int]?
    if sampleMemoryTelemetry, let value = object["memoryTelemetry"] {
      try require(try boolean(object["ready"]), "Memory telemetry requires guest readiness.")
      keys.insert("memoryTelemetry")
      let fields = ["anonymousBytes", "kernelBytes", "pressureSomeBasisPoints",
                    "pressureFullBasisPoints", "oomKills", "openWorkspaces", "idleWorkspaces"]
      if let sample = value as? [String: Any], Set(sample.keys) == Set(fields) {
        let parsed = try? Dictionary(uniqueKeysWithValues: fields.map { key in
          (key, try boundedInteger(sample[key], maximum: key.hasPrefix("pressure") ? 10_000
            : WorkerMemoryEnvelope.wireMaximum, minimum: 0))
        })
        if let parsed, let idle = parsed["idleWorkspaces"], let open = parsed["openWorkspaces"],
          idle <= open {
          memoryTelemetry = parsed
        }
      }
    }
    if let missing = keys.subtracting(object.keys).min() {
      try check(false, missing, "missing", "Unexpected boot proof fields.")
    }
    try check(object.count == keys.count, "fields", "unexpected-field", "Unexpected boot proof fields.")
    if op == "clock" {
      return BootProof(
        result: .clock(
          BootClock(
            sample: sent, acknowledgedAt: received.monotonicNs,
            wallRoundTrip: received.unixNs - sent.unixNs)),
        observedAt: received.monotonicNs,
        expiresAt: sent.monotonicNs + 5_000_000_000)
    }
    return BootProof(
      result: .ready(try checking("ready", "invalid-boolean") { try boolean(object["ready"]) }),
      observedAt: received.monotonicNs,
      expiresAt: sent.monotonicNs + 5_000_000_000, maintenance: maintenance,
      memory: memory, clockDrift: intervalFailure, memoryTelemetry: memoryTelemetry)
  }
}

// The service's startup projection; no separate VM, clock setter, or member authority.
struct WorkerStartup {
  enum Phase: String { case hello, clock, ready, admitted, closed }
  let bootId = UUID().uuidString.lowercased()
  private(set) var deadline: UInt64
  private(set) var hasAdmitted = false
  private(set) var supportsHostDiskPressure = false
  private(set) var supportsMemoryTelemetry = false
  private(set) var phase = Phase.hello
  private(set) var generation: UInt64 = 0
  private var guestBootId: String?
  private var clock: BootClock?
  var admitted: Bool { phase == .admitted }
  var clockEpoch: Int? { clock?.sample.unixNs }

  init(now: UInt64) { deadline = now + 600_000_000_000 }

  mutating func refreshClock(now: UInt64) -> Bool {
    guard phase == .ready || phase == .admitted else { return false }
    if phase == .admitted { deadline = now + 10_000_000_000 }
    generation += 1
    clock = nil
    phase = .clock
    return true
  }

  mutating func begin(now: UInt64) throws -> UInt64 {
    try require(now < deadline && phase != .closed && !admitted, "Worker startup expired.")
    generation += 1
    return generation
  }

  func current(_ token: UInt64, now: UInt64) -> Bool {
    token == generation && phase != .closed && !admitted && now < deadline
  }

  mutating func retire(_ token: UInt64) {
    if token == generation { generation += 1 }
  }

  func exchange(
    control: Bool = false, sampleMemory: Bool = false, memoryBudget: UInt64? = nil,
    hostDiskLow: Bool? = nil, sampleMemoryTelemetry: Bool = false
  )
    throws -> BootExchange
  {
    let op: String
    switch phase {
    case .hello: op = "hello"
    case .clock: op = "clock"
    case .ready, .admitted: op = "ready"
    case .closed: throw WorkerError.refused("Worker startup is closed.")
    }
    try require(!control || admitted, "Member control requires guest readiness.")
    try require(!sampleMemory || (admitted && !control), "Memory sampling requires admitted maintenance.")
    try require(memoryBudget == nil || sampleMemory, "A memory budget requires a memory sample.")
    try require(hostDiskLow == nil || (supportsHostDiskPressure && op == "ready" && !control),
                "A host disk sample requires supported private readiness.")
    return BootExchange(
      op: op, bootId: bootId, guestBootId: guestBootId, clock: clock, control: control,
      sampleMemory: sampleMemory, memoryBudget: memoryBudget, hostDiskLow: hostDiskLow,
      admitted: admitted,
      sampleMemoryTelemetry: sampleMemoryTelemetry && supportsMemoryTelemetry && op == "ready" && !control)
  }

  func clockCorrection() throws -> BootExchange {
    try require(admitted, "Clock correction requires an admitted boot.")
    return BootExchange(
      op: "clock", bootId: bootId, guestBootId: guestBootId, clock: nil, control: false,
      idleClockCorrection: true)
  }

  mutating func acceptClockCorrection(_ proof: BootProof, now: UInt64) throws {
    try require(admitted && now >= proof.observedAt && now < proof.expiresAt,
                "Clock correction proof expired.")
    guard case .clock(let corrected) = proof.result else {
      throw WorkerError.refused("Unexpected clock correction proof.")
    }
    clock = corrected
  }

  mutating func accept(_ proof: BootProof, token: UInt64, now: UInt64) throws -> Bool {
    guard current(token, now: now) else { return false }
    try require(now >= proof.observedAt && now < proof.expiresAt, "Boot proof callback expired.")
    switch (phase, proof.result) {
    case (.hello, .hello(let identity)):
      guestBootId = identity
      supportsHostDiskPressure = proof.supportsHostDiskPressure
      supportsMemoryTelemetry = proof.supportsMemoryTelemetry
      phase = .clock
    case (.clock, .clock(let proof)): clock = proof; phase = .ready
    case (.ready, .ready(let ready)):
      if ready {
        phase = .admitted
        hasAdmitted = true
      }
    default: throw WorkerError.refused("Unexpected startup proof phase.")
    }
    return true
  }

  mutating func close() { phase = .closed; generation += 1 }
}

#if MEMBER_WORKER_TEST
struct ProofClockConsole {
  private static let notice =
    #"(?:^|\s)systemd-timesyncd\[[0-9]+\]: Initial (?:clock synchronization to |synchronization to time server )"#
  private var pending = [UInt8]()
  private var overflow = false
  private(set) var synchronized = false

  mutating func consume(_ bytes: Data) {
    guard !synchronized else { return }
    for byte in bytes {
      if byte == 10 {
        if !overflow, String(decoding: pending, as: UTF8.self)
          .range(of: Self.notice, options: .regularExpression) != nil
        {
          synchronized = true
          return
        }
        pending.removeAll(keepingCapacity: true)
        overflow = false
      } else if pending.count < 1024 {
        pending.append(byte)
      } else {
        overflow = true
      }
    }
  }
}
#endif

extension WorkerService {
  func probeBoot() {
    guard !finishing && !startup.admitted && !bootProbePending else { return }
    if DispatchTime.now().uptimeNanoseconds >= startup.deadline {
      finishBootTimeout()
      return
    }
    guard clockTransportAvailable else { return }
    #if MEMBER_WORKER_TEST
    if let proofClockReady, !proofClockReady() {
      if DispatchTime.now().uptimeNanoseconds < startup.deadline { retryBoot() }
      return
    }
    #endif
    do {
      let token = try startup.begin(now: DispatchTime.now().uptimeNanoseconds)
      let exchange = try startup.exchange(
        hostDiskLow: startup.supportsHostDiskPressure && startup.phase == .ready ? sampleHostDiskLow() : nil,
        sampleMemoryTelemetry: memoryTelemetryDue)
      guard let device = vm.socketDevices.first as? VZVirtioSocketDevice else {
        throw WorkerError.refused("Guest boot transport is absent.")
      }
      bootProbePending = true
      var connected = false
      DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(5)) {
        if self.startup.current(token, now: DispatchTime.now().uptimeNanoseconds)
          && !connected && !self.finishing
        {
          self.bootProbePending = false
          self.startup.retire(token)
          self.retryBoot()
        }
      }
      device.connect(toPort: guestPort) { result in
        connected = true
        guard !self.finishing,
          self.startup.current(token, now: DispatchTime.now().uptimeNanoseconds)
        else {
          if case .success(let connection) = result { connection.close() }
          return
        }
        switch result {
        case .failure:
          self.bootProbePending = false
          self.startup.retire(token)
          self.retryBoot()
        case .success(let connection):
          self.bootConnection = connection
          DispatchQueue.global().async {
            var failure: BootProofFailure?
            do {
              let socket = try FramedSocket(connection.fileDescriptor, seconds: 5)
              let sent = try HostClockSample.capture()
              try socket.writeFrame(exchange.request(sent))
              let bytes = try socket.readFrame(maximum: bootFrameLimit)
              let received = try HostClockSample.capture()
              let proof = try exchange.validate(bytes, sent: sent, received: received) { failure = $0 }
              DispatchQueue.main.async {
                connection.close()
                guard !self.finishing,
                  self.startup.current(token, now: DispatchTime.now().uptimeNanoseconds)
                else { return }
                self.bootProbePending = false
                self.bootConnection = nil
                self.acceptBoot(proof, token: token, hostDiskLow: exchange.hostDiskLow)
              }
            } catch {
              let reason: String
              if error is FramedSocket.EndOfStream {
                reason = "The guest closed before returning a boot frame."
              } else {
                reason = ((error as? WorkerError)?.errorDescription ?? "Boot exchange failed.")
                  + (failure?.clockDiagnostic ?? "")
              }
              DispatchQueue.main.async {
                if !self.finishing,
                  self.startup.current(token, now: DispatchTime.now().uptimeNanoseconds)
                {
                  if exchange.op == "ready" && !self.clockTransportAvailable {
                    self.startup.retire(token)
                    connection.close()
                    self.bootConnection = nil
                    self.bootProbePending = false
                    return
                  }
                  #if MEMBER_WORKER_TEST
                  if self.proofConsole != nil {
                    FileHandle.standardError.write(
                      Data("Disposable boot \(exchange.op) refused: \(error.localizedDescription)\n".utf8))
                  }
                  #endif
                  self.finish(code: 70, message: "Guest boot \(exchange.op) refused: \(reason)")
                } else { connection.close() }
              }
            }
          }
        }
      }
    } catch {
      if DispatchTime.now().uptimeNanoseconds >= startup.deadline {
        finishBootTimeout()
      } else {
        finish(code: 124, message: "Worker startup expired or boot transport is absent.")
      }
    }
  }

  func retryBoot() {
    let generation = startup.generation
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(500)) {
      if self.startup.generation == generation { self.probeBoot() }
    }
  }

  func acceptBoot(_ proof: BootProof, token: UInt64, hostDiskLow: Bool? = nil) {
    guard !finishing,
      startup.current(token, now: DispatchTime.now().uptimeNanoseconds)
    else { return }
    do {
      let wasAdmitted = startup.hasAdmitted
      let accepted = try startup.accept(proof, token: token, now: DispatchTime.now().uptimeNanoseconds)
      if accepted, case .hello = proof.result { _ = rootCheck.seal() }
      if clockRefreshRequested && startup.phase == .ready {
        refreshGuestClock()
      } else if !startup.admitted {
        retryBoot()
      } else {
        if let maintenance = proof.maintenance {
          recordMaintenance(maintenance, hostDiskLow: hostDiskLow)
        }
        recordMemoryTelemetry(proof.memoryTelemetry)
        if !wasAdmitted { scheduleMaintenanceProbe() }
      }
    } catch { finish(code: 70, message: "Guest boot proof changed phase or expired.") }
  }
}
