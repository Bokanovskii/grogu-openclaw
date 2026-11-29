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
