import Foundation

struct PrivateJSONDepthError: LocalizedError {
  let path: String
  var errorDescription: String? { "Request too deeply nested at \(path)." }
}

func privateJSONObject(_ data: Data, maximum: Int = frameLimit) throws -> [String: Any] {
  guard data.count <= maximum,
    String(data: data, encoding: .utf8) != nil, !data.contains(0),
    let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
  else { throw WorkerError.refused("Invalid bounded private JSON object.") }

  // Foundation accepts repeated object keys. Scan the already-valid JSON tokens
  // so native and guest admission reject the same ambiguity, including escaped keys.
  let bytes = [UInt8](data)
  var containers: [(keys: Set<String>?, childIndex: Int)] = []
  var index = 0
  while index < bytes.count {
    switch bytes[index] {
    case 0x7b, 0x5b:
      if containers.count == 16 {
        // Use ordinals, never request-controlled property names, in diagnostics.
        let path = "$" + containers.map { container in
          "\(container.keys == nil ? "" : ".field")[\(container.childIndex)]"
        }.joined()
        throw PrivateJSONDepthError(path: path)
      }
      containers.append((bytes[index] == 0x7b ? Set<String>() : nil, 0))
      index += 1
    case 0x7d, 0x5d, 0x2c:
      guard !containers.isEmpty else { throw WorkerError.refused("Invalid private JSON container.") }
      if bytes[index] == 0x2c {
        containers[containers.count - 1].childIndex += 1
      } else {
        containers.removeLast()
      }
      index += 1
    case 0x22:
      let start = index
      index += 1
      while index < bytes.count && bytes[index] != 0x22 {
        index += bytes[index] == 0x5c ? 2 : 1
      }
      try require(index < bytes.count, "Invalid private JSON string.")
      index += 1
      var next = index
      while next < bytes.count && [UInt8(0x20), 0x09, 0x0a, 0x0d].contains(bytes[next]) {
        next += 1
      }
      if next < bytes.count && bytes[next] == 0x3a {
        guard !containers.isEmpty, var keys = containers[containers.count - 1].keys,
          let key = try JSONSerialization.jsonObject(
            with: Data(bytes[start..<index]), options: [.fragmentsAllowed]) as? String
        else { throw WorkerError.refused("Invalid private JSON key.") }
        try require(keys.insert(key).inserted, "Repeated private JSON keys are not admitted.")
        containers[containers.count - 1].keys = keys
      }
    default: index += 1
    }
  }
  return object
}
