import Foundation
import InlineKit

/// Messages picked in a chat, to copy, forward or delete together.
///
/// The iOS list unloads rows far from the reader, so every pick keeps its message: scrolling away
/// never drops one. Only a delete does.
public struct PickedMessages {
  private var picks: [Int64: FullMessage] = [:]

  public init() {}

  public var count: Int { picks.count }
  public var isEmpty: Bool { picks.isEmpty }

  /// In chat order.
  public var messages: [FullMessage] {
    picks.values.sorted { $0.message.messageId < $1.message.messageId }
  }

  /// A sent message with content of its own, as on macOS.
  public static func canPick(_ message: Message) -> Bool {
    message.messageId > 0 && !message.isServiceMessage && !message.isSubthreadPlacement
      && (message.status == nil || message.status == .sent)
  }

  public func contains(_ items: [FullMessage]) -> Bool {
    !items.isEmpty && items.allSatisfy { picks[$0.id] != nil }
  }

  /// Picks one row's messages, or drops them when all are picked: an album goes whole.
  public mutating func toggle(_ items: [FullMessage]) {
    if contains(items) {
      for item in items { picks[item.id] = nil }
    } else {
      for item in items { picks[item.id] = item }
    }
  }

  /// Takes the messages the list holds now, oldest first. Picks get their current content, and one
  /// missing from between them was deleted. One outside them is only unloaded, unless the list
  /// reaches that end of the chat.
  public mutating func update(loaded: [FullMessage], reachesOldest: Bool, reachesNewest: Bool) {
    guard !picks.isEmpty else { return }
    let current = Dictionary(loaded.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
    let ids = loaded.lazy.map(\.message.messageId).filter { $0 > 0 }
    guard let oldest = ids.min(), let newest = ids.max() else {
      if reachesOldest, reachesNewest { picks = [:] }
      return
    }
    for (id, pick) in picks {
      if let message = current[id] {
        picks[id] = message
        continue
      }
      let messageId = pick.message.messageId
      let isUnloaded = (messageId < oldest && !reachesOldest) || (messageId > newest && !reachesNewest)
      if !isUnloaded { picks[id] = nil }
    }
  }
}
