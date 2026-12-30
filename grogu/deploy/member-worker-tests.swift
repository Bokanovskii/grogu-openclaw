import Darwin
import Foundation
import Virtualization

try checkNativeReplyIsolation()
if CommandLine.arguments.last == "native-replies" { exit(0) }

let rootCheck = RootCheckConsole()
precondition(rootCheck.consume(Data("not GROGU_ROOT_CHECK:ERROR_FS\n".utf8)) == nil)
precondition(rootCheck.consume(Data("GROGU_ROOT_CHECK:ERROR_FS extra content\n".utf8)) == nil)
precondition(rootCheck.consume(Data("GROGU_ROOT_CH".utf8)) == nil)
precondition(rootCheck.consume(Data("ECK:ERROR_FS\r\n".utf8)) == .error)
precondition(rootCheck.consume(Data("GROGU_ROOT_CHECK:REPAIRED\n".utf8)) == nil)
precondition(rootCheck.seal() == .error)

let guestDeath = GuestDeathConsole()
precondition(guestDeath.consume(Data("GROGU_WORKER_DEATH:exit:1:private input:-\n".utf8)).isEmpty)
precondition(guestDeath.consume(Data("GROGU_WORKER_DEATH:oom-".utf8)).isEmpty)
precondition(
  guestDeath.consume(Data("kill:9:workspace-open:92738,34,2,1\n".utf8))
    == ["oom-kill:9:workspace-open:92738,34,2,1"])
precondition(guestDeath.consume(Data("GROGU_WORKER_DEATH:signal:9:reply:-\n".utf8)).isEmpty)
precondition(
  guestDeath.consume(Data("[   23.263] Kernel panic - not syncing: private detail\n".utf8))
    == ["kernel-panic"])
let initPanics: [(String, UInt32?)] = [
  ("0x00000100", 0x100),
  ("0x0000000b", 0x0b),
  ("0x00000009 private detail", nil),
  ("0x+0000009", nil),
]
for (value, expected) in initPanics {
  let console = GuestDeathConsole()
  let line = "[   23.263] Kernel panic - not syncing: Attempted to kill init! exitcode=\(value)\n"
  let receipt = console.consume(Data(line.utf8), onPanic: { reason, initExitCode in
    precondition(reason == .initExit && initExitCode == expected,
      "The panic receipt did not retain only the kernel's bounded PID 1 wait status.")
  })
  precondition(receipt == ["kernel-panic"])
}
precondition(guestDeath.consume(Data("GROGU_WORKER_CLOSE:private request\n".utf8)).isEmpty)
precondition(
  guestDeath.consume(
    Data("GROGU_WORKER_CLOSE:boot-read:truncated-frame:refused\nGROGU_FSCK_INODE:88540\nGROGU_FSCK_EXIT:1\n".utf8))
    == ["GROGU_WORKER_CLOSE:boot-read:truncated-frame:refused", "GROGU_FSCK_INODE:88540", "GROGU_FSCK_EXIT:1"])
let relayConsole = GuestDeathConsole()
let closeDiagnostic = "GROGU_WORKER_CLOSE:boot-read:truncated-frame:refused"
let transitConsole = GuestDeathConsole()
let transitDiagnostic =
  "GROGU_SEND_TRANSIT_GUEST:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:20000000"
precondition(transitConsole.consume(Data("\(transitDiagnostic)\n".utf8)) == [transitDiagnostic])
precondition(transitConsole.consume(Data("\(transitDiagnostic):private path\n".utf8)).isEmpty)
let workspaceConsole = GuestDeathConsole()
let workspaceDiagnostic = "GROGU_WORKSPACE_OPEN:fallocate:errno-28:settled"
precondition(workspaceConsole.consume(Data("\(workspaceDiagnostic)\n".utf8)) == [workspaceDiagnostic])
precondition(workspaceConsole.consume(Data("\(workspaceDiagnostic):private path\n".utf8)).isEmpty)
precondition(workspaceConsole.consume(Data("GROGU_WORKSPACE_OPEN:loop:errno-256:unsettled\n".utf8)).isEmpty)
let retirementDiagnostic = "GROGU_WORKSPACE_CLOSE:unmount:errno-5:retained"
precondition(workspaceConsole.consume(Data("\(retirementDiagnostic)\n".utf8)) == [retirementDiagnostic])
precondition(workspaceConsole.consume(Data("\(retirementDiagnostic):private path\n".utf8)).isEmpty)
let jobCleanupDiagnostic = "GROGU_WORKSPACE_CLOSE:job-container:timeout:retained"
precondition(workspaceConsole.consume(Data("\(jobCleanupDiagnostic)\n".utf8)) == [jobCleanupDiagnostic])
precondition(workspaceConsole.consume(Data("GROGU_WORKSPACE_CLOSE:job-private:timeout:retained\n".utf8)).isEmpty)
let storageConsole = GuestDeathConsole()
precondition(storageConsole.consume(Data("""
  GROGU_WORKSPACE_OPEN:image-open:errno-5:settled
  GROGU_WORKSPACE_CLOSE:image-unlink:errno-5:retained
  [   34.1234] I/O error, dev vda, sector 123
  [   34.1235] Buffer I/O error on dev loop12, logical block 456
  [   34.1236] EXT4-fs error (device vda): function:11: inode 555: comm private-name
  [   34.1237] EXT4-fs (vda): mounted filesystem
  [   34.1238] Aborting journal on device vda-8.

  """.utf8)).filter { $0.hasPrefix("GROGU_STORAGE_FAULT:") } == [
    "GROGU_STORAGE_FAULT:image-open-io", "GROGU_STORAGE_FAULT:image-unlink-io",
    "GROGU_STORAGE_FAULT:block-io", "GROGU_STORAGE_FAULT:buffer-io",
    "GROGU_STORAGE_FAULT:ext4-error", "GROGU_STORAGE_FAULT:journal-abort",
  ])
precondition(storageConsole.consume(Data("[   34.1239] I/O error, dev vda, sector 321\n".utf8)).isEmpty)
if CommandLine.arguments.last == "guest-console" {
  let disk = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent(UUID().uuidString)
  let descriptor = open(disk.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  precondition(descriptor >= 0)
  defer { unlink(disk.path) }
  let console = GuestDeathConsole()
  let pipe = Pipe()
  let reader = try GuestConsoleReader(descriptor: pipe.fileHandleForReading.fileDescriptor) { data in
    for report in console.consume(data) where report.hasPrefix(GuestStorageFault.diagnosticPrefix) {
      let fault = GuestStorageFault(rawValue: String(
        report.dropFirst(GuestStorageFault.diagnosticPrefix.count)))!
      try! WorkerDiskBoot.recordStorageFault(
        descriptor, bootId: "667e03de-2f4d-4817-ab64-7c47b8855246", reason: fault,
        unixSeconds: 1_800_000_000)
    }
  }
  try pipe.fileHandleForWriting.write(contentsOf: Data(
    "GROGU_WORKSPACE_CLOSE:image-unlink:errno-5:retained\n".utf8))
  reader.finish()
  close(descriptor)
  let replacement = open(disk.path, O_RDONLY | O_NOFOLLOW)
  precondition(replacement >= 0)
  defer { close(replacement) }
  var receipt = [UInt8](repeating: 0, count: 96)
  let count = fgetxattr(
    replacement, "com.grogu.member-worker.last-storage-image-unlink-io",
    &receipt, receipt.count, 0, 0)
  precondition(count > 0)
  precondition(String(decoding: receipt.prefix(count), as: UTF8.self)
    == "v1:667e03de-2f4d-4817-ab64-7c47b8855246:1800000000:image-unlink-io")
}
let burst = String(repeating: "\(closeDiagnostic)\n", count: 70)
precondition(relayConsole.consume(Data(burst.utf8), uptime: 0).count == 16)
precondition(relayConsole.consume(Data("GROGU_FSCK_EXIT:1\n".utf8), uptime: 1) == ["GROGU_FSCK_EXIT:1"])
precondition(relayConsole.consume(Data("\(closeDiagnostic)\n".utf8), uptime: 59).isEmpty)
precondition(relayConsole.consume(Data("\(closeDiagnostic)\n".utf8), uptime: 60) == [closeDiagnostic])
precondition(
  relayConsole.consume(Data("""
    GROGU_WORKER_SHUTDOWN:maintenance
    GROGU_WORKER_SHUTDOWN:maintenance
    GROGU_WORKER_SHUTDOWN:private detail
    GROGU_WORKER_SHUTDOWN:relay

    """.utf8))
    == ["GROGU_WORKER_SHUTDOWN:maintenance", "GROGU_WORKER_SHUTDOWN:relay"])
do {
  let shutdownConsole = GuestDeathConsole()
  let signalReason = "GROGU_WORKER_SHUTDOWN:reason:signal:SIGTERM"
  let exceptionReason = "GROGU_WORKER_SHUTDOWN:reason:exception:maintenance:RuntimeError"
  precondition(shutdownConsole.consume(Data("""
    GROGU_WORKER_SHUTDOWN:admission
    \(signalReason)
    \(signalReason)
    \(exceptionReason)
    \(exceptionReason):private detail
    GROGU_WORKER_SHUTDOWN:reason:exception:maintenance:PrivateClass

    """.utf8)) == ["GROGU_WORKER_SHUTDOWN:admission", signalReason, exceptionReason])
  precondition(shutdownConsole.shutdownObservation().hasPrefix("cleanup=admission "))
}
let stopConsole = GuestDeathConsole()
_ = stopConsole.consume(Data("GROGU_WORKER_EXIT:exit:1:reply\n".utf8))
stopConsole.beginShutdownObservation()
_ = stopConsole.consume(Data("""
  GROGU_WORKER_SHUTDOWN:engine
  GROGU_WORKER_SHUTDOWN:settled
  GROGU_WORKER_SHUTDOWN:private detail
  GROGU_WORKER_EXIT:clean-exit:0:private detail

  """.utf8))
precondition(stopConsole.shutdownObservation() ==
  "cleanup=settled process-exit=unobserved stop-post=unobserved service-exit=unobserved unmount=unobserved")
precondition(stopConsole.consume(Data("GROGU_WORKER_STOP:post-start-with-exit\r\n".utf8)) ==
  ["GROGU_WORKER_STOP:post-start-with-exit"])
precondition(stopConsole.shutdownObservation() ==
  "cleanup=settled process-exit=observed stop-post=started service-exit=unobserved unmount=unobserved")
precondition(stopConsole.consume(Data("""
  [   18.301] systemd[1]: another.service: State 'stop-post' timed out. Terminating.
  [   18.304] systemd[1]: grogu-member-runtime-v2.service: State 'stop-post' timed out. Terminating.
  [   18.310] systemd-shutdown[1]: Unmounting file systems.
  [   18.311] systemd-shutdown[1]: Unmounting '/private/member/data'.
  [   18.312] systemd-shutdown[1]: Unmounting file systems.

  """.utf8)) == ["GROGU_WORKER_STOP:post-deadline", "GROGU_WORKER_STOP:unmount-start"])
precondition(stopConsole.shutdownObservation() ==
  "cleanup=settled process-exit=observed stop-post=deadline service-exit=unobserved unmount=started")
precondition(stopConsole.consume(Data("""
  [   18.400] systemd-shutdown[1]: All filesystems unmounted.

  """.utf8)) == ["GROGU_WORKER_STOP:unmount-settled"])
precondition(stopConsole.shutdownObservation() ==
  "cleanup=settled process-exit=observed stop-post=deadline service-exit=unobserved unmount=settled")
stopConsole.beginShutdownObservation()
precondition(stopConsole.consume(Data("GROGU_WORKER_STOP:post-start\n".utf8)) ==
  ["GROGU_WORKER_STOP:post-start"])
_ = stopConsole.consume(Data("GROGU_WORKER_EXIT:unclean:0:boot\n".utf8))
precondition(stopConsole.shutdownObservation() ==
  "cleanup=unobserved process-exit=unobserved stop-post=started service-exit=observed unmount=unobserved")
for reason in ["engine-daemon-exited", "engine-browser-task-budget", "engine-job-cleanup",
               "engine-workspace-open", "engine-workspace-cleanup", "engine-workspace-io"] {
  let reasonConsole = GuestDeathConsole()
  let failureDiagnostic = "ready:\(reason):refused"
  let privateDiagnostic = "ready:private-detail:refused"
  precondition(
    reasonConsole.consume(Data("""
    GROGU_WORKER_CLOSE:\(privateDiagnostic)
    GROGU_WORKER_EXIT:signal:9:reply:\(privateDiagnostic)
    GROGU_WORKER_DEATH:unclean:0:reply:-:\(privateDiagnostic)
    GROGU_WORKER_CLOSE:value-error
    GROGU_WORKER_CLOSE:\(failureDiagnostic)
    GROGU_WORKER_EXIT:signal:9:reply:\(failureDiagnostic)
    GROGU_WORKER_DEATH:unclean:0:reply:-:\(failureDiagnostic)

    """.utf8))
      == ["GROGU_WORKER_CLOSE:\(failureDiagnostic)", "GROGU_WORKER_EXIT:signal:9:reply:\(failureDiagnostic)",
          "unclean:0:reply:-:\(failureDiagnostic)"])
  var unrecoverable: [String] = []
  let fenceConsole = GuestDeathConsole()
  _ = fenceConsole.consume(Data(
    "GROGU_WORKER_CLOSE:member-dispatch:\(reason):refused\nGROGU_WORKER_CLOSE:ready:\(reason):timeout\n".utf8),
    onUnrecoverableGuest: { unrecoverable.append($0) })
  precondition(unrecoverable.isEmpty, "Request refusals and transport errors must not recycle the guest.")
  _ = fenceConsole.consume(Data(String(repeating: "GROGU_WORKER_CLOSE:\(failureDiagnostic)\n", count: 20).utf8),
    onUnrecoverableGuest: { unrecoverable.append($0) })
  precondition(unrecoverable == [reason], "A fenced ready guest must recycle exactly once.")
}
do {
  let console = GuestDeathConsole()
  _ = console.consume(Data("GROGU_WORKSPACE_OPEN:image-open:errno-28:unsettled\n".utf8))
  precondition(!console.sawWorkspaceIOFailure())
  _ = console.consume(Data("GROGU_WORKER_CLOSE:member-write:engine-workspace-io:refused\n".utf8),
    onUnrecoverableGuest: { _ in preconditionFailure("Only readiness requests engine recovery.") })
  precondition(console.sawWorkspaceIOFailure(), "An independently stopped VM must still charge its retry.")
}
for attempts: [(seconds: Int64, fenced: Bool)] in [
  [(0, false), (3_599, true)],
  [(0, false), (3_600, false), (3_601, true)],
  [(0, false), (-60, false), (-59, true)],
] {
  let temporary = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  let disk = open(temporary.path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  precondition(disk >= 0)
  defer { close(disk); unlink(temporary.path) }
  for (seconds, fenced) in attempts {
    try WorkerDiskBoot.recordWorkspaceIOFailure(disk, unixSeconds: 1_800_000_000 + seconds)
    let blocked = try WorkerDiskBoot.filesystemBlocked(disk)
    precondition(blocked == fenced, "Unexpected workspace I/O fence at offset \(seconds).")
  }
}
precondition(
  relayConsole.consume(Data("GROGU_WORKER_EXIT:clean-exit:0:ready\nGROGU_WORKER_EXIT:signal:9:reply\nGROGU_WORKER_EXIT:exit:1:private\n".utf8))
    == ["GROGU_WORKER_EXIT:clean-exit:0:ready", "GROGU_WORKER_EXIT:signal:9:reply"])
do {
  let serviceConsole = GuestDeathConsole()
  var recoveries: [String] = []
  let recover: (String) -> Void = { recoveries.append($0) }
  _ = serviceConsole.consume(Data("GROGU_WORKER_EXIT:exit:1:reply\n".utf8),
    onUnrecoverableGuest: recover)
  precondition(recoveries == ["service-exit"], "The service exit must not wait for a readiness refusal.")
  _ = serviceConsole.consume(Data("""
    GROGU_WORKER_EXIT:exit:1:reply
    GROGU_WORKER_CLOSE:ready:generation-mismatch:refused
    GROGU_WORKER_CLOSE:ready:cold-start-deadline:refused

    """.utf8), onUnrecoverableGuest: recover)
  precondition(recoveries == ["service-exit"], "A boot must request recovery only once.")
}
if CommandLine.arguments.last == "guest-console" { exit(0) }

do {
  var sockets: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
  defer {
    close(sockets[0])
    close(sockets[1])
  }
  var refusals: [GuestHandshakeRefusal] = []
  let frame = prepareGuestDispatch({ stage, _ in
    let socket = try FramedSocket(sockets[0], seconds: 1)
    precondition(shutdown(sockets[1], SHUT_WR) == 0)
    stage = .read
    return try socket.readFrame()
  }, reconnect: { refusals.append($0) })
  precondition(frame == nil && refusals.map(\.stage) == ["handshake-eof"],
               "Pre-dispatch EOF must refuse the request for reconnect.")

  let hostBoot = "11111111-1111-4111-8111-111111111111"
  let guestBoot = "22222222-2222-4222-8222-222222222222"
  let sample = HostClockSample(unixNs: 1_000_000_000, monotonicNs: 100)
  let sent = HostClockSample(unixNs: 1_000_000_100, monotonicNs: 200)
  let received = HostClockSample(unixNs: 1_000_000_110, monotonicNs: 210)
  let exchange = BootExchange(op: "ready", bootId: hostBoot, guestBootId: guestBoot,
    clock: BootClock(sample: sample, acknowledgedAt: 105, wallRoundTrip: 10), control: true)
  let valid: [String: Any] = [
    "version": bootVersion, "op": "ready", "bootId": hostBoot, "guestBootId": guestBoot,
    "sampledUnixTimeNs": sample.unixNs, "readbackUnixTimeNs": sent.unixNs, "control": true,
    "ready": true,
  ]
  _ = try exchange.validate(JSONSerialization.data(withJSONObject: valid), sent: sent, received: received)
  let memoryExchange = BootExchange(op: "ready", bootId: hostBoot, guestBootId: guestBoot,
    clock: exchange.clock, control: false, sampleMemoryTelemetry: true)
  let telemetry = ["anonymousBytes": 64, "kernelBytes": 32, "pressureSomeBasisPoints": 0,
                   "pressureFullBasisPoints": 0, "oomKills": 0, "openWorkspaces": 1,
                   "idleWorkspaces": 1]
  var telemetryReady = valid
  telemetryReady["control"] = false
  telemetryReady["sampleMemoryTelemetry"] = true
  for ready in [false, true] {
    telemetryReady["ready"] = ready
    telemetryReady["memoryTelemetry"] = ready ? telemetry : nil
    let result = try memoryExchange.validate(
      JSONSerialization.data(withJSONObject: telemetryReady), sent: sent, received: received)
    precondition(result.memoryTelemetry == (ready ? telemetry : nil))
  }
  for (field, badValue, receiptWall, reason) in [
    ("bootId", "not a boot ID, private synthetic detail", received.unixNs, "mismatched"),
    ("readbackUnixTimeNs", received.unixNs + 1, received.unixNs, "ahead-of-sampled-interval"),
    ("readbackUnixTimeNs", sent.unixNs - 8, received.unixNs, "behind-sampled-interval"),
    ("readbackUnixTimeNs", sent.unixNs + 5, sent.unixNs + 2, "ahead-of-host-clock"),
    ("readbackUnixTimeNs", sample.unixNs, received.unixNs, "behind-host-clock"),
  ] as [(String, Any, Int, String)] {
    let badFrame = try JSONSerialization.data(withJSONObject: valid.merging([field: badValue]) { _, new in new })
    refusals.removeAll()
    let proof = prepareGuestDispatch({ stage, failure in
      stage = .validate
      let receipt = HostClockSample(unixNs: receiptWall, monotonicNs: received.monotonicNs)
      return try exchange.validate(badFrame, sent: sent, received: receipt) { failure = $0 }
    }, reconnect: { refusals.append($0) })
    precondition(proof == nil && refusals.count == 1)
    let message = refusals[0].logMessage(boot: hostBoot, generation: 7)
    try require(message.hasPrefix(
      "Guest transport unavailable before member dispatch: stage=handshake-validate field=\(field) reason=\(reason) boot=\(hostBoot) generation=7"),
      "Expected \(reason), got \(message)")
    try require(message.contains("clockErrorNs=") == (field == "readbackUnixTimeNs"),
                "Only clock interval refusals must log the signed error.")
  }
  // After a cold boot, timed slews the host wall clock about 700 ppm while the guest follows
  // host monotonic time. That slew is admitted; a lag beyond it still refuses.
  let slewSample = HostClockSample(unixNs: 1_800_000_000_000_000_000, monotonicNs: 1_000_000_000)
  let slewExchange = BootExchange(op: "ready", bootId: hostBoot, guestBootId: guestBoot,
    clock: BootClock(sample: slewSample, acknowledgedAt: 1_001_000_000, wallRoundTrip: 1_000_000),
    control: true)
  let slewReadback = slewSample.unixNs + 10_000_000_000
  let slewFrame = try JSONSerialization.data(withJSONObject: valid.merging([
    "sampledUnixTimeNs": slewSample.unixNs, "readbackUnixTimeNs": slewReadback,
  ]) { _, new in new })
  for (ppm, admitted) in [(700, true), (2_000, false)] {
    let slewSent = HostClockSample(unixNs: slewReadback + ppm * 10_000,
                                   monotonicNs: slewSample.monotonicNs + 10_000_000_000)
    let slewReceived = HostClockSample(unixNs: slewSent.unixNs + 10_000,
                                       monotonicNs: slewSent.monotonicNs + 10_000)
    var slewRefusals: [GuestHandshakeRefusal] = []
    let proof = prepareGuestDispatch({ stage, failure in
      stage = .validate
      return try slewExchange.validate(slewFrame, sent: slewSent, received: slewReceived) { failure = $0 }
    }, reconnect: { slewRefusals.append($0) })
    try require((proof != nil) == admitted && slewRefusals.map(\.reason) == (admitted ? [] : ["behind-host-clock"]),
                "A \(ppm) ppm host wall slew was \(proof == nil ? "refused" : "admitted").")
  }
  var admitted = WorkerStartup(now: 0)
  let bootClock = BootClock(sample: sample, acknowledgedAt: 105, wallRoundTrip: 10)
  let startupResults: [BootResult] = [.hello(guestBoot), .clock(bootClock), .ready(true)]
  for result in startupResults {
    let token = try admitted.begin(now: 110)
    try require(try admitted.accept(BootProof(result: result, observedAt: 110, expiresAt: 120),
                                    token: token, now: 110), "The control fixture was not admitted.")
  }
  let control = try admitted.exchange(control: true)
  func liveProof(
    _ changes: [String: Any], exchange: BootExchange,
    sent: HostClockSample = sent, received: HostClockSample = received
  ) throws -> BootProof? {
    let frame = try JSONSerialization.data(withJSONObject: valid.merging(
      ["bootId": admitted.bootId]) { _, new in new }.merging(changes) { _, new in new })
    return prepareGuestDispatch({ stage, failure in
      stage = .validate
      return try exchange.validate(frame, sent: sent, received: received) { failure = $0 }
    }, reconnect: { _ in })
  }
  for (time, error) in [(received.unixNs + 1, 1), (sent.unixNs - 8, -3)] {
    let proof = try liveProof(["readbackUnixTimeNs": time], exchange: control)
    guard let proof, case .ready(true) = proof.result else {
      preconditionFailure("Clock drift refused an admitted member dispatch.")
    }
    precondition(proof.clockDrift?.clockErrorNs == error)
  }
  let correction = try admitted.clockCorrection()
  let generation = admitted.generation
  let concurrent = try admitted.exchange(control: true)
  let clockReply = try JSONSerialization.data(withJSONObject: [
    "version": bootVersion, "op": "clock", "bootId": admitted.bootId, "guestBootId": guestBoot,
    "sampledUnixTimeNs": sent.unixNs, "readbackUnixTimeNs": sent.unixNs, "idleOnly": true,
  ])
  let correctionProof = try correction.validate(clockReply, sent: sent, received: received)
  let deferredReply = try JSONSerialization.data(withJSONObject: [
    "version": bootVersion, "op": "clock", "bootId": admitted.bootId, "guestBootId": guestBoot,
    "sampledUnixTimeNs": sent.unixNs, "idleOnly": true, "deferred": true,
  ])
  let deferred = try correction.validate(deferredReply, sent: sent, received: received)
  guard case .clockDeferred = deferred.result else {
    preconditionFailure("Busy guest did not return a clock deferral.")
  }
  var schedule = GuestClockCorrectionSchedule()
  precondition(schedule.begin(now: 100) == true && schedule.record(.busy))
  precondition(schedule.begin(now: 60_000_000_099) == nil)
  precondition(schedule.begin(now: 60_000_000_100) == false && !schedule.record(.busy))
  precondition(schedule.record(.failed))
  precondition(!schedule.record(.busy))
  precondition(schedule.begin(now: 120_000_000_099) == nil)
  let concurrentProof = try liveProof(["sampledUnixTimeNs": sent.unixNs], exchange: concurrent)
  guard let concurrentProof, case .ready(true) = concurrentProof.result else {
    preconditionFailure("A Send racing the clock acknowledgement lost admission.")
  }
  try admitted.acceptClockCorrection(correctionProof, now: received.monotonicNs)
  precondition(admitted.admitted && admitted.generation == generation)
  let updated = try admitted.exchange(control: true)
  let updatedProof = try liveProof(
    ["sampledUnixTimeNs": sent.unixNs, "readbackUnixTimeNs": received.unixNs],
    exchange: updated, sent: received, received: received)
  precondition(updatedProof != nil && updatedProof?.clockDrift == nil)
  let stale = try liveProof([:], exchange: updated, sent: received, received: received)
  let wrongBoot = try liveProof(["guestBootId": hostBoot, "readbackUnixTimeNs": 1], exchange: control)
  precondition(stale == nil && wrongBoot == nil)
}
if ["member-handshake", "member-clock-handshake"].contains(CommandLine.arguments.last) { exit(0) }

do {
  let identity = "11111111-1111-4111-8111-111111111111"
  for op in ["readiness", "workspace.open", "workspace.close", "readiness.native"] {
    var object = ["version": workerVersion, "requestId": identity, "op": op]
    if op == "workspace.open" {
      object["workspaceId"] = identity
      object["memberKey"] = identity
    }
    if op == "workspace.close" {
      object["workspaceId"] = identity
    }
    let request = try ControlRequest(JSONSerialization.data(withJSONObject: object))
    let replies: [Data?] = ["workspace.open", "workspace.close"].contains(op)
      ? [nil, Data(), Data("{}".utf8)] : [nil, Data("{}".utf8)]
    for reply in replies {
      var sockets: [Int32] = [0, 0]
      precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
      defer {
        close(sockets[0])
        close(sockets[1])
      }
      let guest = try FramedSocket(sockets[0], seconds: 1)
      let peer = try FramedSocket(sockets[1], seconds: 1)
      let outcome = request.exchangeWithGuest(
        write: guest.writeFrame,
        read: {
          let sent = try peer.readFrame()
          precondition(sent == request.bytes)
          if let reply {
            if reply.isEmpty {
              precondition(shutdown(sockets[1], SHUT_WR) == 0)
            } else {
              try peer.writeFrame(reply)
            }
            return try request.readGuestReply(from: guest)
          }
          return try FramedSocket(sockets[0], seconds: 0).readFrame()
        },
        toClient: -1, bootGeneration: identity
      ) { _ in
        fatalError("An invalid or missing reply reached admission.")
      }
      switch outcome {
      case .refuseClient:
        precondition(op == "readiness", "Work or admission lost its VM teardown.")
      case .closeUnconfirmed(let reason, _):
        precondition(op == "workspace.close" && (reply == nil || reply?.isEmpty == true))
        precondition(reason == (reply == nil ? "deadline" : "peer-closed"))
        let refusal = try privateJSONObject(request.closeUnconfirmed())
        precondition(refusal["workspaceId"] as? String == identity)
        precondition(refusal["requestId"] as? String == identity)
        precondition(refusal["error"] as? String == "workspace-close-unconfirmed")
        precondition(refusal["settled"] == nil)
      case .finishVM(let error):
        precondition(op != "readiness", "Plain readiness tried to stop the VM.")
        precondition(op != "workspace.close" || reply?.isEmpty == false)
        if reply?.isEmpty == true {
          precondition(error is FramedSocket.EndOfStream)
        } else {
          let expected = reply == nil
            ? "Private control deadline expired." : "Guest response binding differs."
          precondition(error.localizedDescription == expected)
        }
      case .settled:
        fatalError("An invalid or missing reply did not trigger a failure.")
      }
    }
  }
}

do {
  let identity = "11111111-1111-4111-8111-111111111111"
  let binding = [
    "version": workerVersion, "requestId": identity, "op": "workspace.open",
    "workspaceId": identity,
  ]
  let request = try ControlRequest(JSONSerialization.data(
    withJSONObject: binding.merging(["memberKey": identity]) { _, new in new }))
  let reply = try JSONSerialization.data(
    withJSONObject: binding.mapValues { $0 as Any }.merging(["opened": true]) { _, new in new })
  for disconnectClient in [false, true] {
    var guestPair: [Int32] = [0, 0]
    var clientPair: [Int32] = [0, 0]
    precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &guestPair) == 0)
    precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &clientPair) == 0)
    defer { close(guestPair[0]); close(clientPair[0]) }
    defer { if !disconnectClient { close(clientPair[1]) } }
    let guest = try FramedSocket(guestPair[0], seconds: 1)
    let guestPeer = try FramedSocket(guestPair[1], seconds: 1)
    if disconnectClient { precondition(close(clientPair[1]) == 0) }
    var validated = false
    let outcome = request.exchangeWithGuest(
      write: guest.writeFrame,
      read: {
        let sent = try guestPeer.readFrame()
        precondition(sent == request.bytes)
        try guestPeer.writeFrame(reply)
        precondition(close(guestPair[1]) == 0)
        return try request.readGuestReply(from: guest)
      },
      toClient: clientPair[0], bootGeneration: identity
    ) { validated = $0 }
    switch outcome {
    case .settled(let delivered):
      precondition(validated && delivered == !disconnectClient)
    case .finishVM(let error):
      preconditionFailure("Guest had already replied: \(error.localizedDescription)")
    default:
      preconditionFailure("A complete workspace reply did not settle the guest exchange.")
    }
    if !disconnectClient {
      let delivered = try FramedSocket(clientPair[1], seconds: 1).readFrame()
      precondition(delivered == reply)
    }
  }
}

if CommandLine.arguments.last == "guest-exchange-policy" {
  print("Buffered workspace replies settled; missing and invalid replies kept their custody policy.")
  exit(0)
}

do {
  var sockets: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
  defer { for fd in sockets { close(fd) } }
  let sender = try FramedSocket(sockets[0], seconds: 1)
  let receiver = try FramedSocket(sockets[1], seconds: 1)
  let payload = Data("member-frame".utf8)
  let prefix = try sender.startFrame(byteCount: payload.count)
  try sender.finishFrame(payload, prefixWritten: prefix)
  try require(try receiver.readFrame() == payload, "The admitted frame was not sent exactly once.")
}

var diskWarnings = GuestDiskWarnings()
let mib = 1024 * 1024
precondition(diskWarnings.sample(freeBytes: 768 * mib).due == nil)
precondition(diskWarnings.pressure == nil)
precondition(diskWarnings.sample(freeBytes: 768 * mib).due == .warning)
precondition(diskWarnings.sample(freeBytes: 1500 * mib, spaceBlocked: true).due == nil)
precondition(diskWarnings.pressure == .critical)
let recoveryStart = DispatchTime.now()
precondition(!diskWarnings.sample(freeBytes: 1280 * mib, now: recoveryStart).recovered)
precondition(!diskWarnings.sample(freeBytes: 1100 * mib, now: recoveryStart + .seconds(599)).recovered)
let recoveryRestart = recoveryStart + .seconds(600)
precondition(!diskWarnings.sample(freeBytes: 1280 * mib, now: recoveryRestart).recovered)
precondition(!diskWarnings.sample(freeBytes: 1280 * mib, now: recoveryRestart + .seconds(599)).recovered)
precondition(diskWarnings.sample(freeBytes: 1280 * mib, now: recoveryRestart + .seconds(600)).recovered)
precondition(diskWarnings.sample(freeBytes: 1500 * mib, spaceBlocked: true).due == .critical)
precondition(GuestDiskWarnings.Pressure(freeBytes: 1024 * mib) == .normal)
precondition(GuestDiskWarnings.Pressure(freeBytes: 768 * mib) == .warning)
precondition(GuestDiskWarnings.Pressure(freeBytes: 768 * mib - 1) == .critical)

func expectRefusal(_ action: () throws -> Void) {
  do {
    try action()
    fatalError("An invalid configuration was accepted.")
  } catch {}
}

func nestedControlJSON(arrays: Int) -> Data {
  Data("""
  {"sibling":0,"private-key":[0,\(String(repeating: "[", count: arrays))null\(String(repeating: "]", count: arrays))]}
  """.utf8)
}
_ = try privateJSONObject(nestedControlJSON(arrays: 14))
let nonUTF8Control = Data(#"{"fixture":[0,1]}"#.utf16.flatMap {
  [UInt8(truncatingIfNeeded: $0), UInt8($0 >> 8)]
})
expectRefusal { _ = try privateJSONObject(nonUTF8Control) }
do {
  _ = try ControlRequest(nestedControlJSON(arrays: 15))
  fatalError("An over-depth worker request was admitted.")
} catch let error as PrivateJSONDepthError {
  let location = "$.field[1][1]" + String(repeating: "[0]", count: 14)
  precondition(error.path == location)
  precondition(error.localizedDescription == "Request too deeply nested at \(location).")
}

let stage = URL(fileURLWithPath: CommandLine.arguments[1])

if CommandLine.arguments.last == "disk-growth" {
  let gib: Int64 = 1024 * 1024 * 1024
  try admitDiskReservation(size: diskBytes, available: 45 * gib)
  try admitDiskReservation(size: legacyDiskBytes, available: gib)
  expectRefusal { try admitDiskReservation(size: diskBytes, available: gib - 1) }
  expectRefusal { try admitDiskReservation(size: diskBytes - 1, available: 100 * gib) }
  let url = stage.appendingPathComponent(UUID().uuidString)
  let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL, 0o600)
  precondition(fd >= 0)
  try {
    defer { close(fd); unlink(url.path) }
    precondition(flock(fd, LOCK_EX | LOCK_NB) == 0)
    precondition(ftruncate(fd, legacyDiskBytes) == 0)
    var before = stat()
    precondition(fstat(fd, &before) == 0)
    var sentinel: UInt8 = 0x5a
    let offset = legacyDiskBytes - 1
    precondition(pwrite(fd, &sentinel, 1, offset) == 1)
    for _ in 0..<2 {
      try prepareDiskForBoot(fd)
      var after = stat()
      precondition(fstat(fd, &after) == 0)
      precondition(after.st_ino == before.st_ino && after.st_size == diskBytes)
      precondition(after.st_blocks * 512 < diskBytes)
      sentinel = 0
      precondition(pread(fd, &sentinel, 1, offset) == 1 && sentinel == 0x5a)
    }
    precondition(ftruncate(fd, legacyDiskBytes - 1) == 0)
    expectRefusal { try prepareDiskForBoot(fd) }
  }()
  print("The locked legacy disk grew in place and retained its last byte.")
  exit(0)
}
let console = Pipe()
if CommandLine.arguments.last == "release-stop" {
  let configuration = try makeConfiguration(
    stage: stage, disk: stage.appendingPathComponent("root.img"), console: console)
  let worker = WorkerService(
    configuration: configuration, listener: -1, disk: -1,
    peer: PeerIdentity(uid: getuid(), gid: getgid()), console: console)
  var state = VZVirtualMachine.State.running
  var requests = 0
  var forced: ((Error?) -> Void)?
  var deadlines: [() -> Void] = []
  worker.vmStartPending = false
  worker.proofVMStop = (
    state: { state },
    request: { requests += 1 },
    force: { forced = $0 },
    schedule: { deadlines.append($0) }
  )
  worker.proofStopped = { clean in
    precondition(state == .stopped && !clean, "A forced release stop must not earn a clean receipt.")
  }
  worker.stopForRelease()
  precondition(requests == 1 && deadlines.count == 1 && forced == nil)
  deadlines.removeFirst()()
  guard let forced else { fatalError("An expired release stop did not request forced shutdown.") }
  state = .stopped
  forced(nil)
  fatalError("A terminal forced stop did not release the worker.")
}
if CommandLine.arguments.last == "workspace-open-eof" {
  let identity = "11111111-1111-4111-8111-111111111111"
  let request = try ControlRequest(JSONSerialization.data(withJSONObject: [
    "version": workerVersion, "requestId": identity, "op": "workspace.open",
    "workspaceId": identity, "memberKey": identity,
  ]))
  var sockets: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
  let guest = try FramedSocket(sockets[0], seconds: 1)
  let peer = try FramedSocket(sockets[1], seconds: 1)
  let outcome = request.exchangeWithGuest(
    write: guest.writeFrame,
    read: {
      let sent = try peer.readFrame()
      precondition(sent == request.bytes)
      precondition(shutdown(sockets[1], SHUT_WR) == 0)
      return try guest.readFrame()
    },
    toClient: -1, bootGeneration: identity
  ) { _ in
    fatalError("A lost guest reply reached admission.")
  }
  guard case .finishVM(let error) = outcome, error is FramedSocket.EndOfStream else {
    fatalError("A post-dispatch EOF did not require settlement.")
  }
  let configuration = try makeConfiguration(
    stage: stage, disk: stage.appendingPathComponent("root.img"), console: console)
  let worker = WorkerService(
    configuration: configuration, listener: -1, disk: -1,
    peer: PeerIdentity(uid: getuid(), gid: getgid()), console: console)
  var state = VZVirtualMachine.State.running
  var guestStopRequests = 0
  var finishForcedStop: ((Error?) -> Void)?
  var deadlines: [() -> Void] = []
  worker.vmStartPending = false
  worker.proofVMStop = (
    state: { state },
    request: { guestStopRequests += 1 },
    force: { finishForcedStop = $0 },
    schedule: { deadlines.append($0) }
  )
  worker.proofStopped = { clean in
    precondition(state == .stopped && !clean, "Only a terminal stop can release custody, without a clean receipt.")
  }
  worker.finishUnsettledExchange(request, client: -1, error: error)
  precondition(guestStopRequests == 1 && deadlines.count == 1 && finishForcedStop == nil)
  worker.finish(code: 69, message: "Guest kernel panic.")
  deadlines.removeFirst()()
  precondition(deadlines.count == 1 && finishForcedStop != nil, "A stalled graceful stop must escalate once.")
  deadlines.removeFirst()()
  state = .stopped
  finishForcedStop?(nil)
  fatalError("A terminal forced stop did not finish uncertain exchange recovery.")
}
let configuration = try makeConfiguration(
  stage: stage, disk: stage.appendingPathComponent("root.img"), console: console)
try validateIsolation(configuration)
let cachedRoot = configuration.storageDevices[0]
configuration.storageDevices[0] = VZVirtioBlockDeviceConfiguration(
  attachment: try VZDiskImageStorageDeviceAttachment(
    url: stage.appendingPathComponent("root.img"), readOnly: false,
    cachingMode: .uncached, synchronizationMode: .full))
expectRefusal { try validateIsolation(configuration) }
configuration.storageDevices[0] = cachedRoot
configuration.storageDevices.append(
  VZVirtioBlockDeviceConfiguration(
    attachment: try VZDiskImageStorageDeviceAttachment(
      url: stage.appendingPathComponent("seed.iso"), readOnly: true)))
expectRefusal { try validateIsolation(configuration) }
try validateIsolation(configuration, control: true)
configuration.storageDevices.removeLast()
configuration.networkDevices = [VZVirtioNetworkDeviceConfiguration()]
expectRefusal { try validateIsolation(configuration) }
configuration.networkDevices = []
configuration.directorySharingDevices = [VZVirtioFileSystemDeviceConfiguration(tag: "test")]
expectRefusal { try validateIsolation(configuration) }
configuration.directorySharingDevices = []
configuration.cpuCount = 3
expectRefusal { try validateIsolation(configuration) }
configuration.cpuCount = 2
configuration.memorySize += 1
expectRefusal { try validateIsolation(configuration) }
configuration.memorySize -= 1
configuration.socketDevices.append(VZVirtioSocketDeviceConfiguration())
expectRefusal { try validateIsolation(configuration) }
configuration.socketDevices.removeLast()
let originalSeed = configuration.storageDevices.removeLast()
configuration.storageDevices.append(
  VZVirtioBlockDeviceConfiguration(
    attachment: try VZDiskImageStorageDeviceAttachment(
      url: stage.appendingPathComponent("seed.iso"), readOnly: false)))
expectRefusal { try validateIsolation(configuration) }
configuration.storageDevices.removeLast()
configuration.storageDevices.append(originalSeed)
try validateIsolation(configuration)

func socketCase(_ incoming: [UInt8], expected: Bool) {
  var pair: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
  let host = pair[0]
  let guest = pair[1]
  let completed = DispatchSemaphore(value: 0)
  DispatchQueue.global().async {
    var buffer = [UInt8](repeating: 0, count: 4 + request.count)
    var offset = 0
    while offset < buffer.count {
      let size = buffer.count - offset
      let count = buffer.withUnsafeMutableBytes {
        read(guest, $0.baseAddress!.advanced(by: offset), size)
      }
      precondition(count > 0)
      offset += count
    }
    precondition(Data(buffer.suffix(request.count)) == request)
    for byte in incoming {
      var byte = byte
      precondition(write(guest, &byte, 1) == 1)
    }
    shutdown(guest, SHUT_RDWR)
    close(guest)
    completed.signal()
  }
  precondition(exchangeHealth(fd: host) == expected)
  close(host)
  completed.wait()
}

let frame = [UInt8](withUnsafeBytes(of: UInt32(response.count).bigEndian) { Data($0) } + response)
socketCase(frame, expected: true)
socketCase([0, 0, 1, 1], expected: false)
socketCase(
  [0, 0, 0, UInt8(response.count)] + [UInt8](repeating: 65, count: response.count), expected: false)
socketCase([0, 0], expected: false)

func controlCase(_ incoming: Data, expected: Bool, copilotProof: Bool = false) throws {
  let directory = stage.appendingPathComponent("control-frame-test")
  try FileManager.default.createDirectory(
    at: directory.appendingPathComponent("run"), withIntermediateDirectories: true)
  defer {
    for name in ["control-report.json", "runtime.oci.tar"] {
      let file = directory.appendingPathComponent("run/\(name)")
      if FileManager.default.fileExists(atPath: file.path) {
        try! FileManager.default.removeItem(at: file)
      }
    }
    try! FileManager.default.removeItem(at: directory.appendingPathComponent("run"))
    try! FileManager.default.removeItem(at: directory)
  }
  var pair: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
  let completed = DispatchSemaphore(value: 0)
  let host = pair[0]
  let guest = pair[1]
  let operation = copilotProof ? "relay-proof" : "bootstrap"
  let mode = copilotProof ? "\(operation):copilot-control" : operation
  DispatchQueue.global().async {
    var header = [UInt8](repeating: 0, count: 4)
    precondition(read(guest, &header, 4) == 4)
    let count = header.reduce(0) { ($0 << 8) | Int($1) }
    var body = [UInt8](repeating: 0, count: count)
    precondition(read(guest, &body, count) == count)
    precondition(String(bytes: body, encoding: .utf8) == "grogu-trusted-build-v1:\(mode)\n")
    incoming.withUnsafeBytes { bytes in
      precondition(write(guest, bytes.baseAddress, bytes.count) == bytes.count)
    }
    shutdown(guest, SHUT_RDWR)
    close(guest)
    completed.signal()
  }
  precondition(
    exchangeControl(
      fd: host, stage: directory, operation: operation, seconds: 5, copilotProof: copilotProof
    ) == expected)
  precondition(
    FileManager.default.fileExists(
      atPath: directory.appendingPathComponent("run/control-report.json").path) == expected)
  close(host)
  completed.wait()
}
func controlFrame(_ text: String) -> Data {
  let body = Data(text.utf8)
  return withUnsafeBytes(of: UInt32(body.count).bigEndian) { Data($0) } + body + Data([0, 0, 0, 0])
}
try controlCase(
  controlFrame("{\"ok\":true,\"operation\":\"bootstrap\",\"evidence\":{}}"), expected: true)
try controlCase(
  controlFrame("{\"ok\":1,\"operation\":\"bootstrap\",\"evidence\":{}}"), expected: false)
try controlCase(
  controlFrame("{\"ok\":true,\"operation\":\"proof\",\"evidence\":{}}"), expected: false)
try controlCase(Data([0, 1, 0, 1]), expected: false)
try controlCase(
  Data(controlFrame("{\"ok\":true,\"operation\":\"bootstrap\",\"evidence\":{}}").dropLast(4)),
  expected: false)
try controlCase(
  controlFrame("{\"ok\":true,\"operation\":\"relay-proof\",\"evidence\":{\"relay\":{\"completed\":true}}}"),
  expected: false, copilotProof: true)
print("Native device refusal and fragmented/invalid/truncated frame tests passed.")

let production = try makeConfiguration(
  stage: stage, disk: stage.appendingPathComponent("root.img"), console: console, control: true,
  production: true)
guard let productionBoot = production.bootLoader as? VZLinuxBootLoader,
  let prototypeBoot = configuration.bootLoader as? VZLinuxBootLoader
else { fatalError("Linux boot loader is absent.") }
let productionMasks = [
  "systemd.mask=dpkg-db-backup.service", "systemd.mask=dpkg-db-backup.timer",
  "systemd.mask=apt-daily.timer", "systemd.mask=apt-daily-upgrade.timer",
  "systemd.mask=apt-daily.service", "systemd.mask=apt-daily-upgrade.service",
  "systemd.mask=unattended-upgrades.service",
  "systemd.mask=grogu-member-worker.service",
  "systemd.mask=grogu-member-runtime.service",
]
let productionArguments = productionBoot.commandLine.split(separator: " ").map(String.init)
precondition(productionMasks.allSatisfy { productionArguments.contains($0) })
precondition(productionMasks.allSatisfy { !prototypeBoot.commandLine.contains($0) })
let operatorConfiguration = try makeConfiguration(
  stage: stage, disk: stage.appendingPathComponent("root.img"), console: console, control: true)
guard let operatorBoot = operatorConfiguration.bootLoader as? VZLinuxBootLoader else {
  fatalError("Operator boot loader is absent.")
}
precondition(operatorBoot.commandLine == prototypeBoot.commandLine)
if CommandLine.arguments.last == "production-masks" { exit(0) }
let nativeProduction = try makeConfiguration(
  stage: stage, disk: stage.appendingPathComponent("root.img"), console: console, control: true,
  production: true, nativeNetwork: true)
try validateIsolation(nativeProduction, control: true, nativeNetwork: true)
expectRefusal { try validateIsolation(nativeProduction, control: true) }
expectRefusal { try validateIsolation(nativeProduction, control: true, nativeNetwork: true, memory: .elastic) }
if WorkerMemoryEnvelope.capacity(physicalMemory: ProcessInfo.processInfo.physicalMemory) > 0 {
  let elastic = try makeConfiguration(
    stage: stage, disk: stage.appendingPathComponent("root.img"), console: console, control: true,
    production: true, nativeNetwork: true, memory: .elastic)
  precondition(elastic.memorySize == WorkerMemoryEnvelope.capacity(
    physicalMemory: ProcessInfo.processInfo.physicalMemory))
  expectRefusal { try validateIsolation(elastic, control: true, nativeNetwork: true) }
  let balloon = elastic.memoryBalloonDevices[0]
  elastic.memoryBalloonDevices = [balloon, VZVirtioTraditionalMemoryBalloonDeviceConfiguration()]
  expectRefusal { try validateIsolation(elastic, control: true, nativeNetwork: true, memory: .elastic) }
}
do {
  let gib: UInt64 = 1024 * 1024 * 1024
  precondition(WorkerMemoryEnvelope.capacity(physicalMemory: 7 * gib) == 0)
  precondition(WorkerMemoryEnvelope.capacity(physicalMemory: 12 * gib) == 6 * gib)
  let ceiling = WorkerMemoryEnvelope.capacity(physicalMemory: 24 * gib)
  precondition(ceiling == min(18 * gib, VZVirtualMachineConfiguration.maximumAllowedMemorySize))
  let step: UInt64 = 512 * 1024 * 1024
  func sample(_ total: UInt64, available: UInt64, demand: Bool = false, ready: Bool? = nil)
    throws -> GuestMemory
  {
    var fields: [String: Any] = ["totalBytes": Int(total), "availableBytes": Int(available),
      "stalled": false, "admissionPressure": demand]
    if let ready { fields["budgetReady"] = ready }
    return try GuestMemory(fields, budgetRequested: ready != nil)
  }
  let initial = try sample(ceiling, available: ceiling / 2)
  let refused = try sample(ceiling, available: ceiling / 2, ready: false)
  let acknowledged = try sample(ceiling, available: ceiling / 2, ready: true)
  let smaller = try sample(ceiling - step, available: ceiling / 2, demand: true)
  var policy = WorkerBalloon(capacity: ceiling)
  let beforeShrink = [0, 5, 10].map {
    policy.update(initial, hostPressured: false, now: UInt64($0) * 1_000_000_000)
  }
  precondition(beforeShrink == [false, false, false] && policy.target == ceiling)
  precondition(policy.memoryBudget == ceiling - step - 128 * 1024 * 1024)
  precondition(!policy.update(refused, hostPressured: false, now: 15_000_000_000))
  precondition(policy.target == ceiling && !policy.awaiting)
  precondition(policy.update(acknowledged, hostPressured: false, now: 20_000_000_000))
  precondition(policy.awaiting)
  let partial = try sample(ceiling - step / 2, available: ceiling / 2, demand: true)
  let shrinkBudget = policy.memoryBudget
  precondition(!policy.update(partial, hostPressured: false, now: 45_000_000_000))
  precondition(policy.awaitingShrink && policy.memoryBudget == shrinkBudget)
  precondition(!policy.update(smaller, hostPressured: true, now: 55_000_000_000))
  precondition(!policy.awaiting)
  let confirmedBudget = policy.memoryBudget
  precondition(policy.update(smaller, hostPressured: false, now: 60_000_000_000))
  precondition(policy.target == ceiling && policy.awaiting && policy.memoryBudget == confirmedBudget)
  precondition(!policy.update(initial, hostPressured: false, now: 65_000_000_000))
  precondition(!policy.awaiting && policy.memoryBudget == nil)
  precondition(!policy.update(initial, hostPressured: false, now: 70_000_000_000))
  precondition(!policy.update(initial, hostPressured: false, now: 75_000_000_000))
  precondition(policy.memoryBudget != nil)
  precondition(!policy.update(acknowledged, hostPressured: false, now: 105_000_000_000))
  precondition(policy.target == ceiling && policy.memoryBudget == nil)

  var stalled = WorkerBalloon(capacity: ceiling)
  for t: UInt64 in [0, 5, 10] {
    precondition(!stalled.update(initial, hostPressured: false, now: t * 1_000_000_000))
  }
  precondition(stalled.update(acknowledged, hostPressured: false, now: 15_000_000_000))
  precondition(!stalled.update(nil, hostPressured: true, now: 45_000_000_000))
  precondition(stalled.update(nil, hostPressured: false, now: 50_000_000_000))
  precondition(stalled.target == ceiling && stalled.awaitingShrink && stalled.memoryBudget != nil)
  precondition(!stalled.update(partial, hostPressured: false, now: 55_000_000_000))
  precondition(stalled.awaitingShrink)
  precondition(!stalled.update(initial, hostPressured: false, now: 60_000_000_000))
  precondition(!stalled.awaiting && stalled.memoryBudget == nil)
}
expectRefusal {
  _ = try makeConfiguration(
    stage: stage, disk: stage.appendingPathComponent("root.img"), console: console, control: true,
    nativeNetwork: true)
}
expectRefusal {
  _ = try makeConfiguration(
    stage: stage, disk: stage.appendingPathComponent("root.img"), console: console,
    production: true)
}
try validateIsolation(production, control: true)
do {
  let root = stage.appendingPathComponent("member-files", isDirectory: true)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: root) }
  let shared = try makeConfiguration(
    stage: stage, disk: stage.appendingPathComponent("root.img"), console: console,
    control: true, production: true, memberFilesRoot: root)
  expectRefusal { try validateIsolation(shared, control: true) }
  expectRefusal { try validateIsolation(shared, control: true, memberFilesRoot: stage) }
  shared.directorySharingDevices.append(VZVirtioFileSystemDeviceConfiguration(tag: "extra"))
  expectRefusal { try validateIsolation(shared, control: true, memberFilesRoot: root) }
}
let medium = production.storageDevices.removeLast()
expectRefusal { try validateIsolation(production, control: true) }
production.storageDevices.append(medium)
production.storageDevices.append(medium)
expectRefusal { try validateIsolation(production, control: true) }
production.storageDevices.removeLast()
let rootFD = open(stage.appendingPathComponent("root.img").path, O_RDWR | O_NOFOLLOW)
precondition(rootFD >= 0)
defer { close(rootFD) }
precondition(flock(rootFD, LOCK_EX | LOCK_NB) == 0)
_ = try makeConfiguration(
  stage: stage, disk: URL(fileURLWithPath: "/dev/fd/\(rootFD)"),
  console: console, control: true)
let hostBoot = try WorkerDiskBoot.current()
try hostBoot.claim(rootFD)
// A process that still has the disk open stands in for a surviving VM helper.
func diskHolder(_ path: String) throws -> Process {
  let holder = Process()
  holder.executableURL = URL(fileURLWithPath: "/bin/sh")
  holder.arguments = ["-c", "exec 3<\"$1\"; echo; exec /bin/sleep 60", "sh", path]
  let ready = Pipe()
  holder.standardOutput = ready
  try holder.run()
  _ = ready.fileHandleForReading.readData(ofLength: 1)
  let holders = try diskHolders(rootFD)
  precondition(holders == [holder.processIdentifier])
  return holder
}
let rootPath = stage.appendingPathComponent("root.img").path
let survivingVM = try diskHolder(rootPath)
expectRefusal { try hostBoot.claim(rootFD) }
expectRefusal { try releaseOrphanedVM(rootFD, helper: "/bin/cat") }
precondition(survivingVM.isRunning, "Only the Virtualization helper may be terminated.")
try releaseOrphanedVM(rootFD, helper: "/bin/sleep")
survivingVM.waitUntilExit()
precondition(survivingVM.terminationReason == .uncaughtSignal && survivingVM.terminationStatus == SIGKILL)
let released = try diskHolders(rootFD)
precondition(released.isEmpty)
try hostBoot.claim(rootFD)
func cleanStopReceipt(_ fd: Int32) -> String? {
  var value = [UInt8](repeating: 0, count: 160)
  let length = fgetxattr(fd, WorkerDiskBoot.cleanStopMarker, &value, value.count, 0, 0)
  return length < 0 ? nil : String(decoding: value.prefix(length), as: UTF8.self)
}
try WorkerDiskBoot.settle(rootFD, cleanGuestShutdown: true)
let storedStop = cleanStopReceipt(rootFD)!.split(separator: ":")
var stoppedDisk = stat()
precondition(fstat(rootFD, &stoppedDisk) == 0)
precondition(storedStop.map(String.init) == [
  hostBoot.boot.uuidString, String(stoppedDisk.st_dev), String(stoppedDisk.st_ino),
  String(stoppedDisk.st_size), String(stoppedDisk.st_mtimespec.tv_sec),
  String(stoppedDisk.st_mtimespec.tv_nsec),
])
try hostBoot.claim(rootFD)
precondition(cleanStopReceipt(rootFD) == nil)
let panicBoot = "667e03de-2f4d-4817-ab64-7c47b8855246"
let panicConsole = GuestDeathConsole()
let panicPipe = Pipe()
let panicReader = try GuestConsoleReader(descriptor: panicPipe.fileHandleForReading.fileDescriptor) { data in
  _ = panicConsole.consume(data) { reason, _ in
    try! WorkerDiskBoot.recordPanic(
      rootFD, bootId: panicBoot, reason: reason, unixSeconds: 1_800_000_000)
  }
}
try panicPipe.fileHandleForWriting.write(contentsOf: Data("""
  Userspace reported Kernel panic - not syncing: out
  [   23.263] Kernel panic - not syncing: Out of memory: private detail
  Kernel panic - not syncing: Fatal exception

  """.utf8))
panicReader.finish()
// Simulate exit before settlement: the lock dies with the process, not the stop record.
precondition(flock(rootFD, LOCK_UN) == 0)
let replacementFD = open(stage.appendingPathComponent("root.img").path, O_RDWR | O_NOFOLLOW)
precondition(replacementFD >= 0)
defer { close(replacementFD) }
precondition(flock(replacementFD, LOCK_EX | LOCK_NB) == 0)
let lateVM = try diskHolder(rootPath)
expectRefusal { try hostBoot.claim(replacementFD) }
lateVM.terminate()
lateVM.waitUntilExit()
try WorkerDiskBoot(boot: UUID()).claim(replacementFD)
try WorkerDiskBoot.settle(replacementFD)
precondition(cleanStopReceipt(replacementFD) == nil)
var panicReceipt = [UInt8](repeating: 0, count: 96)
let panicReceiptLength = fgetxattr(
  replacementFD, WorkerDiskBoot.panicMarker, &panicReceipt, panicReceipt.count, 0, 0)
precondition(panicReceiptLength > 0)
precondition(String(decoding: panicReceipt.prefix(panicReceiptLength), as: UTF8.self)
  == "v1:667e03de-2f4d-4817-ab64-7c47b8855246:1800000000:out-of-memory")
precondition(fremovexattr(replacementFD, WorkerDiskBoot.panicMarker, 0) == 0)

let jobID = "f126f4e5-c18d-4f0e-8e61-7a386b5e39c5"
let workspaceID = "a126f4e5-c18d-4f0e-8e61-7a386b5e39c5"
let requestID = "b126f4e5-c18d-4f0e-8e61-7a386b5e39c5"
func json(_ object: [String: Any]) throws -> Data {
  try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
}
let workspaceOpenBinding: [String: Any] = [
  "version": workerVersion, "op": "workspace.open", "requestId": requestID,
  "workspaceId": workspaceID,
]
let workspaceOpen = try ControlRequest(json(workspaceOpenBinding.merging([
  "memberKey": jobID,
]) { _, new in new }))
for priority in ["warm", "chat-warm"] {
  _ = try ControlRequest(json(workspaceOpenBinding.merging([
    "memberKey": jobID, "priority": priority,
  ]) { _, new in new }))
}
expectRefusal {
  _ = try ControlRequest(json(workspaceOpenBinding.merging([
    "memberKey": jobID, "priority": "foreground",
  ]) { _, new in new }))
}
var workspaceOpenReply = workspaceOpenBinding
workspaceOpenReply["error"] = "workspace-open-failed"
expectRefusal { try workspaceOpen.validateResponse(json(workspaceOpenReply)) }
workspaceOpenReply["workspaceOpenDiagnostic"] = "image-open:errno-5"
let workspaceOpenAccepted = try workspaceOpen.validateResponse(json(workspaceOpenReply))
precondition(!workspaceOpenAccepted)
workspaceOpenReply["workspaceOpenDiagnostic"] = "image-open:/private/path"
expectRefusal { try workspaceOpen.validateResponse(json(workspaceOpenReply)) }
workspaceOpenReply["error"] = "capacity"
workspaceOpenReply["workspaceOpenDiagnostic"] = "admission:memory-shrink"
let workspaceCapacityAccepted = try workspaceOpen.validateResponse(json(workspaceOpenReply))
precondition(!workspaceCapacityAccepted)
workspaceOpenReply["workspaceOpenDiagnostic"] = "admission:private-path"
expectRefusal { try workspaceOpen.validateResponse(json(workspaceOpenReply)) }

let claimObject: [String: Any] = [
  "version": workerVersion, "op": "native.claim", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID,
]
let claim = try ControlRequest(json(claimObject))
var claimReply = claimObject
claimReply["claimed"] = false
expectRefusal { try claim.validateResponse(json(claimReply)) }
claimReply["refusal"] = "unknown"
expectRefusal { try claim.validateResponse(json(claimReply)) }
claimReply["refusal"] = "preempted"
try claim.validateResponse(json(claimReply))
claimReply["claimed"] = 0
expectRefusal { try claim.validateResponse(json(claimReply)) }
claimReply["claimed"] = true
expectRefusal { try claim.validateResponse(json(claimReply)) }
claimReply.removeValue(forKey: "refusal")
try claim.validateResponse(json(claimReply))

let nativeProbeObject: [String: Any] = [
  "version": workerVersion, "op": "readiness.native", "requestId": requestID,
]
let nativeProbe = try ControlRequest(json(nativeProbeObject))
let diskProbe = try ControlRequest(json([
  "version": workerVersion, "op": "readiness.disk", "requestId": requestID,
]))
let diskResult = try privateJSONObject(diskProbe.diskPressure(.critical))
precondition(diskResult["requestId"] as? String == requestID)
precondition(diskResult["op"] as? String == "readiness.disk")
precondition(diskResult["pressure"] as? String == "critical")
let missingDiskResult = try privateJSONObject(diskProbe.diskPressure(nil))
precondition(missingDiskResult["pressure"] == nil)
precondition(missingDiskResult["error"] as? String == "not-ready")
try nativeProbe.validateResponse(json([
  "version": workerVersion, "op": "readiness.native", "requestId": requestID,
  "ready": true, "contextTiers": true,
]))
var nativeProbeReply = nativeProbeObject
nativeProbeReply["ready"] = true
try nativeProbe.validateResponse(json(nativeProbeReply))
nativeProbeReply["memoryAdmission"] = true
nativeProbeReply["warmAdmission"] = true
nativeProbeReply["residentAdmission"] = true
try nativeProbe.validateResponse(json(nativeProbeReply))
for capability in ["warmAdmission", "residentAdmission"] {
  for invalid in [false, 1] as [Any] {
    expectRefusal {
      var rejected = nativeProbeReply
      rejected[capability] = invalid
      try nativeProbe.validateResponse(json(rejected))
    }
  }
}

let journalProbeObject: [String: Any] = [
  "version": workerVersion, "op": "readiness.nativeJournal", "requestId": requestID,
]
let legacyJournalProbe = try ControlRequest(json(journalProbeObject))
let routingProbe = try ControlRequest(json(journalProbeObject.merging([
  "includeBootGeneration": true, "journalRouting": true,
]) { _, new in new }))
let legacyJournalReply = journalProbeObject.merging(["ready": true]) { _, new in new }
try legacyJournalProbe.validateResponse(json(legacyJournalReply))
expectRefusal { try routingProbe.validateResponse(json(legacyJournalReply)) }
try routingProbe.validateResponse(json(legacyJournalReply.merging([
  "journalRouting": true,
]) { _, new in new }))

let nativeTurn: [String: Any] = [
  "type": "turn", "turnId": requestID, "model": "sparky/fixture", "prompt": "Hello",
  "tools": [],
]
func nativeExchange(_ frame: Any) throws -> ControlRequest {
  try ControlRequest(json([
    "version": workerVersion, "op": "native.exchange", "requestId": requestID,
    "workspaceId": workspaceID, "jobId": jobID, "frame": frame,
  ]))
}
let startupRefusal: [String: Any] = [
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "error": "execution-failed",
  "admissionTermination": ["stage": "early-exit", "exitCode": 1, "stderr": "runtime-failed"],
]
let nativeAdmissionPoll = try nativeExchange(NSNull())
let checkpointReply: [String: Any] = [
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "admitted": true,
]
func checkNativeReplyIsolation() throws {
  let requestID = "11111111-1111-4111-8111-111111111111"
  let workspaceID = "22222222-2222-4222-8222-222222222222"
  let jobID = "33333333-3333-4333-8333-333333333333"
  let closeBinding = [
    "version": workerVersion, "op": "workspace.close", "requestId": requestID,
    "workspaceId": workspaceID,
  ]
  let retainedScratch = ["error": "workspace-scratch-retained"]
  let workspaceClose = try ControlRequest(json(closeBinding))
  let closed = try workspaceClose.validateResponse(json(closeBinding.merging(retainedScratch) { _, new in new }))
  precondition(!closed)
  let keepaliveBinding = closeBinding.merging(["op": "workspace.keepalive"]) { _, new in new }
  let keepalive = try ControlRequest(json(keepaliveBinding))
  expectRefusal { try keepalive.validateResponse(json(keepaliveBinding.merging(retainedScratch) { _, new in new })) }
  let binding: [String: Any] = [
    "version": workerVersion, "op": "native.exchange", "requestId": requestID,
    "workspaceId": workspaceID, "jobId": jobID,
  ]
  let timedTurn: [String: Any] = [
    "type": "turn", "turnId": jobID, "model": "gpt-6-luna", "prompt": "Synthetic automation",
    "tools": [], "recordModelCalls": true,
  ]
  func timingExchange(_ frame: [String: Any]) throws -> ControlRequest {
    try ControlRequest(json(binding.merging(["frame": frame]) { _, new in new }))
  }
  let timingRequest = try timingExchange(timedTurn)
  try timingRequest.validateResponse(json(binding.merging([
    "admitted": true,
    "frame": ["type": "modelCall", "turnId": jobID,
      "call": ["outcome": "complete", "endAtMs": 1767225602000]],
  ]) { _, new in new }))
  for invalid: Any in [false, 1, NSNull()] {
    expectRefusal {
      _ = try timingExchange(timedTurn.merging(["recordModelCalls": invalid]) { _, new in new })
    }
  }
  expectRefusal { _ = try timingExchange(["type": "close", "recordModelCalls": true]) }
  let compactTurn = timedTurn.merging(["model": "sparky/fixture", "compactAutomation": true]) { _, new in new }
  _ = try timingExchange(compactTurn)
  expectRefusal { _ = try timingExchange(compactTurn.merging(["model": "gpt-6-luna"]) { _, new in new }) }
  expectRefusal { _ = try timingExchange(compactTurn.merging(["compactAutomation": false]) { _, new in new }) }
  expectRefusal { _ = try timingExchange(["type": "close", "compactAutomation": true]) }
  let selection: [String: Any] = [
    "model": "gpt-6-luna",
    "github": ["kind": "delegated-copilot", "token": "github_pat_synthetic"],
  ]
  func continuation(_ model: [String: Any]) throws -> ControlRequest {
    try ControlRequest(json(binding.merging([
      "frame": ["type": "continueSettledTurn", "turnId": jobID, "selection": model],
    ]) { _, new in new }))
  }
  _ = try continuation(selection.merging([
    "resumeAutomation": true, "automationReply": "post",
  ]) { _, new in new })
  for overrides: [String: Any] in [
    ["resumeAutomation": false],
    ["resumeAutomation": 1],
    ["resumeAutomation": true, "model": "claude-haiku-5.5"],
  ] {
    expectRefusal { _ = try continuation(selection.merging(overrides) { _, new in new }) }
  }
  let credentialTurn = timedTurn.merging(["github": selection["github"]!]) { _, new in new }
  _ = try timingExchange(credentialTurn)
  _ = try timingExchange(credentialTurn.merging([
    "github": ["kind": "member-oauth", "token": "gho_synthetic"],
  ]) { _, new in new })
  for github: Any in [
    NSNull(), ["kind": "member-oauth", "token": "github_pat_synthetic"],
    ["kind": "delegated-copilot", "token": "github_pat_synthetic", "extra": 1],
  ] {
    expectRefusal { _ = try timingExchange(credentialTurn.merging(["github": github]) { _, new in new }) }
  }
  let request = try ControlRequest(json(binding.merging(["frame": NSNull()]) { _, new in new }))
  let response = binding.merging(["admitted": true]) { _, new in new }
  let identityRefusal: [String: Any] = [
    "endpoint": "copilot_user", "kind": "http", "httpStatus": 503, "bodyBytes": 33,
    "bodyCode": "service_unavailable",
  ]
  func identityRefusalReply(_ receipt: [String: Any]) throws -> Data {
    try json(response.merging(["frame": [
      "type": "journalOpenFailed", "phase": "create", "reason": "github_identity",
      "identityFailure": receipt,
    ]]) { _, newer in newer })
  }
  try request.validateResponse(identityRefusalReply(identityRefusal))
  expectRefusal {
    let bad = identityRefusal.merging(["body": "synthetic raw upstream body"]) { _, newer in newer }
    try request.validateResponse(identityRefusalReply(bad))
  }
  let eventKinds = [
    "ready", "delta", "reasoning", "sources", "usage", "activity", "tool", "complete",
    "requestFailed", "sparkyRequest", "seatsRequest", "pluginLoad", "sdkTiming", "compaction",
    "futureEvent",
  ]
  let receiptFrames: [[String: Any]] = [
    ["type": "parked", "turnId": jobID],
    ["type": "parkSkipped", "turnId": jobID],
    ["type": "resumeMiss"],
    ["type": "githubToolsUnavailable"],
    ["type": "prepareFailed", "phase": "session"],
    ["type": "historyImported", "turnId": jobID],
    ["type": "historyTruncated", "turnId": jobID, "eventsRemoved": 1],
    ["type": "historyCompacted", "turnId": jobID],
    ["type": "activity", "turnId": jobID, "callId": requestID, "name": "bash",
     "status": "done", "shellExitCode": 7],
    ["type": "historyForked", "turnId": jobID, "sdkSessionId": requestID],
    ["type": "firstMessageSaved", "turnId": jobID, "messageId": requestID, "futureField": 1],
    ["type": "journalOpenFailed", "phase": "resume", "reason": "journal_state"],
    ["type": "workspaceFileChunk", "turnId": jobID, "callId": requestID, "offset": 0, "refusal": true],
    ["type": "continuationReady", "turnId": jobID],
  ]
  var sockets: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
  defer { for fd in sockets { close(fd) } }
  let client = try FramedSocket(sockets[1], seconds: 1)
  func exchangeReply(_ response: [String: Any]) throws -> [String: Any] {
    let responseBytes = try json(response)
    let outcome = request.exchangeWithGuest(
      write: { _ in }, read: { responseBytes }, toClient: sockets[0], bootGeneration: requestID
    ) { _ in }
    guard case .settled(delivered: true) = outcome else {
      fatalError("A bound native event interrupted the worker.")
    }
    return try privateJSONObject(client.readFrame())
  }
  let progressFrames: [[String: Any]] = eventKinds.map {
    ["type": $0, "turnId": jobID, "status": "running"]
  }
  for frame in progressFrames + receiptFrames {
    let delivered = try exchangeReply(response.merging(["frame": frame]) { _, new in new })
    let forwarded = delivered["frame"] as? [String: Any]
    precondition(NSDictionary(dictionary: frame).isEqual(to: forwarded ?? [:]),
      "A valid native event was not forwarded.")
  }
  for (name, status, exitCode) in [
    ("bash", "done", 256 as Any), ("bash", "done", true as Any),
    ("bash", "running", 0 as Any), ("view", "done", 0 as Any),
  ] {
    let frame: [String: Any] = [
      "type": "activity", "turnId": jobID, "callId": requestID,
      "name": name, "status": status, "shellExitCode": exitCode,
    ]
    let delivered = try exchangeReply(response.merging(["frame": frame]) { _, new in new })
    precondition(delivered["error"] as? String == "invalid-native-reply")
  }
  let rejectedArguments = [
    "name": "Error", "code": "invalid_request_error", "message": "Synthetic rejected arguments.",
  ]
  for (reason, status, message, accepted) in [
    ("http_error", 400 as Any, rejectedArguments["message"]!, true),
    ("sdk_error", NSNull() as Any, rejectedArguments["message"]!, true),
    ("http_error", 401 as Any, rejectedArguments["message"]!, false),
    ("sdk_error", NSNull() as Any, String(repeating: "x", count: 801), false),
  ] {
    let responseFrame: [String: Any] = [
      "type": "continuationReady", "turnId": jobID,
      "failure": ["reason": reason, "status": status, "diagnostic":
        rejectedArguments.merging(["message": message]) { _, new in new }],
    ]
    let delivered = try exchangeReply(response.merging(["frame": responseFrame]) { _, new in new })
    if accepted {
      precondition(NSDictionary(dictionary: responseFrame).isEqual(
        to: delivered["frame"] as? [String: Any] ?? [:]),
        "A valid provider continuation receipt was not forwarded.")
    } else {
      precondition(delivered["error"] as? String == "invalid-native-reply")
    }
  }
  let invalid = response.merging([
    "frame": ["type": "firstMessageSaved", "turnId": jobID],
  ]) { _, new in new }
  let refusal = try exchangeReply(invalid)
  precondition(refusal["error"] as? String == "invalid-native-reply")
  precondition(refusal["jobId"] as? String == jobID && refusal["workspaceId"] as? String == workspaceID)
}
let checkpointFrame = ["type": "firstMessageSaved", "turnId": jobID, "messageId": requestID]
try nativeAdmissionPoll.validateResponse(json(checkpointReply.merging([
  "frame": checkpointFrame,
]) { _, new in new }))
expectRefusal {
  try nativeAdmissionPoll.validateResponse(json(checkpointReply.merging([
    "frame": checkpointFrame.filter { $0.key != "messageId" },
  ]) { _, new in new }))
}
let admissionAccepted = try nativeAdmissionPoll.validateResponse(json(startupRefusal))
let finishSelection: [String: Any] = [
  "model": "gpt-6-luna",
  "github": ["kind": "delegated-copilot", "token": "github_pat_synthetic"],
]
let finish = try nativeExchange([
  "type": "continueSettledTurn", "turnId": jobID, "selection": finishSelection,
])
_ = try nativeExchange([
  "type": "continueSettledTurn", "turnId": jobID,
  "selection": finishSelection.merging([
    "model": "claude-haiku-5.5", "automationReply": "post",
  ]) { _, new in new },
])
_ = try nativeExchange(["type": "continueSettledTurn", "turnId": jobID, "selection": NSNull()])
expectRefusal {
  _ = try nativeExchange([
    "type": "continueSettledTurn", "turnId": jobID,
    "selection": finishSelection.merging(["automationReply": "research"]) { _, new in new },
  ])
}
expectRefusal {
  _ = try nativeExchange(["type": "continueSettledTurn", "turnId": jobID, "selection": [
    "model": "gpt-6-luna", "github": ["kind": "delegated-copilot", "token": "invalid"],
  ]])
}
try nativeAdmissionPoll.validateResponse(json(checkpointReply.merging([
  "frame": ["type": "continuationReady", "turnId": jobID],
]) { _, new in new }))
try nativeAdmissionPoll.validateResponse(json(checkpointReply.merging([
  "frame": [
    "type": "continuationReady", "turnId": jobID,
    "failure": ["reason": "timeout", "status": NSNull(), "timeoutMs": 300_000,
                "sparkyExchangeInFlight": false],
  ],
]) { _, new in new }))
_ = try nativeExchange([
  "type": "sparkyResponse", "turnId": jobID, "requestId": requestID, "phase": "idle",
])
_ = try nativeExchange([
  "type": "sparkyResponse", "turnId": jobID, "requestId": requestID, "phase": "disconnect",
])
try nativeAdmissionPoll.validateResponse(json(checkpointReply.merging([
  "frame": [
    "type": "continuationReady", "turnId": jobID,
    "failure": ["reason": "stream_disconnected", "status": NSNull()],
  ],
]) { _, new in new }))
func serverContinuation(_ reason: String, _ status: Int) throws {
  try nativeAdmissionPoll.validateResponse(json(checkpointReply.merging([
    "frame": [
      "type": "continuationReady", "turnId": jobID,
      "failure": ["reason": reason, "status": status],
    ],
  ]) { _, new in new }))
}
try serverContinuation("overloaded", 503)
try serverContinuation("server_error", 502)
try serverContinuation("server_error", 599)
expectRefusal {
  try serverContinuation("overloaded", 500)
}
expectRefusal {
  try serverContinuation("server_error", 499)
}
try finish.validateResponse(json(checkpointReply.merging([
  "frame": [
    "type": "complete", "turnId": jobID, "text": "Synthetic answer.",
    "continuationReplyEventId": requestID,
  ],
]) { _, new in new }))
precondition(!admissionAccepted)
expectRefusal {
  try nativeExchange(nativeTurn).validateResponse(json(startupRefusal))
}
expectRefusal {
  var invalid = startupRefusal
  invalid["admissionTermination"] = ["stage": "early-exit", "stderr": "raw output"]
  try nativeAdmissionPoll.validateResponse(json(invalid))
}
_ = try nativeExchange(["type": "park", "turnId": jobID, "resident": true])
for invalid in [false, 1] as [Any] {
  expectRefusal {
    _ = try nativeExchange(["type": "park", "turnId": jobID, "resident": invalid])
  }
}
let preparedOpen: [String: Any] = [
  "type": "open", "sessionId": jobID, "model": "gpt-6-luna", "github": NSNull(),
  "sparky": NSNull(), "prepareSdk": true,
]
let prepared = try nativeExchange(preparedOpen)
try prepared.validateResponse(json([
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "admitted": true,
  "frame": ["type": "ready", "prepareSdk": true],
]))
try prepared.validateResponse(json([
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "admitted": true,
  "frame": ["type": "ready", "prepareSdk": true, "finalAnswerOnly": true],
]))
for value: Any in [false, 1, NSNull()] {
  expectRefusal {
    var invalid = preparedOpen
    invalid["prepareSdk"] = value
    _ = try nativeExchange(invalid)
  }
}
expectRefusal {
  _ = try nativeExchange(["type": "close", "prepareSdk": true])
}
let dualAccountOpen = preparedOpen.merging([
  "github": ["kind": "member-oauth", "token": "gho_fixture"],
  "alternateGithub": ["kind": "delegated-copilot", "token": "github_pat_fixture"],
]) { _, new in new }
_ = try nativeExchange(dualAccountOpen)
for (field, value) in [
  ("prepareSdk", nil), ("prepareSdk", false), ("github", NSNull()),
  ("github", ["kind": "member-oauth", "token": "invalid"]),
  ("historyOnly", true), ("alternateGithub", NSNull()),
  ("alternateGithub", ["kind": "delegated-copilot", "token": "invalid"]),
] as [(String, Any?)] {
  expectRefusal {
    var invalid = dualAccountOpen
    invalid[field] = value
    _ = try nativeExchange(invalid)
  }
}
var historyEditor = preparedOpen
historyEditor.removeValue(forKey: "prepareSdk")
historyEditor["historyOnly"] = true
_ = try nativeExchange(historyEditor)
let compactionEditor = historyEditor.merging(["historyCompaction": true]) { _, new in new }
let copilotCredential = ["kind": "delegated-copilot", "token": "github_pat_fixture"]
let sparkyRoute = ["model": "fixture"]
_ = try nativeExchange(compactionEditor.merging(["github": copilotCredential]) { _, new in new })
_ = try nativeExchange(compactionEditor.merging(["sparky": sparkyRoute]) { _, new in new })
expectRefusal { _ = try nativeExchange(compactionEditor) }
expectRefusal {
  _ = try nativeExchange(
    compactionEditor.merging(["github": copilotCredential, "sparky": sparkyRoute]) { _, new in new })
}
expectRefusal {
  _ = try nativeExchange(historyEditor.merging(["github": copilotCredential]) { _, new in new })
}
_ = try nativeExchange(nativeTurn)
_ = try nativeExchange(nativeTurn.merging([
  "reasoningEffort": "medium", "reasoningSummary": "concise",
  "streamReasoning": true, "recordModelCalls": true, "compactAutomation": true,
  "finalAnswerOnly": true, "traceWarmSdk": true, "contextSize": 100000,
  "imageCount": 1, "clientTurnId": requestID, "commitFirstMessage": true,
  "promptContext": "Fixture context", "preloadSkill": "automations",
  "loadedPlugins": [["plugin": "travel", "skill": "award-flights"]],
  "seatsAero": true, "displayPrompt": "Fixture prompt", "github": copilotCredential,
]) { _, new in new })
_ = try nativeExchange(nativeTurn.merging([
  "contextTier": "default", "clientTurnId": requestID, "resumeFirstMessage": true,
]) { _, new in new })
var searchOpen = preparedOpen
searchOpen.removeValue(forKey: "prepareSdk")
searchOpen["github"] = copilotCredential
searchOpen["githubSearchStartup"] = "bounded"
_ = try nativeExchange(searchOpen)
for invalid: Any in [false, 1, NSNull()] {
  expectRefusal {
    _ = try nativeExchange(nativeTurn.merging(["finalAnswerOnly": invalid]) { _, new in new })
  }
}
expectRefusal { _ = try nativeExchange(["type": "close", "finalAnswerOnly": true]) }
_ = try nativeExchange(nativeTurn.merging(["preloadSkill": "automations"]) { _, new in new })
for invalid: Any in ["travel", true, NSNull()] {
  expectRefusal {
    _ = try nativeExchange(nativeTurn.merging(["preloadSkill": invalid]) { _, new in new })
  }
}
expectRefusal {
  _ = try nativeExchange(["type": "close", "preloadSkill": "automations"])
}
try nativeExchange(nativeTurn).validateResponse(json([
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "admitted": true,
  "frame": ["type": "sources", "turnId": requestID,
    "sources": ["https://studio.example/classes"]],
]))
var seatsTurn = nativeTurn
seatsTurn["seatsAero"] = true
_ = try nativeExchange(nativeTurn.merging([
  "loadedPlugins": [["plugin": "travel", "skill": "award-flights"]],
]) { _, new in new })
expectRefusal {
  _ = try nativeExchange(nativeTurn.merging([
    "loadedPlugins": [["plugin": "travel", "skill": "../award-flights"]],
  ]) { _, new in new })
}
let seatsExchange = try nativeExchange(seatsTurn)
try seatsExchange.validateResponse(json([
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "admitted": true,
  "frame": [
    "type": "pluginLoad", "turnId": requestID, "plugin": "travel", "phase": "settled",
    "status": "loaded", "loadMs": 10, "connectMs": 4, "listMs": 3, "toolCount": 1,
  ],
]))
try seatsExchange.validateResponse(json([
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "admitted": true,
  "frame": ["type": "seatsRequest", "turnId": requestID, "requestId": jobID, "method": "POST"],
]))
_ = try nativeExchange([
  "type": "seatsResponse", "turnId": requestID, "requestId": jobID,
  "status": 200, "contentType": "application/json", "data": "e30=",
])
let seatsReply: [String: Any] = ["type": "seatsResponse", "turnId": requestID, "requestId": jobID]
let seatsPhases: [[String: Any]] = [
  ["phase": "status", "status": 200, "contentType": "application/json"],
  ["phase": "data", "data": "e30="],
  ["phase": "end"],
  ["phase": "error"],
]
for phase in seatsPhases {
  _ = try nativeExchange(seatsReply.merging(phase) { _, value in value })
}
expectRefusal {
  _ = try nativeExchange(seatsReply.merging(["phase": "end", "data": "e30="]) { _, value in value })
}
expectRefusal {
  _ = try nativeExchange([
    "type": "seatsResponse", "turnId": requestID, "requestId": "bad-id", "status": 200,
  ])
}
var quotedTurn = nativeTurn
quotedTurn["clientTurnId"] = requestID
quotedTurn["displayPrompt"] = "Interpret this update."
_ = try nativeExchange(quotedTurn)
quotedTurn.removeValue(forKey: "clientTurnId")
expectRefusal { _ = try nativeExchange(quotedTurn) }
for tier in ["default", "long_context"] {
  var copilotTurn = nativeTurn
  copilotTurn["model"] = "claude-haiku-5.5"
  copilotTurn["contextTier"] = tier
  _ = try nativeExchange(copilotTurn)
  copilotTurn["contextSize"] = 100_000
  expectRefusal { _ = try nativeExchange(copilotTurn) }
}
var invalidTier = nativeTurn
invalidTier["contextTier"] = "other"
expectRefusal { _ = try nativeExchange(invalidTier) }
var thinkingTurn = nativeTurn
thinkingTurn["reasoningSummary"] = "concise"
thinkingTurn["streamReasoning"] = true
let thinking = try nativeExchange(thinkingTurn)
try thinking.validateResponse(json([
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "admitted": true,
  "frame": ["type": "reasoning", "turnId": requestID, "text": "Checking the fixture."],
]))
for (field, value): (String, Any) in [
  ("reasoningSummary", "detailed"), ("reasoningSummary", NSNull()),
  ("streamReasoning", false), ("streamReasoning", 1),
] {
  expectRefusal {
    var invalid = thinkingTurn
    invalid[field] = value
    _ = try nativeExchange(invalid)
  }
}
expectRefusal {
  _ = try nativeExchange(["type": "close", "streamReasoning": true])
}
let refusedJournalFrame: [String: Any] = [
  "type": "journalOpenFailed", "phase": "resume", "reason": "provider_registry",
  "errorClass": "error", "rpcCode": -32603, "sdkCode": "authentication", "httpStatus": 401,
]
let refusedJournalReply: [String: Any] = [
  "version": workerVersion, "op": "native.exchange", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "admitted": true, "frame": refusedJournalFrame,
]
try thinking.validateResponse(json(refusedJournalReply))
let journalRead: [String: Any] = [
  "version": workerVersion, "op": "native.journal.read", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "leaseId": requestID,
  "name": "events.jsonl", "offset": 0, "limit": 3,
]
let readJournal = try ControlRequest(json(journalRead))
var journalReply = journalRead.filter { ["version", "op", "requestId", "workspaceId", "jobId"].contains($0.key) }
journalReply["data"] = "YWJj"
journalReply["totalBytes"] = 3
journalReply["eof"] = true
try readJournal.validateResponse(json(journalReply))
expectRefusal {
  var wrong = journalRead
  wrong["name"] = "../events.jsonl"
  _ = try ControlRequest(json(wrong))
}
expectRefusal {
  var wrong = journalRead
  wrong["offset"] = 1
  _ = try ControlRequest(json(wrong))
}
expectRefusal {
  var wrong = journalReply
  wrong["eof"] = false
  try readJournal.validateResponse(json(wrong))
}
var journalRestore = journalRead
journalRestore["op"] = "native.journal.restore"
journalRestore.removeValue(forKey: "limit")
journalRestore["chunk"] = ["totalBytes": 3, "eof": true]
func restoreFrame(_ header: [String: Any], _ data: Data) throws -> Data {
  try Data([0]) + json(header) + Data([0]) + data
}
let restoreJournal = try ControlRequest(restoreFrame(journalRestore, Data([0, 255, 0])))
let restoredJournal = journalReply.filter { ["version", "requestId", "workspaceId", "jobId"].contains($0.key) }
try restoreJournal.validateResponse(json(restoredJournal.merging([
  "op": "native.journal.restore", "nextOffset": 3, "complete": true,
]) { _, new in new }))
expectRefusal {
  try restoreJournal.validateResponse(json(restoredJournal.merging([
    "op": "native.journal.restore", "nextOffset": 2, "complete": true,
  ]) { _, new in new }))
}
var largeRestore = journalRestore
largeRestore["expectedBootGeneration"] = jobID
largeRestore["chunk"] = [
  "totalBytes": journalRestoreChunkLimit + 3,
  "eof": false,
]
let largeRestoreBytes = try restoreFrame(largeRestore, Data(repeating: 0x61, count: journalRestoreChunkLimit))
precondition(largeRestoreBytes.count > nativeTurnFrameLimit)
let firstRestoreFrame = try ControlRequest(largeRestoreBytes)
precondition(firstRestoreFrame.expectedBootGeneration == jobID && firstRestoreFrame.bytes == largeRestoreBytes)
try firstRestoreFrame.validateResponse(json(restoredJournal.merging([
  "op": "native.journal.restore", "nextOffset": journalRestoreChunkLimit, "complete": false,
]) { _, new in new }))
for length in [0, 2, 4] {
  expectRefusal {
    _ = try ControlRequest(restoreFrame(journalRestore, Data(repeating: 0, count: length)))
  }
}
expectRefusal {
  var legacy = journalRestore
  legacy["chunk"] = ["data": "YWJj", "totalBytes": 3, "eof": true]
  _ = try ControlRequest(json(legacy))
}
expectRefusal {
  _ = try ControlRequest(restoreFrame(journalRead, Data([1])))
}
expectRefusal {
  var oldOffset = journalRestore
  oldOffset["offset"] = chunkLimit
  oldOffset["chunk"] = ["totalBytes": chunkLimit + 3, "eof": true]
  _ = try ControlRequest(restoreFrame(oldOffset, Data([1, 2, 3])))
}
expectRefusal {
  let largerRead = try json(journalRead)
  let padding = Data(repeating: 0x20, count: nativeTurnFrameLimit)
  _ = try ControlRequest(largerRead + padding)
}
let manifestRequest = restoredJournal.merging([
  "op": "native.journal.manifest", "leaseId": requestID,
]) { _, new in new }
let sealedJournal = try ControlRequest(json(manifestRequest))
let journalFiles: [[String: Any]] = ["events.jsonl", "workspace.yaml"].map {
  ["name": $0, "bytes": 3, "sha256": String(repeating: "a", count: 64)]
}
let sealedReply = manifestRequest.merging([
  "sdkSessionId": jobID, "files": journalFiles,
]) { _, new in new }
try sealedJournal.validateResponse(json(sealedReply))
var filesWithPrefix = journalFiles
filesWithPrefix[0]["prefix"] = [
  "bytes": 1, "sha256": String(repeating: "b", count: 64),
  "tailSha256": String(repeating: "c", count: 64), "recordBoundary": true,
]
try sealedJournal.validateResponse(json(sealedReply.merging([
  "files": filesWithPrefix,
]) { _, new in new }))
expectRefusal {
  try sealedJournal.validateResponse(json(sealedReply.merging([
    "leaseId": jobID,
  ]) { _, new in new }))
}
expectRefusal {
  try sealedJournal.validateResponse(json(sealedReply.merging([
    "files": [journalFiles[0], journalFiles[0]],
  ]) { _, new in new }))
}
let executeObject: [String: Any] = [
  "version": workerVersion, "op": "workspace.execute", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "language": "python", "path": "test.py",
]
for language in ["bash", "python", "node", "browser"] {
  var object = executeObject
  object["language"] = language
  let run = try ControlRequest(json(object))
  try run.validateResponse(
    json([
      "version": workerVersion, "op": "workspace.execute", "requestId": requestID,
      "workspaceId": workspaceID, "jobId": jobID, "accepted": true,
    ]))
}
let localProbe = try ControlRequest(
  json(["version": workerVersion, "op": "readiness.networkless", "requestId": requestID]))
try localProbe.validateResponse(
  json([
    "version": workerVersion, "op": "readiness.networkless", "requestId": requestID, "ready": true,
  ]))
try localProbe.validateResponse(localProbe.notReady())
for hasPartialHeader in [false, true] {
  var pair: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
  let host = pair[0]
  let guest = pair[1]
  defer { close(host) }
  let framed = try FramedSocket(host, seconds: 1)
  if hasPartialHeader {
    var byte: UInt8 = 0
    precondition(write(guest, &byte, 1) == 1)
  }
  close(guest)
  do {
    _ = try framed.readFrame()
    fatalError("An incomplete capability frame was accepted.")
  } catch FramedSocket.EndOfStream.beforeFrame {
    precondition(!hasPartialHeader)
  } catch {
    precondition(hasPartialHeader, "Clean EOF reported as \(error).")
  }
}
var localExecuteObject = executeObject
localExecuteObject["op"] = "workspace.executeLocal"
let localExecute = try ControlRequest(json(localExecuteObject))
try localExecute.validateResponse(
  json([
    "version": workerVersion, "op": "workspace.executeLocal", "requestId": requestID,
    "workspaceId": workspaceID, "jobId": jobID, "accepted": true,
  ]))
localExecuteObject["language"] = "browser"
expectRefusal { _ = try ControlRequest(json(localExecuteObject)) }
for (op, key) in [("orchestration.start", "accepted"), ("orchestration.exchange", "complete")] {
  var object: [String: Any] = [
    "version": workerVersion, "op": op, "requestId": requestID,
    "workspaceId": workspaceID, "jobId": jobID,
  ]
  let binding = object
  if op == "orchestration.exchange" { object["afterSequence"] = 0 }
  let request = try ControlRequest(json(object))
  try request.validateResponse(json(binding.merging([key: true]) { _, new in new }))
  expectRefusal { _ = try ControlRequest(json(object.merging(["path": "tool.mjs"]) { _, new in new })) }
  expectRefusal {
    try request.validateResponse(json(binding.merging([key: "true"]) { _, new in new }))
  }
  if op == "orchestration.exchange" {
    let response: [String: Any] = binding.merging([
      "event": ["sequence": 1, "text": "Worker "],
    ]) { _, new in new }
    try request.validateResponse(json(response))
    for fields: [String: Any] in [
      ["event": ["sequence": 2, "text": "out of order"]],
      ["event": ["sequence": 1, "text": String(repeating: "a", count: 513)]],
      ["complete": true],
      ["jobId": requestID],
    ] {
      expectRefusal { try request.validateResponse(json(response.merging(fields) { _, new in new })) }
    }
  }
}
let run = try ControlRequest(json(executeObject))
for change in [
  ["jobId": "not-a-uuid"], ["language": "/bin/sh"], ["language": "Browser"],
  ["language": "browser", "profile": "browser"],
  ["path": "../test.py"], ["path": "/tmp/escape"], ["path": "a//b"],
  ["path": "unicode-\u{00E9}"], ["hostPath": "/tmp/escape"],
] as [[String: Any]] {
  var object = executeObject
  object.merge(change) { _, new in new }
  expectRefusal { _ = try ControlRequest(json(object)) }
}
let statusObject: [String: Any] = [
  "version": workerVersion, "op": "workspace.status", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID,
]
let status = try ControlRequest(json(statusObject))
let statusResponse: [String: Any] = statusObject.merging([
  "state": "exited", "settled": true, "executionSettled": true, "workspaceClosed": false,
  "exitCode": 0, "textBytes": 2, "textTruncated": false,
]) { _, new in new }
try status.validateResponse(json(statusResponse))
for change in [
  ["state": "running"], ["settled": 1], ["executionSettled": false], ["workspaceClosed": 1],
  ["exitCode": true], ["exitCode": 1.5],
  ["jobId": "dc803a7a-c402-4a3e-ad57-75417ee85a49"],
  ["textBytes": 65537], ["unexpected": true],
] as [[String: Any]] {
  var object = statusResponse
  object.merge(change) { _, new in new }
  expectRefusal { try status.validateResponse(json(object)) }
}
try status.validateResponse(
  json(
    statusResponse.merging([
      "state": "cancelled", "settled": false,
    ]) { _, new in new }))
let outputObject: [String: Any] = [
  "version": workerVersion, "op": "workspace.output", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "offset": 0, "limit": 16,
]
let outputRequest = try ControlRequest(json(outputObject))
let outputResponse: [String: Any] = [
  "version": workerVersion, "op": "workspace.output", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "data": "", "totalBytes": 0, "eof": false,
]
try outputRequest.validateResponse(json(outputResponse))
try outputRequest.validateResponse(
  json(outputResponse.merging(["data": "YQ==", "totalBytes": 1]) { _, new in new }))
expectRefusal {
  try outputRequest.validateResponse(
    json(outputResponse.merging(["data": "YQ==", "totalBytes": 2, "eof": true]) { _, new in new }))
}
expectRefusal {
  _ = try ControlRequest(
    Data(
      """
      {"version":"member-worker-private-v1","requestId":"\(requestID)","op":"readiness","op":"readiness"}
      """.utf8))
}
expectRefusal {
  _ = try ControlRequest(
    Data(
      """
      {"version":"member-worker-private-v1","requestId":"\(requestID)","op":"readiness","\\u006fp":"readiness"}
      """.utf8))
}
let ready = try ControlRequest(
  json(["version": workerVersion, "op": "readiness", "requestId": requestID]))
expectRefusal {
  _ = try ControlRequest(
    json([
      "version": workerVersion, "op": "readiness",
      "requestId": "00000000-0000-0000-0000-000000000000",
    ]))
}
try ready.validateResponse(
  json([
    "version": workerVersion, "op": "readiness", "requestId": requestID, "error": "not-ready",
  ]))
expectRefusal {
  _ = try ControlRequest(
    json([
      "version": workerVersion, "op": "shell", "requestId": requestID, "command": "sudo",
    ]))
}
let writeObject: [String: Any] = [
  "version": workerVersion, "op": "workspace.write", "requestId": requestID,
  "workspaceId": workspaceID, "path": "input.csv", "transferId": jobID, "offset": 0,
  "totalBytes": 2 * 1024 * 1024, "sha256": String(repeating: "a", count: 64),
  "data": Data(repeating: 65, count: chunkLimit).base64EncodedString(),
]
let transfer = try ControlRequest(json(writeObject))
try transfer.validateResponse(
  json([
    "version": workerVersion, "op": "workspace.write", "requestId": requestID,
    "workspaceId": workspaceID, "nextOffset": chunkLimit, "complete": false,
  ]))
for change in [
  ["data": "not base64"], ["data": ""], ["offset": true], ["totalBytes": workspaceLimit + 1],
  ["data": Data(repeating: 65, count: chunkLimit + 1).base64EncodedString()],
] as [[String: Any]] {
  var object = writeObject
  object.merge(change) { _, new in new }
  expectRefusal { _ = try ControlRequest(json(object)) }
}
let closeObject: [String: Any] = [
  "version": workerVersion, "op": "workspace.close", "requestId": requestID,
  "workspaceId": workspaceID,
]
let closing = try ControlRequest(json(closeObject))
try closing.validateResponse(
  json(closeObject.merging(["closing": true, "settled": false]) { _, new in new }))
let networkObject: [String: Any] = [
  "version": workerVersion, "requestId": requestID, "op": "network.exchange",
  "workspaceId": workspaceID, "jobId": jobID, "channelId": jobID, "networkVersion": networkVersion,
  "messages": [["type": "revoked", "reason": "turn_closed"]], "maxMessages": 1,
]
let network = try ControlRequest(json(networkObject))
var networkResult = networkObject
networkResult.removeValue(forKey: "maxMessages")
networkResult["messages"] = [
  ["type": "open.fetch", "streamId": jobID, "recipeId": "weather", "method": "GET"]
]
try network.validateResponse(json(networkResult))
for events in [
  [["type": "open.browser", "streamId": jobID, "hostname": "example.test", "port": 443]],
  [["type": "credit", "streamId": jobID, "bytes": 65537]],
  [["type": "revoked", "reason": "arbitrary"]],
  [
    [
      "type": "data", "streamId": jobID,
      "base64": Data(repeating: 65, count: 32769).base64EncodedString(),
    ]
  ],
] as [[[String: Any]]] {
  var object = networkObject
  object["messages"] = events
  expectRefusal { _ = try ControlRequest(json(object)) }
}
networkResult["messages"] = [["type": "opened", "streamId": jobID, "kind": "browser"]]
expectRefusal { try network.validateResponse(json(networkResult)) }

var pair: [Int32] = [0, 0]
precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
defer {
  close(pair[0])
  close(pair[1])
}
try authenticatePeer(pair[0], identity: PeerIdentity(uid: getuid(), gid: getgid()))
expectRefusal {
  try authenticatePeer(pair[0], identity: PeerIdentity(uid: getuid() + 1, gid: getgid()))
}
let framed = try FramedSocket(pair[0], seconds: 5)
let other = try FramedSocket(pair[1], seconds: 5)
try other.writeFrame(run.bytes)
let received = try framed.readFrame()
precondition(received == run.bytes)

var generationProbeObject = nativeProbeObject
generationProbeObject["includeBootGeneration"] = true
let generationProbe = try ControlRequest(json(generationProbeObject))
precondition(generationProbe.bytes == nativeProbe.bytes)
expectRefusal {
  _ = try generationProbe.forwardResponse(json(nativeProbeReply), toClient: pair[1])
}
var forgedGeneration = nativeProbeReply
forgedGeneration["bootGeneration"] = workspaceID
expectRefusal {
  _ = try generationProbe.forwardResponse(
    json(forgedGeneration), toClient: pair[1], bootGeneration: jobID)
}
let generationDelivered = try generationProbe.forwardResponse(
  json(nativeProbeReply), toClient: pair[1], bootGeneration: jobID)
precondition(generationDelivered)
let generationReply = try privateJSONObject(framed.readFrame())
precondition(generationReply["bootGeneration"] as? String == jobID)
let notReady = try generationProbe.notReady()
let refusalDelivered = try generationProbe.forwardResponse(
  notReady, toClient: pair[1], bootGeneration: jobID)
precondition(refusalDelivered)
let generationRefusal = try framed.readFrame()
precondition(generationRefusal == notReady)
let nativeProbeBytes = try json(nativeProbeReply)
var disconnected: [Int32] = [0, 0]
precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &disconnected) == 0)
defer {
  close(disconnected[1])
}
let disconnectedDelivery = try generationProbe.forwardResponse(
  nativeProbeBytes, toClient: disconnected[1], bootGeneration: jobID
) { accepted in
  precondition(accepted)
  precondition(close(disconnected[0]) == 0)
}
precondition(!disconnectedDelivery)
expectRefusal {
  _ = try generationProbe.forwardResponse(
    nativeProbeBytes, toClient: disconnected[1], bootGeneration: jobID
  ) { _ in
    throw WorkerError.refused("Synthetic revoked boot custody.")
  }
}
let legacyDelivered = try nativeProbe.forwardResponse(
  nativeProbeBytes, toClient: pair[1], bootGeneration: jobID)
precondition(legacyDelivered)
let legacyReply = try FramedSocket(pair[0], seconds: 5).readFrame()
precondition(legacyReply == nativeProbeBytes)

var boundCloseObject = closeObject
boundCloseObject["expectedBootGeneration"] = jobID
let boundClose = try ControlRequest(json(boundCloseObject))
precondition(boundClose.expectedBootGeneration == jobID && boundClose.bytes == closing.bytes)
boundCloseObject["expectedBootGeneration"] = true
expectRefusal { _ = try ControlRequest(json(boundCloseObject)) }

var boundWriteObject = writeObject
boundWriteObject["expectedBootGeneration"] = jobID
let maximumBinaryChunk = Data(repeating: 255, count: chunkLimit).base64EncodedString()
boundWriteObject["data"] = maximumBinaryChunk
let boundWrite = try ControlRequest(
  JSONSerialization.data(withJSONObject: boundWriteObject, options: [.withoutEscapingSlashes]))
precondition(boundWrite.bytes.count <= frameLimit)
let forwardedWrite = try privateJSONObject(boundWrite.bytes)
precondition(forwardedWrite["data"] as? String == maximumBinaryChunk)
precondition(forwardedWrite["expectedBootGeneration"] == nil)

var excessive: [UInt8] = [0, 1, 128, 1]
precondition(write(pair[1], &excessive, excessive.count) == excessive.count)
expectRefusal { _ = try FramedSocket(pair[0], seconds: 5).readFrame() }
let expired = try FramedSocket(pair[0], seconds: 0)
expectRefusal { _ = try expired.readFrame() }
print(
  "Production media, descriptor attachment, peer identity, typed job settlement, and bounded framing tests passed."
)

var coldPair: [Int32] = [0, 0]
precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &coldPair) == 0)
let coldWorker = WorkerService(
  configuration: production, listener: coldPair[0], disk: rootFD,
  peer: PeerIdentity(uid: getuid(), gid: getgid()), console: console)
coldWorker.dispatch(run, client: coldPair[0])
let coldRefusal = try FramedSocket(coldPair[1], seconds: 1).readFrame()
try run.validateResponse(coldRefusal)
try require(
  try privateJSONObject(coldRefusal)["error"] as? String == "not-ready",
  "Cold control did not return not-ready.")
precondition(!coldWorker.finishing && coldWorker.starting)
close(coldPair[0])
close(coldPair[1])
print("Cold control refused without contacting or stopping the VM.")

var proofClock = ProofClockConsole()
proofClock.consume(Data("systemd-timesyncd[42]: Contacted time server\n".utf8))
proofClock.consume(Data(repeating: 120, count: 1025))
proofClock.consume(Data("systemd-timesyncd[42]: Initial synchronization to time server NTP.\n".utf8))
precondition(!proofClock.synchronized)
proofClock.consume(Data("[   10.721] systemd-timesyncd[42]: Initial clock synchron".utf8))
proofClock.consume(Data("ization to NTP.".utf8))
precondition(!proofClock.synchronized)
proofClock.consume(Data("\r\n".utf8))
precondition(proofClock.synchronized)

coldWorker.proofClockReady = { false }
coldWorker.probeBoot()
precondition(coldWorker.startup.generation == 0 && !coldWorker.finishing)
coldWorker.proofClockReady = nil

if CommandLine.arguments.count == 3 {
  coldWorker.vmStartPending = false
  if CommandLine.arguments[2] == "expired-startup" {
    coldWorker.startup = WorkerStartup(now: 0)
    coldWorker.probeBoot()
  } else if CommandLine.arguments[2] == "expired-proof" {
    let now = DispatchTime.now().uptimeNanoseconds
    let token = try coldWorker.startup.begin(now: now)
    coldWorker.acceptBoot(
      BootProof(result: .hello(jobID), observedAt: now - 2, expiresAt: now - 1), token: token)
  } else if CommandLine.arguments[2] == "kernel-panic" {
    DispatchQueue.main.async {
      let reader = try! coldWorker.makeConsoleReader()
      try! console.fileHandleForWriting.write(contentsOf: Data("""
        GROGU_WORKER_DEATH:oom-kill:9:ready:-
        GROGU_WORKER_CLOSE:boot-read:truncated-frame:refused

        """.utf8))
      reader.finish()
      DispatchQueue.main.async {
        precondition(!coldWorker.finishing, "Historical and relay diagnostics must not stop the VM.")
        let panicReader = try! coldWorker.makeConsoleReader()
        try! console.fileHandleForWriting.write(contentsOf: Data("""
          [   23.263] Kernel panic - not syncing: private detail
          [   23.264] Kernel panic - not syncing: duplicate

          """.utf8))
        panicReader.finish()
        DispatchQueue.main.async { fatalError("Kernel panic did not settle the stopped VM.") }
      }
    }
    dispatchMain()
  } else if CommandLine.arguments[2] == "root-check-failed" {
    let path = stage.appendingPathComponent("root-check-test.img").path
    let disk = open(path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    precondition(disk >= 0 && flock(disk, LOCK_EX | LOCK_NB) == 0)
    let original = Array("disposable disk bytes".utf8)
    precondition(write(disk, original, original.count) == original.count)
    try hostBoot.claim(disk)
    let filesystemWorker = WorkerService(
      configuration: production, listener: coldPair[0], disk: disk,
      peer: PeerIdentity(uid: getuid(), gid: getgid()), console: console,
      recordedDiskBoot: true)
    filesystemWorker.vmStartPending = false
    DispatchQueue.main.async {
      let reader = try! filesystemWorker.makeConsoleReader()
      try! console.fileHandleForWriting.write(contentsOf: Data("GROGU_ROOT_CHECK:ERROR_FS\n".utf8))
      reader.finish()
      DispatchQueue.main.async { fatalError("Terminal root check did not stop the VM.") }
    }
    withExtendedLifetime(filesystemWorker) { dispatchMain() }
  } else if CommandLine.arguments[2] == "root-check-blocked" {
    let disk = open(stage.appendingPathComponent("root-check-test.img").path, O_RDWR | O_NOFOLLOW)
    precondition(disk >= 0 && flock(disk, LOCK_EX | LOCK_NB) == 0)
    let filesystemBlocked = try WorkerDiskBoot.filesystemBlocked(disk)
    precondition(filesystemBlocked, "The root-check failure fence did not survive process exit.")
    let listener = socket(AF_UNIX, SOCK_STREAM, 0)
    let client = socket(AF_UNIX, SOCK_STREAM, 0)
    precondition(listener >= 0 && client >= 0 && fcntl(listener, F_SETFL, O_NONBLOCK) == 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let endpoint = Array("root-check.sock".utf8CString)
    precondition(chdir(stage.path) == 0)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: endpoint.map { UInt8(bitPattern: $0) }) }
    let addressSize = socklen_t(MemoryLayout<sockaddr_un>.size)
    withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        precondition(bind(listener, $0, addressSize) == 0 && listen(listener, 4) == 0)
        precondition(connect(client, $0, addressSize) == 0)
      }
    }
    let controls = WorkerControls(listener: listener, peer: PeerIdentity(uid: getuid(), gid: getgid()))
    controls.start(dispatch: controls.refuseFilesystem) { fatalError("Parked listener failed.") }
    DispatchQueue.global().async {
      let socket = try! FramedSocket(client, seconds: 5)
      try! socket.writeFrame(json(executeObject))
      let response = try! privateJSONObject(socket.readFrame())
      precondition(response["requestId"] as? String == run.requestId
        && response["error"] as? String == "filesystem-unavailable")
      let bytes = try! Data(contentsOf: stage.appendingPathComponent("root-check-test.img"))
      precondition(bytes == Data("disposable disk bytes".utf8))
      precondition(unlink("root-check.sock") == 0)
      exit(0)
    }
    withExtendedLifetime(controls) { dispatchMain() }
  }
  fatalError("Failed startup did not settle the stopped VM.")
}

// Boot clock and readiness contracts use explicit monotonic observations, not sleeps.
let observedClock = try HostClockSample.capture()
precondition(observedClock.unixNs > 0 && observedClock.monotonicNs > 0)
let epoch = 1_800_000_000_000_000_000
let clockSent = HostClockSample(unixNs: epoch, monotonicNs: 1_000_000_000)
let clockReceived = HostClockSample(unixNs: epoch + 100, monotonicNs: 1_000_000_100)
var startup = WorkerStartup(now: 0)
let helloToken = try startup.begin(now: 1)
let hello = try startup.exchange()
let helloReply: [String: Any] = [
  "version": bootVersion, "op": "hello", "bootId": startup.bootId, "guestBootId": jobID,
]
let helloSent = HostClockSample(unixNs: epoch, monotonicNs: 1_000_000)
let helloReceived = HostClockSample(unixNs: epoch + 100, monotonicNs: 1_000_100)
let identityProof = try hello.validate(json(helloReply), sent: helloSent, received: helloReceived)
try require(
  try startup.accept(identityProof, token: helloToken, now: 1_000_101),
  "Hello proof was not accepted.")
let clockToken = try startup.begin(now: 1_000_102)
let clockExchange = try startup.exchange()
let clockPacket = try clockExchange.request(clockSent)
try require(
  try privateJSONObject(clockPacket)["sampledUnixTimeNs"] as? Int == epoch,
  "Native clock packet changed its sample.")
expectRefusal { _ = try ControlRequest(clockPacket) }
let clockReply: [String: Any] = [
  "version": bootVersion, "op": "clock", "bootId": startup.bootId, "guestBootId": jobID,
  "sampledUnixTimeNs": epoch, "readbackUnixTimeNs": epoch + 50,
]
let clockProof = try clockExchange.validate(
  json(clockReply), sent: clockSent, received: clockReceived)
try require(
  try startup.accept(clockProof, token: clockToken, now: 1_000_000_101),
  "Clock proof was not accepted.")
expectRefusal { _ = try startup.accept(clockProof, token: clockToken, now: 1_000_000_102) }
for change in [
  ["sampledUnixTimeNs": epoch - 1], ["readbackUnixTimeNs": epoch - 1],
  ["readbackUnixTimeNs": epoch + 101], ["readbackUnixTimeNs": true],
  ["readbackUnixTimeNs": 1.5], ["guestBootId": workspaceID], ["bootId": requestID],
  ["clockCommand": "date"],
] as [[String: Any]] {
  let packet = clockReply.merging(change) { _, new in new }
  expectRefusal {
    _ = try clockExchange.validate(json(packet), sent: clockSent, received: clockReceived)
  }
}
let nativeStart = try ControlRequest(
  json([
    "version": workerVersion, "op": "native.start", "requestId": requestID,
    "workspaceId": workspaceID, "jobId": jobID,
  ]))
do {
  let outsideInterval = clockReply.merging(["readbackUnixTimeNs": epoch + 101]) { _, new in new }
  _ = try clockExchange.validate(json(outsideInterval), sent: clockSent, received: clockReceived)
  preconditionFailure("An out-of-interval clock was admitted.")
} catch {
  let termination = try nativeStart.nativeStartTermination(error, exitCode: 70)
  let failure = try privateJSONObject(termination)
  try require(
    failure["requestId"] as? String == requestID && failure["op"] as? String == "native.start"
      && failure["workspaceId"] as? String == workspaceID && failure["jobId"] as? String == jobID
      && failure["error"] as? String == "execution-failed"
      && (failure["termination"] as? [String: Any])?["exitCode"] as? Int == 70
      && (failure["termination"] as? [String: Any])?["errorClass"] as? String
        == "boot_clock_outside_interval",
    "Native start did not preserve its safe, request-bound termination facts.")
  expectRefusal { _ = try nativeStart.validateResponse(termination) }
}
var missingClock = clockReply
missingClock.removeValue(forKey: "readbackUnixTimeNs")
expectRefusal {
  _ = try clockExchange.validate(json(missingClock), sent: clockSent, received: clockReceived)
}
let duplicatedClock = Data(
  """
  {"version":"\(bootVersion)","op":"clock","bootId":"\(startup.bootId)","guestBootId":"\(jobID)","sampledUnixTimeNs":\(epoch),"readbackUnixTimeNs":\(epoch),"readbackUnixTimeNs":\(epoch)}
  """.utf8)
expectRefusal {
  _ = try clockExchange.validate(duplicatedClock, sent: clockSent, received: clockReceived)
}
let readySent = HostClockSample(unixNs: epoch + 20_000_000_000, monotonicNs: 21_000_000_000)
let readyReceived = HostClockSample(
  unixNs: epoch + 20_000_000_100, monotonicNs: 21_000_000_100)
let readyExchange = try startup.exchange()
var bootReadyReply: [String: Any] = [
  "version": bootVersion, "op": "ready", "bootId": startup.bootId, "guestBootId": jobID,
  "sampledUnixTimeNs": epoch, "readbackUnixTimeNs": epoch + 20_000_000_000,
  "control": false, "ready": false,
]
let pendingToken = try startup.begin(now: 20_000_000_000)
let pendingProof = try readyExchange.validate(
  json(bootReadyReply), sent: readySent, received: readyReceived)
let maintenance: [String: Any] = ["sequence": 1, "result": "ok", "freeBytes": 900 * 1024 * 1024]
let maintenanceReply = bootReadyReply.merging(
  ["ready": true, "maintenance": maintenance]) { _, new in new }
let observedMaintenance = try readyExchange.validate(
  json(maintenanceReply), sent: readySent, received: readyReceived).maintenance
precondition(observedMaintenance?.freeBytes == 900 * 1024 * 1024)
for status in [
  maintenance.merging(["result": "private text"]) { _, new in new },
  maintenance.merging(["freeBytes": true]) { _, new in new },
  maintenance.merging(["sequence": 0]) { _, new in new },
] {
  let badReply = maintenanceReply.merging(["maintenance": status]) { _, new in new }
  expectRefusal {
    _ = try readyExchange.validate(json(badReply), sent: readySent, received: readyReceived)
  }
}
let failedBootReply = bootReadyReply.merging(
  ["failure": ["phase": "image-import", "reason": "no-space"]]) { _, new in new }
for phase in ["root", "media", "layout", "containerd", "network", "dockerd"] {
  let reply = bootReadyReply.merging(
    ["failure": ["phase": phase, "reason": "refused"]]) { _, new in new }
  do {
    _ = try readyExchange.validate(json(reply), sent: readySent, received: readyReceived)
    fatalError("A failed guest was admitted.")
  } catch WorkerError.refused(let reason) {
    precondition(reason == "Guest initialization failed in \(phase) (refused).")
  }
}
do {
  _ = try readyExchange.validate(json(failedBootReply), sent: readySent, received: readyReceived)
  fatalError("A terminal failure was admitted.")
} catch WorkerError.refused(let reason) {
  precondition(reason == "Guest initialization failed in image-import (disk_full).")
}
for change in [
  ["ready": true], ["bootId": requestID], ["control": true],
  ["failure": ["phase": "private detail", "reason": "refused"]],
] as [[String: Any]] {
  do {
    _ = try readyExchange.validate(
      json(failedBootReply.merging(change) { _, new in new }), sent: readySent, received: readyReceived)
    fatalError("An invalid failure frame was admitted.")
  } catch WorkerError.refused(let reason) {
    precondition(reason != "Guest initialization failed in image-import (disk_full).")
  }
}
try require(
  try startup.accept(pendingProof, token: pendingToken, now: 21_000_000_101),
  "Cold readiness was not recorded.")
precondition(!startup.admitted)
startup.retire(pendingToken)
try require(
  !(try startup.accept(pendingProof, token: pendingToken, now: 21_000_000_102)),
  "Retired callback was admitted.")
expectRefusal { _ = try startup.exchange(control: true) }
bootReadyReply["ready"] = true
for change in [
  ["guestBootId": workspaceID], ["bootId": requestID], ["control": true], ["ready": 1],
  ["sampledUnixTimeNs": epoch - 1], ["readbackUnixTimeNs": epoch + 50],
] as [[String: Any]] {
  expectRefusal {
    _ = try readyExchange.validate(
      json(bootReadyReply.merging(change) { _, new in new }),
      sent: readySent, received: readyReceived)
  }
}
let admittedProof = try readyExchange.validate(
  json(bootReadyReply), sent: readySent, received: readyReceived)
let advancedWallSent = HostClockSample(
  unixNs: readySent.unixNs + 60_000_000_000, monotonicNs: readySent.monotonicNs)
let advancedWallReceived = HostClockSample(
  unixNs: readyReceived.unixNs + 60_000_000_000, monotonicNs: readyReceived.monotonicNs)
expectRefusal {
  _ = try readyExchange.validate(
    json(bootReadyReply), sent: advancedWallSent, received: advancedWallReceived)
}
expectRefusal {
  _ = try clockExchange.validate(
    json(clockReply), sent: clockSent,
    received: HostClockSample(
      unixNs: epoch + 5_000_000_000, monotonicNs: clockReceived.monotonicNs))
}
let admissionToken = try startup.begin(now: 599_000_000_000)
expectRefusal {
  _ = try startup.accept(admittedProof, token: admissionToken, now: 599_000_000_000)
}
let freshSent = HostClockSample(unixNs: epoch + 598_000_000_000, monotonicNs: 599_000_000_000)
let freshReceived = HostClockSample(
  unixNs: epoch + 598_000_000_100, monotonicNs: 599_000_000_100)
bootReadyReply["readbackUnixTimeNs"] = epoch + 598_000_000_000
let freshProof = try readyExchange.validate(
  json(bootReadyReply), sent: freshSent, received: freshReceived)
try require(
  try startup.accept(freshProof, token: admissionToken, now: 599_000_000_101),
  "Fresh readiness before deadline was not admitted.")
precondition(startup.admitted)
coldWorker.vmStartPending = false
precondition(coldWorker.starting)
coldWorker.startup = startup
precondition(coldWorker.startup.admitted && coldWorker.starting)
_ = try startup.exchange(control: true)

var resumed = startup
let resumeSent = HostClockSample(
  unixNs: freshSent.unixNs + 2_000_000_000, monotonicNs: freshSent.monotonicNs + 2_000_000_000)
let readyAfterResume = HostClockSample(
  unixNs: resumeSent.unixNs + 500_000_000, monotonicNs: resumeSent.monotonicNs + 500_000_000)
let resumeRead = HostClockSample(
  unixNs: readyAfterResume.unixNs + 100, monotonicNs: readyAfterResume.monotonicNs + 100)
for pause in [false, true] {
  // A host sleep also suspends host uptime; a VM-only pause does not.
  let slept = pause ? UInt64(0) : 2_000_000_000
  let sent = HostClockSample(
    unixNs: readyAfterResume.unixNs, monotonicNs: readyAfterResume.monotonicNs - slept)
  let received = HostClockSample(unixNs: resumeRead.unixNs, monotonicNs: resumeRead.monotonicNs - slept)
  let stale = bootReadyReply.merging(["readbackUnixTimeNs": freshSent.unixNs + 500_000_000]) { _, new in new }
  expectRefusal { _ = try readyExchange.validate(json(stale), sent: sent, received: received) }
}
precondition(resumed.refreshClock(now: resumeSent.monotonicNs) && !resumed.admitted)
expectRefusal { _ = try resumed.exchange(control: true) }
let resumedClock = try resumed.exchange()
let resumedClockAck = HostClockSample(unixNs: resumeSent.unixNs + 100, monotonicNs: resumeSent.monotonicNs + 100)
let resumedClockProof = try resumedClock.validate(
  json(clockReply.merging(
    ["sampledUnixTimeNs": resumeSent.unixNs, "readbackUnixTimeNs": resumeSent.unixNs + 50]
  ) { _, new in new }), sent: resumeSent, received: resumedClockAck)
let resumedClockToken = try resumed.begin(now: resumeSent.monotonicNs)
try require(
  try resumed.accept(resumedClockProof, token: resumedClockToken, now: resumedClockAck.monotonicNs),
  "The resumed clock proof was not accepted.")
let resumedReady = try resumed.exchange()
let resumedReadyReply = bootReadyReply.merging(
  ["sampledUnixTimeNs": resumeSent.unixNs, "readbackUnixTimeNs": readyAfterResume.unixNs]
) { _, new in new }
let resumedReadyProof = try resumedReady.validate(json(resumedReadyReply), sent: readyAfterResume, received: resumeRead)
let resumedReadyToken = try resumed.begin(now: readyAfterResume.monotonicNs)
try require(
  try resumed.accept(resumedReadyProof, token: resumedReadyToken, now: resumeRead.monotonicNs),
  "The unchanged readiness guard did not admit the refreshed guest.")
precondition(resumed.admitted && resumed.bootId == startup.bootId)
precondition(resumed.refreshClock(now: resumeRead.monotonicNs) && !resumed.admitted)

var unqualifiedPair: [Int32] = [0, 0]
precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &unqualifiedPair) == 0)
let proofStart = try ControlRequest(
  json([
    "version": workerVersion, "op": "orchestration.start", "requestId": requestID,
    "workspaceId": workspaceID, "jobId": jobID,
  ]))
coldWorker.dispatch(proofStart, client: unqualifiedPair[0])
let unqualifiedRefusal = try FramedSocket(unqualifiedPair[1], seconds: 1).readFrame()
try require(unqualifiedRefusal == proofStart.notReady() && !coldWorker.finishing,
  "An ordinary ready reply enabled orchestration.")
close(unqualifiedPair[0])
close(unqualifiedPair[1])
var expiredStartup = WorkerStartup(now: 0)
expectRefusal { _ = try expiredStartup.begin(now: 600_000_000_000) }
expiredStartup.close()
expectRefusal { _ = try expiredStartup.exchange() }
startup.close()
try require(
  !(try startup.accept(admittedProof, token: admissionToken, now: 599_999_999_999)),
  "Closed startup admitted a callback.")
precondition(!startup.admitted)
let rebooted = WorkerStartup(now: 0)
precondition(rebooted.bootId != startup.bootId)
print("Live clock binding, measured skew, cold/ready/deadline and stale boot proofs passed.")

let sharingNames: [gid_t: String] = [701: "com.apple.sharepoint.group.1", 80: "admin"]
let noDirectMembers: (gid_t) -> [String] = { _ in [] }
try admitWorkerGroups(
  [498, 12, 61, 701, 100], primary: 498, groupName: { sharingNames[$0] },
  directMembers: noDirectMembers)
try admitWorkerGroups([498], primary: 498, groupName: { _ in nil }, directMembers: noDirectMembers)
expectRefusal {
  try admitWorkerGroups([498, 12], primary: 550, groupName: { _ in nil }, directMembers: noDirectMembers)
}
for extra: gid_t in [0, 20, 80, 550] {
  expectRefusal {
    try admitWorkerGroups(
      [498, 12, extra], primary: 498, groupName: { sharingNames[$0] },
      directMembers: noDirectMembers)
  }
}
expectRefusal {
  try admitWorkerGroups(
    [498, 701], primary: 498, groupName: { sharingNames[$0] },
    directMembers: { $0 == 701 ? ["groguMemberWorker"] : [] })
}
print("Worker group admission accepts implicit macOS groups and refuses granted groups.")

// The networkless guest clock free-runs; admit bounded drift after ten minutes.
let laterSent = HostClockSample(unixNs: epoch + 600_000_000_000, monotonicNs: 601_000_000_000)
let laterReceived = HostClockSample(
  unixNs: epoch + 600_000_000_100, monotonicNs: 601_000_000_100)
for offset in [50_000_000, -50_000_000] {
  bootReadyReply["readbackUnixTimeNs"] = epoch + 600_000_000_000 + offset
  _ = try readyExchange.validate(json(bootReadyReply), sent: laterSent, received: laterReceived)
}
for offset in [80_000_000, -80_000_000] {
  bootReadyReply["readbackUnixTimeNs"] = epoch + 600_000_000_000 + offset
  expectRefusal {
    _ = try readyExchange.validate(json(bootReadyReply), sent: laterSent, received: laterReceived)
  }
}
print("Bounded guest clock drift proofs passed.")

final class TerminalStopProbe: VMOwner {
  var settled = false

  override func settle() { settled = true }
}

for failed in [false, true] {
  let owner = TerminalStopProbe(configuration: production)
  owner.finish(code: 69, message: "Fixture recovery", graceful: true, stopFailurePolicy: .recoverGuest)
  precondition(!owner.settled, "The owner must keep custody before a terminal VM event.")
  if failed {
    owner.virtualMachine(owner.vm, didStopWithError: POSIXError(.EIO))
  } else {
    owner.guestDidStop(owner.vm)
  }
  precondition(owner.settled && !owner.guestShutdownCompleted,
    "A terminal VM event without an acknowledged request must release custody without a clean receipt.")
}
print("Terminal VM events release custody without an unearned clean receipt.")

let generationMismatch = "GROGU_WORKER_CLOSE:ready:generation-mismatch:refused\n"
let generationExpired = "GROGU_WORKER_CLOSE:ready:cold-start-deadline:refused\n"
let coldGenerationWorker = WorkerService(
  configuration: production, listener: coldPair[0], disk: rootFD,
  peer: PeerIdentity(uid: getuid(), gid: getgid()), console: console)
coldWorker.vmStartPending = true
DispatchQueue.main.async {
  let reader = try! coldGenerationWorker.makeConsoleReader()
  try! console.fileHandleForWriting.write(contentsOf: Data((generationMismatch + generationExpired).utf8))
  reader.finish()
  DispatchQueue.main.async {
    precondition(!coldGenerationWorker.finishing, "Initial startup must keep its own deadline.")
    let admittedReader = try! coldWorker.makeConsoleReader()
    try! console.fileHandleForWriting.write(contentsOf: Data(
      ("GROGU_WORKER_DEATH:exit:1:reply:-\n" + generationExpired + generationMismatch).utf8))
    admittedReader.finish()
    DispatchQueue.main.async {
      precondition(!coldWorker.finishing, "A deadline without an earlier generation mismatch must not retire the VM.")
      let fencedWorker = WorkerService(
        configuration: production, listener: coldPair[0], disk: rootFD,
        peer: PeerIdentity(uid: getuid(), gid: getgid()), console: console)
      fencedWorker.startup = coldWorker.startup
      let fencedReader = try! fencedWorker.makeConsoleReader()
      try! console.fileHandleForWriting.write(contentsOf: Data(
        "GROGU_WORKER_CLOSE:ready:engine-job-cleanup:refused\n".utf8))
      fencedReader.finish()
      DispatchQueue.main.async {
      precondition(fencedWorker.finishing && fencedWorker.message.contains("engine-job-cleanup")
        && fencedWorker.message.contains("restart on demand"),
        "A fenced guest engine must retire the admitted worker so it restarts by itself.")
      let expiredReader = try! coldWorker.makeConsoleReader()
      try! console.fileHandleForWriting.write(contentsOf: Data(
        (String(repeating: generationMismatch, count: 16) + generationExpired).utf8))
      expiredReader.finish()
      DispatchQueue.main.async {
        precondition(coldWorker.finishing && coldWorker.message.contains("Guest service generation"),
          "A replaced guest that missed its deadline must retire even when diagnostic logging is rate-limited.")
        let panicReader = try! coldWorker.makeConsoleReader()
        try! console.fileHandleForWriting.write(contentsOf: Data(
          "[   23.263] Kernel panic - not syncing: private detail\n".utf8))
        panicReader.finish()
        DispatchQueue.main.async {
          precondition(coldWorker.message.contains("Guest kernel panic"),
            "A confirmed panic must supersede the automatic generation shutdown.")
          print("Expired replacement generation retires the admitted worker; a panic supersedes recovery.")
          exit(0)
        }
      }
      }
    }
  }
}
dispatchMain()
