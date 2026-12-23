@testable import InlineKit
import Testing

/// The unread rules on their own. The property at the end is the one that matters: whatever happens, in
/// whatever order, a count is either exactly the unread messages of the chat as far as this device has
/// applied it, or marked as needing the server's.
@Suite("Unread state")
struct UnreadStateTests {
  private func state(
    readThrough: Int64 = 20, server: Int64 = 20, count: Int = 0, isMarked: Bool = false
  ) -> UnreadState {
    UnreadState(readThrough: readThrough, serverReadThrough: server, count: count, isMarked: isMarked)
  }

  // MARK: - Messages

  @Test("a message counts only after the read cursor")
  func appliedMessage() {
    var unread = state(count: 1)
    unread.messageApplied(id: 20)
    #expect(unread.count == 1)
    unread.messageApplied(id: 21)
    #expect(unread.count == 2)
  }

  @Test("removing stored messages lowers the count without asking the server")
  func removedStoredMessages() {
    var unread = state(count: 5)
    unread.messagesRemoved(2, ofStored: 0, othersMayBeGone: false)
    #expect(unread == state(count: 3))
  }

  @Test("removing messages that are not stored here asks only when some unread ones are missing here")
  func removedUnknownMessages() {
    var complete = state(count: 3)
    complete.messagesRemoved(1, ofStored: 3, othersMayBeGone: true)
    #expect(complete == state(count: 2))

    var incomplete = state(count: 5)
    incomplete.messagesRemoved(1, ofStored: 3, othersMayBeGone: true)
    #expect(incomplete.count == 4)
    #expect(incomplete.needsServerCount)
  }

  @Test("the count never goes below zero")
  func neverNegative() {
    var unread = state(count: 1)
    unread.messagesRemoved(4, ofStored: 4, othersMayBeGone: false)
    #expect(unread.count == 0)
    #expect(state(count: -3).count == 0)
  }

  // MARK: - Reading here

  @Test("reading here lowers the count by what it passes, clears the mark and leaves the push pending")
  func readHere() {
    var unread = state(count: 5, isMarked: true)
    let result = unread.readHere(through: 23, passing: 3, lastMessageID: 25)
    #expect(result)
    #expect(unread == state(readThrough: 23, count: 2))
  }

  @Test("reading through the last message reads everything, stored here or not")
  func readHereToTheLastMessage() {
    var unread = state(count: 9)
    let result = unread.readHere(through: 25, passing: 2, lastMessageID: 25)
    #expect(result)
    #expect(unread == state(readThrough: 25))
  }

  @Test("reading what was read already changes nothing", arguments: [Int64(3), 20])
  func readHereAgain(id: Int64) {
    var unread = state(count: 2, isMarked: true)
    let result = unread.readHere(through: id, passing: 1, lastMessageID: 25)
    #expect(!result)
    #expect(unread == state(count: 2, isMarked: true))
  }

  @Test("reading to the end moves the cursor, or only clears the count when it is there already")
  func readToEndHere() {
    var behind = state(count: 4)
    let first = behind.readToEndHere(lastMessageID: 25) == .advanced(throughId: 25)
    #expect(first)
    #expect(behind == state(readThrough: 25))

    var marked = state(isMarked: true)
    let second = marked.readToEndHere(lastMessageID: 20)
    #expect(second == .clearedMark)
    #expect(marked == state())

    var unknownEnd = state(count: 4)
    let third = unknownEnd.readToEndHere(lastMessageID: nil)
    #expect(third == .clearedMark)
    #expect(unknownEnd == state())

    var read = state()
    let fourth = read.readToEndHere(lastMessageID: 20)
    #expect(fourth == .unchanged)
  }

  // MARK: - The server

  @Test("a read elsewhere counts what is left here when nothing is missing here")
  func readElsewhereFromStoredRows() {
    // The server's count already holds a message that is still on its way here.
    var unread = state(count: 3, isMarked: true)
    let result = unread.readElsewhere(through: 22, serverCount: 2, stored: .init(before: 3, after: 1), lastMessageID: 23)
    #expect(result)
    #expect(unread == state(readThrough: 22, server: 22, count: 1))
  }

  @Test("a read elsewhere takes the server's count and asks for a newer one when messages are missing here")
  func readElsewhereAcrossAGap() {
    var unread = state(count: 9)
    let result = unread.readElsewhere(through: 22, serverCount: 6, stored: .init(before: 3, after: 1), lastMessageID: 40)
    #expect(result)
    #expect(unread.readThrough == 22)
    #expect(unread.count == 6)
    #expect(unread.needsServerCount)
  }

  @Test("a read elsewhere through the last message known here leaves nothing unread here")
  func readElsewhereToTheLastMessage() {
    var unread = state(count: 9)
    let result = unread.readElsewhere(through: 40, serverCount: 1, stored: .init(before: 3, after: 0), lastMessageID: 40)
    #expect(result)
    #expect(unread == state(readThrough: 40, server: 40))
  }

  @Test("a chat with nothing applied here takes the server's count as it is")
  func readElsewhereInAnUnknownChat() {
    var unread = state(readThrough: 0, server: 0)
    let result = unread.readElsewhere(through: 22, serverCount: 6, stored: nil, lastMessageID: nil)
    #expect(result)
    #expect(unread == state(readThrough: 22, server: 22, count: 6))
  }

  @Test("an older read elsewhere is confirmed but changes nothing here")
  func olderReadElsewhere() {
    var unread = state(readThrough: 30, server: 20, count: 2, isMarked: true)
    let result = unread.readElsewhere(through: 25, serverCount: 7, stored: .init(before: 2, after: 2), lastMessageID: 32)
    #expect(!result)
    #expect(unread == state(readThrough: 30, server: 25, count: 2, isMarked: true))
  }

  @Test("the server's count applies only at the same read cursor", arguments: [Int64(19), 20, 21])
  func serverCount(cursor: Int64) {
    var unread = state(count: 2)
    let result = unread.serverCounted(7, readThrough: cursor) == (cursor == 20)
    #expect(result)
    #expect(unread.count == (cursor == 20 ? 7 : 2))
  }

  @Test("the server's count settles an open question")
  func serverCountSettles() {
    var unread = state(count: 5)
    unread.messagesRemoved(0, ofStored: 1, othersMayBeGone: true)
    #expect(unread.needsServerCount)
    let result = unread.serverCounted(4, readThrough: 20)
    #expect(result)
    #expect(unread == state(count: 4))
  }

  // MARK: - Property

  /// Plays random events against a device that stores only some of the chat, and compares the count with
  /// a plain count of the messages it has applied.
  @Test("the count is the truth or asks for it, after any events", arguments: 1 ... 400)
  func countIsTrueOrAsks(seed: Int) {
    var rng = SplitMix64(seed: 0xC0DE_0000 &+ UInt64(seed))
    var device = UnreadDevice(history: rng.int(0 ... 8), storesFrom: rng.int(1 ... 9))
    for step in 0 ..< 60 {
      let event = device.playRandomEvent(&rng)
      if device.unread.needsServerCount {
        // The answer is taken at the point this device has applied, as `getChat` is when it is admitted.
        let result = device.unread.serverCounted(device.trueCount, readThrough: device.unread.readThrough)
        #expect(result)
      }
      guard device.unread.count == device.trueCount else {
        Issue.record("seed \(seed) step \(step) \(event): counted \(device.unread.count), true \(device.trueCount)")
        return
      }
    }
  }
}

/// A chat with some messages this device applied and stores, some it applied and does not store, and some
/// the server has and this device has not heard of yet.
private struct UnreadDevice {
  var unread = UnreadState()
  private var applied = Set<Int64>()
  private var stored = Set<Int64>()
  private var onTheWay: [Int64] = []
  private var nextID: Int64 = 1

  /// - Parameter storesFrom: older messages came with the chat's count but without their rows.
  init(history: Int, storesFrom: Int) {
    for _ in 0 ..< history {
      applied.insert(nextID)
      if nextID >= storesFrom { stored.insert(nextID) }
      nextID += 1
    }
    unread = UnreadState(count: history)
  }

  var trueCount: Int { applied.count { $0 > unread.readThrough } }
  private var lastID: Int64? { applied.max() }

  private func storedUnread(after id: Int64) -> Int { stored.count { $0 > id } }

  mutating func playRandomEvent(_ rng: inout SplitMix64) -> String {
    switch rng.int(0 ... 9) {
      case 0 ... 2:
        onTheWay.append(nextID)
        nextID += 1
        return "sent"
      case 3 ... 5:
        guard !onTheWay.isEmpty else { return "nothing on its way" }
        let id = onTheWay.removeFirst()
        applied.insert(id)
        stored.insert(id)
        unread.messageApplied(id: id)
        return "applied \(id)"
      case 6:
        guard let id = rng.pick(applied) else { return "nothing to delete" }
        let isStored = stored.contains(id)
        let storedBefore = storedUnread(after: unread.readThrough)
        applied.remove(id)
        stored.remove(id)
        guard id > unread.readThrough else { return "deleted read \(id)" }
        unread.messagesRemoved(isStored ? 1 : 0, ofStored: storedBefore, othersMayBeGone: !isStored)
        return "deleted \(id) stored \(isStored)"
      case 7:
        // Reads made here stay inside history that is stored without holes, or go to the end.
        guard let id = rng.pick(stored.filter { $0 > unread.readThrough }) else { return "all read" }
        guard storedUnread(after: unread.readThrough) == unread.count else {
          _ = unread.readToEndHere(lastMessageID: lastID)
          return "read to the end"
        }
        let passed = stored.count { $0 > unread.readThrough && $0 <= id }
        _ = unread.readHere(through: id, passing: passed, lastMessageID: lastID)
        return "read here through \(id)"
      case 8:
        // The other device can be ahead of this one.
        guard let id = rng.pick(applied.union(onTheWay)) else { return "nothing to read" }
        let onServer = applied.union(onTheWay).count { $0 > id }
        let facts = UnreadState.StoredUnread(
          before: storedUnread(after: unread.readThrough), after: storedUnread(after: max(id, unread.readThrough))
        )
        _ = unread.readElsewhere(through: id, serverCount: onServer, stored: facts, lastMessageID: lastID)
        return "read elsewhere through \(id)"
      default:
        // A dialog taken now is ahead of this device while messages are on their way, and is not admitted.
        guard onTheWay.isEmpty else { return "dialog ahead" }
        _ = unread.serverCounted(trueCount, readThrough: unread.readThrough)
        return "dialog"
    }
  }
}

private extension SplitMix64 {
  /// Sorted first, so a seed replays: a set's own order changes between runs.
  mutating func pick(_ ids: Set<Int64>) -> Int64? {
    ids.isEmpty ? nil : ids.sorted()[int(0 ... ids.count - 1)]
  }
}
