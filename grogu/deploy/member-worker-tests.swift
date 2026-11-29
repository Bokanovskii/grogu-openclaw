import Darwin
import Foundation
import Virtualization

func expectRefusal(_ action: () throws -> Void) {
  do {
    try action()
    fatalError("An invalid configuration was accepted.")
  } catch {}
}

let stage = URL(fileURLWithPath: CommandLine.arguments[1])
let console = Pipe()
let configuration = try makeConfiguration(
  stage: stage, disk: stage.appendingPathComponent("root.img"), console: console)
try validateIsolation(configuration)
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

func controlCase(_ incoming: Data, expected: Bool) throws {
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
  DispatchQueue.global().async {
    var header = [UInt8](repeating: 0, count: 4)
    precondition(read(guest, &header, 4) == 4)
    let count = header.reduce(0) { ($0 << 8) | Int($1) }
    var body = [UInt8](repeating: 0, count: count)
    precondition(read(guest, &body, count) == count)
    precondition(String(bytes: body, encoding: .utf8) == "grogu-trusted-build-v1:bootstrap\n")
    incoming.withUnsafeBytes { bytes in
      precondition(write(guest, bytes.baseAddress, bytes.count) == bytes.count)
    }
    shutdown(guest, SHUT_RDWR)
    close(guest)
    completed.signal()
  }
  precondition(
    exchangeControl(fd: host, stage: directory, operation: "bootstrap", seconds: 5) == expected)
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
print("Native device refusal and fragmented/invalid/truncated frame tests passed.")

let production = try makeConfiguration(
  stage: stage, disk: stage.appendingPathComponent("root.img"), console: console, control: true)
try validateIsolation(production, control: true)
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

let jobID = "f126f4e5-c18d-4f0e-8e61-7a386b5e39c5"
let workspaceID = "a126f4e5-c18d-4f0e-8e61-7a386b5e39c5"
let requestID = "b126f4e5-c18d-4f0e-8e61-7a386b5e39c5"
func json(_ object: [String: Any]) throws -> Data {
  try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
}
let executeObject: [String: Any] = [
  "version": workerVersion, "op": "workspace.execute", "requestId": requestID,
  "workspaceId": workspaceID, "jobId": jobID, "language": "python", "path": "test.py",
]
let run = try ControlRequest(json(executeObject))
try run.validateResponse(
  json([
    "version": workerVersion, "op": "workspace.execute", "requestId": requestID,
    "workspaceId": workspaceID, "jobId": jobID, "accepted": true,
  ]))
for change in [
  ["jobId": "not-a-uuid"], ["language": "/bin/sh"],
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
var excessive: [UInt8] = [0, 1, 128, 1]
precondition(write(pair[1], &excessive, excessive.count) == excessive.count)
expectRefusal { _ = try framed.readFrame() }
let expired = try FramedSocket(pair[0], seconds: 0)
expectRefusal { _ = try expired.readFrame() }
print(
  "Production media, descriptor attachment, peer identity, typed job settlement, and bounded framing tests passed."
)
