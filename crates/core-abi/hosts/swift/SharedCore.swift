import CInlineCore
import Foundation

/// The shared client core, from Swift. It is only logic: the host does what each step's outputs say.
/// Give each account its own, and use it from one isolation.
final class SharedCore {
  struct Failure: Error {
    var message: String
    /// The core is gone. Open another from the store.
    var isBroken: Bool
  }

  private let core: OpaquePointer

  /// `start` holds the settings, a random seed, the time now, and what the account's store has.
  init(start: Data) throws {
    precondition(inline_core_abi_version() == 1)
    core = start.withBytes { inline_core_open($0, $1) }
    _ = try output()
  }

  deinit {
    inline_core_close(core)
  }

  /// Does `{"at": 1200, "do": ["Heard", 1]}` and gives what it asks for.
  func step(_ step: Data) throws -> [String: Any] {
    let bytes = stepBytes(step)
    let answer = try JSONSerialization.jsonObject(with: Data(bytes)) as? [String: Any] ?? [:]
    if let message = answer["error"] as? String {
      throw Failure(message: message, isBroken: answer["broken"] != nil)
    }
    return answer
  }

  /// The answer as it is, which is valid until the next step.
  func stepBytes(_ step: Data) -> UnsafeRawBufferPointer {
    step.withBytes { inline_core_step(core, $0, $1) }
    return UnsafeRawBufferPointer(start: inline_core_output(core), count: inline_core_output_len(core))
  }

  private func output() throws -> [String: Any] {
    let bytes = UnsafeRawBufferPointer(start: inline_core_output(core), count: inline_core_output_len(core))
    let answer = try JSONSerialization.jsonObject(with: Data(bytes)) as? [String: Any] ?? [:]
    if let message = answer["error"] as? String { throw Failure(message: message, isBroken: true) }
    return answer
  }
}

private extension Data {
  func withBytes<T>(_ body: (UnsafePointer<UInt8>?, Int) -> T) -> T {
    withUnsafeBytes { body($0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
  }
}
