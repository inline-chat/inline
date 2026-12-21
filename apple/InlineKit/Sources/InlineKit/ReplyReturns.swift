import Foundation

/// The replies the reader jumped from, newest last: the scroll button goes back to them before it goes
/// to the newest messages.
public struct ReplyReturns: Sendable {
  private struct Entry {
    let messageId: Int64
    /// The reader has been above it, so passing it again means they are back.
    var hasLeftScreen = false
  }

  private static let limit = 32
  private var entries: [Entry] = []

  public init() {}

  public var isEmpty: Bool { entries.isEmpty }

  /// A reply was clicked and the list goes to the message it quotes, an older one.
  public mutating func jumped(from source: Int64, to target: Int64) {
    guard source > target else { return }
    entries.removeAll { $0.messageId == source }
    entries.append(Entry(messageId: source))
    if entries.count > Self.limit { entries.removeFirst() }
  }

  /// The list moved; `newestVisible` is the newest message on screen. Replies the reader has scrolled
  /// back down to are done with.
  public mutating func scrolled(newestVisible: Int64) {
    for index in entries.indices where newestVisible < entries[index].messageId {
      entries[index].hasLeftScreen = true
    }
    entries.removeAll { $0.hasLeftScreen && newestVisible >= $0.messageId }
  }

  /// Where to go back to now, if anywhere. A jump that left its reply on screen has nothing to go back to.
  public mutating func next(visible: Set<Int64>) -> Int64? {
    while let last = entries.popLast() {
      if !visible.contains(last.messageId) { return last.messageId }
    }
    return nil
  }

  public mutating func removeAll() {
    entries.removeAll()
  }
}
