import Darwin
import Foundation

@main
struct PersonalReaderEntry {
  static func main() {
    do {
      try launchPersonalReader()
    } catch {
      FileHandle.standardError.write(Data("Personal reader launch refused.\n".utf8))
      exit(78)
    }
  }
}
