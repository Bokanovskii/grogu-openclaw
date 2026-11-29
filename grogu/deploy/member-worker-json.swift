import Foundation

func privateJSONObject(_ data: Data) throws -> [String: Any] {
  guard data.count <= frameLimit,
    let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
  else { throw WorkerError.refused("Invalid bounded private JSON object.") }

  // Foundation accepts repeated object keys. Scan the already-valid JSON tokens
  // so native and guest admission reject the same ambiguity, including escaped keys.
  let bytes = [UInt8](data)
  var objects: [Set<String>?] = []
  var index = 0
  while index < bytes.count {
    switch bytes[index] {
    case 0x7b:
      objects.append(Set<String>())
      index += 1
    case 0x5b:
      objects.append(nil)
      index += 1
    case 0x7d, 0x5d:
      objects.removeLast()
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
        guard !objects.isEmpty, var keys = objects[objects.count - 1],
          let key = try JSONSerialization.jsonObject(
            with: Data(bytes[start..<index]), options: [.fragmentsAllowed]) as? String
        else { throw WorkerError.refused("Invalid private JSON key.") }
        try require(keys.insert(key).inserted, "Repeated private JSON keys are not admitted.")
        objects[objects.count - 1] = keys
      }
    default: index += 1
    }
    try require(objects.count <= 16, "Private JSON exceeds its nesting bound.")
  }
  return object
}
