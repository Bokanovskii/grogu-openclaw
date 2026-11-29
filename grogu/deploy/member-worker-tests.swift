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
print("Native device refusal and fragmented/invalid/truncated frame tests passed.")
