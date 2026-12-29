import Darwin
import Foundation
import Virtualization

struct HostPreflight: Encodable {
    let stage = "host-prerequisites-only"
    let featureReady = false
    let architecture = "arm64"
    let operatingSystem: String
    let logicalProcessors: Int
    let physicalMemoryBytes: UInt64
    let availableDiskBytes: Int64
    let virtualizationSupported: Bool
    let proposedCPUCount = 2
    let proposedMemoryBytes: UInt64 = 2 * 1024 * 1024 * 1024
    let proposedDiskBytes: Int64 = 64 * 1024 * 1024 * 1024
}

enum PreflightError: Error, LocalizedError {
    case refused(String)

    var errorDescription: String? {
        switch self {
        case .refused(let message): return message
        }
    }
}

func inspectHost() throws -> HostPreflight {
    #if !arch(arm64)
        throw PreflightError.refused("The member worker requires a native arm64 macOS host.")
    #endif
    guard VZVirtualMachine.isSupported else {
        throw PreflightError.refused("Apple Virtualization is unavailable. Do not substitute host execution.")
    }
    let cpuCount = 2
    let memoryBytes: UInt64 = 2 * 1024 * 1024 * 1024
    guard cpuCount >= VZVirtualMachineConfiguration.minimumAllowedCPUCount,
        cpuCount <= VZVirtualMachineConfiguration.maximumAllowedCPUCount,
        memoryBytes >= VZVirtualMachineConfiguration.minimumAllowedMemorySize,
        memoryBytes <= VZVirtualMachineConfiguration.maximumAllowedMemorySize
    else {
        throw PreflightError.refused("Apple Virtualization does not support the approved VM limits.")
    }
    let capacity = try URL(fileURLWithPath: "/").resourceValues(
        forKeys: [.volumeAvailableCapacityKey]
    )
    guard let available = capacity.volumeAvailableCapacity else {
        throw PreflightError.refused("Host disk capacity is unavailable. Do not provision a worker.")
    }
    guard Int64(available) >= 65 * 1024 * 1024 * 1024 else {
        throw PreflightError.refused("The host lacks space to back the worker disk. Do not provision a worker.")
    }
    return HostPreflight(
        operatingSystem: ProcessInfo.processInfo.operatingSystemVersionString,
        logicalProcessors: ProcessInfo.processInfo.processorCount,
        physicalMemoryBytes: ProcessInfo.processInfo.physicalMemory,
        availableDiskBytes: Int64(available),
        virtualizationSupported: true
    )
}

guard CommandLine.arguments.count == 1 else {
    FileHandle.standardError.write(Data("Usage: member-worker-preflight (no arguments)\n".utf8))
    exit(64)
}

do {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let output = try encoder.encode(inspectHost())
    FileHandle.standardOutput.write(output)
    FileHandle.standardOutput.write(Data("\n".utf8))
} catch {
    FileHandle.standardError.write(
        Data("Member worker preflight refused: \(error.localizedDescription)\n".utf8)
    )
    exit(69)
}
