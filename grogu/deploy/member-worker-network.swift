import Foundation

let networkVersion = "member-network-private-v1"
let networkChunkLimit = 32 * 1024
let networkQueueLimit = 64 * 1024

// This is only the typed bridge. Protected policy and the guest own credits,
// grants, queues, and destinations. No packet invokes a native network operation.
func validateNetworkMessages(_ value: Any?, host: Bool, maximum: Int) throws {
  guard let messages = value as? [[String: Any]], messages.count <= maximum else {
    throw WorkerError.refused("Invalid bounded network message list.")
  }
  var dataBytes = 0
  for event in messages {
    guard let type = event["type"] as? String else {
      throw WorkerError.refused("Network event type is absent.")
    }
    var keys: Set<String> = ["type"]
    if type != "revoked" {
      keys.insert("streamId")
      try require(canonicalUUID(event["streamId"]), "Invalid network stream UUID.")
    }
    switch type {
    case "open.fetch":
      try require(!host, "Host cannot send a guest fetch request.")
      keys.formUnion(["recipeId", "method"])
      try boundedNetworkString(event["recipeId"], limit: 64)
      try require(
        (event["recipeId"] as? String)?.allSatisfy {
          "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-".contains($0)
        } == true, "Invalid fixed recipe identifier.")
      try require(
        ["GET", "HEAD"].contains(event["method"] as? String ?? ""), "Invalid fetch method.")
    case "open.browser":
      try require(!host, "Host cannot send a guest browser target.")
      keys.formUnion(["hostname", "port"])
      try boundedNetworkString(event["hostname"], limit: 253)
      let port = try boundedInteger(event["port"], maximum: 443)
      try require(port == 80 || port == 443, "Invalid browser port.")
    case "credit":
      keys.insert("bytes")
      _ = try boundedInteger(event["bytes"], maximum: networkQueueLimit, minimum: 1)
    case "data":
      keys.insert("base64")
      guard let text = event["base64"] as? String,
        text.utf8.count <= 4 * ((networkChunkLimit + 2) / 3),
        let bytes = Data(base64Encoded: text), !bytes.isEmpty, bytes.count <= networkChunkLimit,
        bytes.base64EncodedString() == text
      else { throw WorkerError.refused("Invalid bounded network data.") }
      dataBytes += bytes.count
    case "end", "cancel":
      try require(!host, "Host terminal events require outcome or revocation.")
    case "opened":
      try require(host, "Guest cannot open a host-policy stream.")
      keys.insert("kind")
      try require(
        ["fetch", "browser"].contains(event["kind"] as? String ?? ""), "Invalid stream kind.")
      if event["httpStatus"] != nil {
        keys.insert("httpStatus")
        _ = try boundedInteger(event["httpStatus"], maximum: 599, minimum: 100)
      }
      if let headers = event["headers"] as? [String: Any] {
        keys.insert("headers")
        try require(Set(headers.keys).isSubset(of: ["contentType"]), "Unexpected network headers.")
        if let contentType = headers["contentType"] {
          try boundedNetworkString(contentType, limit: 1024, allowEmpty: true)
        }
      }
    case "outcome":
      try require(host, "Guest cannot claim a host-policy outcome.")
      keys.formUnion(["status", "reason"])
      try require(
        [
          "complete", "policy_denied", "network_error", "http_error", "limit", "cancelled",
          "revoked",
        ]
        .contains(event["status"] as? String ?? ""), "Invalid network outcome.")
      try require(
        [
          "complete", "recipe_unknown", "invalid_request", "destination_blocked",
          "redirect_blocked",
          "grant_inactive", "budget_exceeded", "deadline", "upstream_failed", "stream_protocol",
          "transport_failed", "status_error",
        ].contains(event["reason"] as? String ?? ""),
        "Invalid network outcome reason.")
    case "revoked":
      try require(host, "Guest cannot mint host revocation.")
      keys.insert("reason")
      try require(
        [
          "stop", "member_removed", "job_complete", "expired", "turn_closed", "broker_restart",
          "transport_lost",
        ].contains(event["reason"] as? String ?? ""), "Invalid revocation reason.")
    default: throw WorkerError.refused("Unknown private network event.")
    }
    try require(Set(event.keys) == keys, "Unexpected private network fields.")
  }
  try require(dataBytes <= networkQueueLimit, "Network batch exceeds bounded channel bytes.")
}

func boundedNetworkString(_ value: Any?, limit: Int, allowEmpty: Bool = false) throws {
  try require(
    (value as? String).map({
      (allowEmpty || !$0.isEmpty) && $0.utf8.count <= limit && !$0.contains("\0")
    }) == true,
    "Invalid bounded network string.")
}
