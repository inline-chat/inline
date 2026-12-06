import Combine
import Foundation
import GRDB
import Testing

@testable import InlineKit

/// Live changes keep the window in timeline order: a message that arrives after newer ones lands
/// inside the window, and a send whose server date or ID puts it elsewhere moves there.
@Suite("Message timeline reorder")
struct MessageTimelineReorderTests {
  private static let base = Date(timeIntervalSince1970: 1_700_000_000)

  private static func at(_ seconds: TimeInterval) -> Date { base.addingTimeInterval(seconds) }

  // MARK: - Placement rules

  @Test("a message older than the newest rows goes inside the window, after the rows it follows")
  func placesLateMessageInside() {
    let window = [message(1, at: Self.at(0)), message(2, at: Self.at(10)), message(4, at: Self.at(30))]
    let late = message(3, at: Self.at(20))
    #expect(MessagesProgressiveViewModel.timelineInsertionIndex(for: late, in: window, reversed: false) == 2)
    #expect(
      MessagesProgressiveViewModel.timelineInsertionIndex(for: late, in: window.reversed(), reversed: true) == 1
    )
  }

  @Test("a live message goes at the newest end, and on the newer side of a row it ties with")
  func placesLiveMessageAtNewestEnd() {
    let window = [message(1, at: Self.at(0)), message(2, at: Self.at(10))]
    let live = message(3, at: Self.at(20))
    #expect(MessagesProgressiveViewModel.timelineInsertionIndex(for: live, in: window, reversed: false) == 2)
    #expect(MessagesProgressiveViewModel.timelineInsertionIndex(for: live, in: window.reversed(), reversed: true) == 0)

    // A local send in the same second as the newest row: no server ID orders them, so it stays newest.
    let send = message(-7, globalId: 1, at: Self.at(10))
    #expect(MessagesProgressiveViewModel.timelineInsertionIndex(for: send, in: window, reversed: false) == 2)
    #expect(MessagesProgressiveViewModel.timelineInsertionIndex(for: send, in: window.reversed(), reversed: true) == 0)
  }

  @Test("same second: server IDs order the rows")
  func serverIDsOrderSameSecond() {
    let window = [message(10, at: Self.at(5)), message(12, at: Self.at(5))]
    let between = message(11, at: Self.at(5))
    #expect(MessagesProgressiveViewModel.timelineInsertionIndex(for: between, in: window, reversed: false) == 1)
  }

  @Test("an update still in order stays; one out of order moves to its place")
  func replacingMovesOnlyWhenOutOfOrder() {
    let a = message(1, at: Self.at(0))
    let b = message(2, at: Self.at(10))
    let send = message(-5, globalId: 30, at: Self.at(40)) // local clock ahead of the server
    let c = message(3, at: Self.at(20))
    let window = [a, b, c, send]

    // The ack's server time is 15 s: between b and c.
    let acked = message(4, globalId: 30, at: Self.at(15))
    let moved = MessagesProgressiveViewModel.replacingInTimelineOrder(
      at: 3, with: acked, in: window, reversed: false
    )
    #expect(moved.messages.map(\.id) == [a.id, b.id, acked.id, c.id])
    #expect(moved.index == 2)
    #expect(moved.messages[2].message.messageId == 4)

    // A server time that keeps it newest leaves it where it is.
    let stays = message(4, globalId: 30, at: Self.at(25))
    let kept = MessagesProgressiveViewModel.replacingInTimelineOrder(at: 3, with: stays, in: window, reversed: false)
    #expect(kept.messages.map(\.id) == window.map(\.id))
    #expect(kept.index == 3)

    // Newest first: the same move.
    let reversedMove = MessagesProgressiveViewModel.replacingInTimelineOrder(
      at: 0, with: acked, in: window.reversed(), reversed: true
    )
    #expect(reversedMove.messages.map(\.id) == [c.id, acked.id, b.id, a.id])
    #expect(reversedMove.index == 1)
  }

  @Test("inserting a batch places each message and reports ascending indices once per id")
  func insertingBatch() {
    let window = [message(1, at: Self.at(0)), message(3, at: Self.at(20))]
    let late = message(2, at: Self.at(10))
    let live = message(4, at: Self.at(30))
    let result = MessagesProgressiveViewModel.insertingInTimelineOrder(
      [live, late, late], into: window, reversed: false
    )
    #expect(result.messages.map(\.message.messageId) == [1, 2, 3, 4])
    #expect(result.inserted == [1, 3])
  }

  // MARK: - View model

  @Test("a live add older than the newest row lands inside the window")
  @MainActor
  func viewModelInsertsLateAdd() throws {
    let peer = Peer.user(id: 9_101)
    let first = message(1, at: Self.at(0), peer: peer)
    let third = message(3, at: Self.at(20), peer: peer)
    let viewModel = makeViewModel(peer: peer, messages: [first, third])
    var changes: [MessagesProgressiveViewModel.MessagesChangeSet] = []
    viewModel.observe { changes.append($0) }

    let second = message(2, at: Self.at(10), peer: peer)
    MessagesPublisher.shared.publisher.send(.add(.init(messages: [second], peer: peer)))

    #expect(viewModel.messages.map(\.message.messageId) == [1, 2, 3])
    guard case let .added(added, indexSet)? = changes.last else {
      Issue.record("Expected an added change set")
      return
    }
    #expect(added.map(\.id) == [second.id])
    #expect(indexSet == [1])
    #expect(viewModel.messagesByID[second.id] != nil)
  }

  @Test("a live add lands at its place in a newest-first window")
  @MainActor
  func viewModelInsertsLateAddReversed() throws {
    let peer = Peer.user(id: 9_102)
    let first = message(1, at: Self.at(0), peer: peer)
    let third = message(3, at: Self.at(20), peer: peer)
    let viewModel = makeViewModel(peer: peer, messages: [third, first], reversed: true)
    var changes: [MessagesProgressiveViewModel.MessagesChangeSet] = []
    viewModel.observe { changes.append($0) }

    let second = message(2, at: Self.at(10), peer: peer)
    let fourth = message(4, at: Self.at(30), peer: peer)
    MessagesPublisher.shared.publisher.send(.add(.init(messages: [second, fourth], peer: peer)))

    #expect(viewModel.messages.map(\.message.messageId) == [4, 3, 2, 1])
    guard case let .added(added, indexSet)? = changes.last else {
      Issue.record("Expected an added change set")
      return
    }
    #expect(added.map(\.id) == [fourth.id, second.id])
    #expect(indexSet == [0, 2])
  }

  @Test("a send acknowledged with an earlier server time moves to its place")
  @MainActor
  func viewModelMovesAckedSend() throws {
    let peer = Peer.user(id: 9_103)
    let first = message(1, at: Self.at(0), peer: peer)
    let incoming = message(3, at: Self.at(20), peer: peer)
    // Sent from a clock 40 s ahead; the incoming message (server time 20 s) arrived while it was sending.
    let send = message(-11, globalId: 900, at: Self.at(55), peer: peer)
    let viewModel = makeViewModel(peer: peer, messages: [first, incoming, send])
    var changes: [MessagesProgressiveViewModel.MessagesChangeSet] = []
    viewModel.observe { changes.append($0) }

    let acked = message(2, globalId: 900, at: Self.at(15), peer: peer)
    MessagesPublisher.shared.publisher.send(.update(.init(message: acked, animated: true, peer: peer)))

    #expect(viewModel.messages.map(\.id) == [first.id, acked.id, incoming.id])
    #expect(viewModel.messagesByID[acked.id]?.message.messageId == 2)
    guard case let .updated(updated, indexSet, _)? = changes.last else {
      Issue.record("Expected an updated change set")
      return
    }
    #expect(updated.map(\.id) == [acked.id])
    #expect(indexSet == [1])
  }

  @Test("an edit leaves the row in place")
  @MainActor
  func viewModelKeepsEditInPlace() throws {
    let peer = Peer.user(id: 9_104)
    let rows = [message(1, at: Self.at(0), peer: peer), message(2, at: Self.at(10), peer: peer)]
    let viewModel = makeViewModel(peer: peer, messages: rows)
    var edited = rows[0]
    edited.message.text = "edited"
    MessagesPublisher.shared.publisher.send(.update(.init(message: edited, animated: true, peer: peer)))
    #expect(viewModel.messages.map(\.id) == rows.map(\.id))
    #expect(viewModel.messages[0].message.text == "edited")
  }

  @Test("the row feed reports an acknowledged send's move as a move, not a removal and an insertion")
  @MainActor
  func rowFeedReportsMove() throws {
    let peer = Peer.user(id: 9_105)
    let first = message(1, at: Self.at(0), peer: peer, fromId: 1)
    let incoming = message(3, at: Self.at(20), peer: peer, fromId: 1)
    let send = message(-12, globalId: 901, at: Self.at(55), peer: peer, fromId: 2)
    let viewModel = makeViewModel(peer: peer, messages: [first, incoming, send])
    viewModel.rowFeed.isPublishing = true
    var updates: [ChatRowUpdate] = []
    let subscription = viewModel.rowFeed.updates.sink { updates.append($0) }
    defer { subscription.cancel() }

    let acked = message(2, globalId: 901, at: Self.at(15), peer: peer, fromId: 2)
    MessagesPublisher.shared.publisher.send(.update(.init(message: acked, animated: true, peer: peer)))

    let update = try #require(updates.last)
    let messageRows = update.snapshot.rows.compactMap { row -> Int64? in
      if case let .message(id) = row.id { id } else { nil }
    }
    #expect(messageRows == [first.id, acked.id, incoming.id])
    #expect(update.diff.removals.isEmpty)
    #expect(update.diff.insertions.isEmpty)
    #expect(update.diff.moves.contains { $0.id == .message(acked.id) || $0.id == .message(incoming.id) })
    // The acknowledged row changed; the incoming one's place in its run did too.
    #expect(update.diff.updates.contains { $0.id == .message(acked.id) })
  }

  @Test("whatever order adds and acks arrive in, the window ends in timeline order", arguments: 0 ..< 40)
  @MainActor
  func convergesUnderArrivalOrder(seed: Int) throws {
    var random = SeededRandom(seed: UInt64(seed) &+ 1)
    let peer = Peer.user(id: 9_200 + Int64(seed))
    let reversed = seed.isMultiple(of: 2)
    let anchor = message(1, at: Self.at(0), peer: peer)
    let viewModel = makeViewModel(peer: peer, messages: [anchor], reversed: reversed)

    // Server messages 2...9 at 10 s apart; some of them are this device's sends, first shown with a local time
    // up to 60 s off the server's and a negative id, then acknowledged.
    var events: [MessagesPublisher.UpdateType] = []
    var acks: [MessagesPublisher.UpdateType] = []
    var finals: [FullMessage] = [anchor]
    for id in Int64(2) ... 9 {
      let global = 1_000 + id
      // Pairs of server messages share a second, so server IDs have to order them.
      let server = message(id, globalId: global, at: Self.at(TimeInterval(id / 2) * 10), peer: peer)
      finals.append(server)
      if random.next() % 3 == 0 {
        let skew = TimeInterval(Int(random.next() % 121) - 60)
        // Whole seconds, so a pending send can tie with server rows on both sides of it.
        let local = message(-id, globalId: global, at: Self.at(TimeInterval(id / 2) * 10 + skew), peer: peer)
        events.append(.add(.init(messages: [local], peer: peer)))
        acks.append(.update(.init(message: server, animated: false, peer: peer)))
      } else {
        events.append(.add(.init(messages: [server], peer: peer)))
      }
    }
    // Arrivals shuffled; each ack after its send (as a send's add precedes its ack), at a random later point.
    events.shuffle(using: &random)
    // Some adds arrive twice (a send's echo and a sync batch), some as one batch of two.
    for index in events.indices.reversed() where random.next() % 4 == 0 {
      events.insert(events[index], at: Int(random.next() % UInt64(events.count + 1)))
    }
    if events.count > 3, case let .add(lhs) = events[0], case let .add(rhs) = events[1] {
      events.replaceSubrange(0 ... 1, with: [.add(.init(messages: lhs.messages + rhs.messages, peer: peer))])
    }
    for ack in acks {
      guard case let .update(change) = ack,
            let sendIndex = events.firstIndex(where: {
              if case let .add(add) = $0 { add.messages.contains { $0.id == change.message.id } } else { false }
            })
      else { continue }
      let position = Int(random.next() % UInt64(events.count - sendIndex)) + sendIndex + 1
      events.insert(ack, at: min(position, events.count))
    }

    for event in events {
      MessagesPublisher.shared.publisher.send(event)
      // The whole window, not only neighbours: it equals its own full sort, and the row builder's order.
      let order = viewModel.messages
      let sorted = MessagesProgressiveViewModel.stableSortedMessages(order, reversed: reversed)
      #expect(order.map(\.id) == sorted.map(\.id), "out of order after \(event)")
      let oldestFirst = reversed ? Array(order.reversed()) : order
      #expect(ChatRowBuilder.sorted(oldestFirst).map(\.id) == oldestFirst.map(\.id))
      #expect(Set(order.map(\.id)).count == order.count, "duplicate row after \(event)")
    }

    let expected = MessagesProgressiveViewModel.stableSortedMessages(finals, reversed: reversed).map(\.id)
    #expect(viewModel.messages.map(\.id) == expected)
    #expect(viewModel.messages.map(\.message.messageId).filter { $0 <= 0 }.isEmpty)
  }

  // MARK: - Row diff helpers (the Mac row model)

  @Test("redraw: the moved message and every message whose neighbours changed")
  func redrawSet() {
    let a = message(1, at: Self.at(0))
    let b = message(2, at: Self.at(10))
    let c = message(3, at: Self.at(20))
    let d = message(4, at: Self.at(30))
    let e = message(5, at: Self.at(40))
    // d moves between a and b.
    let redraw = MessageWindowDiff.messagesToRedraw(from: [a, b, c, d, e], to: [a, d, b, c, e], changedIDs: [d.id])
    // a gains d below; b gains d above; c loses d below; e gains c above; d changed.
    #expect(redraw == [a.id, b.id, c.id, d.id, e.id])

    // In a longer window only the moved message and its old and new neighbours redraw.
    let f = message(6, at: Self.at(50))
    let g = message(7, at: Self.at(60))
    let longer = MessageWindowDiff.messagesToRedraw(
      from: [a, b, c, d, e, f, g], to: [a, b, d, c, e, f, g], changedIDs: [d.id]
    )
    #expect(longer == [b.id, c.id, d.id, e.id])

    // An insertion inside: only its neighbours redraw, never the new message itself.
    let inserted = MessageWindowDiff.messagesToRedraw(from: [a, c, e], to: [a, b, c, e], changedIDs: [])
    #expect(inserted == [a.id, c.id])
  }

  @Test("keepsOrder: insertions inside keep the order, a move does not")
  func keepsOrder() {
    let a = message(1, at: Self.at(0))
    let b = message(2, at: Self.at(10))
    let c = message(3, at: Self.at(20))
    #expect(MessageWindowDiff.keepsOrder(of: [a, c], in: [a, b, c]))
    #expect(MessageWindowDiff.keepsOrder(of: [a, c], in: [b, a, c]))
    #expect(!MessageWindowDiff.keepsOrder(of: [a, c], in: [c, a, b]))
    #expect(!MessageWindowDiff.keepsOrder(of: [a, b], in: [a, c]))
  }

  // MARK: - One total order

  @Test("the timeline order is total: no three rows at one instant order in a cycle")
  func orderIsTotal() {
    // Every mix of numbered and pending rows over two instants.
    var rows: [FullMessage] = []
    for (offset, second) in [0.0, 0.0, 0.0, 1.0, 1.0].enumerated() {
      rows.append(message(Int64(10 - offset), globalId: Int64(100 + offset), at: Self.at(second)))
      rows.append(message(-Int64(offset + 1), globalId: Int64(200 - offset), at: Self.at(second)))
    }
    let compare = MessagesProgressiveViewModel.compareMessages
    for a in rows {
      for b in rows {
        let ab = compare(a, b)
        let ba = compare(b, a)
        #expect((ab == .orderedSame) == (a.id == b.id))
        #expect(ab == .orderedAscending ? ba == .orderedDescending : ab == .orderedDescending ? ba == .orderedAscending : true)
        for c in rows where ab == .orderedAscending && compare(b, c) == .orderedAscending {
          #expect(compare(a, c) == .orderedAscending, "cycle: \(a.id) < \(b.id) < \(c.id)")
        }
      }
    }
    // At one instant: numbered rows by server ID, then pending rows by insertion.
    let instant = [
      message(10, globalId: 5, at: Self.at(5)), message(-1, globalId: 7, at: Self.at(5)),
      message(9, globalId: 9, at: Self.at(5)),
    ]
    #expect(
      MessagesProgressiveViewModel.stableSortedMessages(instant, reversed: false).map(\.message.messageId) == [9, 10, -1]
    )
  }

  @Test("a late row and an ack at one instant end in the full sort's order, whatever the arrival order")
  @MainActor
  func tiedLateAddThenAckMatchesFullSort() throws {
    let peer = Peer.user(id: 9_150)
    let a = message(10, globalId: 5, at: Self.at(5), peer: peer)
    let pending = message(-1, globalId: 7, at: Self.at(5), peer: peer)
    let viewModel = makeViewModel(peer: peer, messages: [a, pending])

    let b = message(9, globalId: 9, at: Self.at(5), peer: peer)
    MessagesPublisher.shared.publisher.send(.add(.init(messages: [b], peer: peer)))
    #expect(viewModel.messages.map(\.message.messageId) == [9, 10, -1])

    let acked = message(11, globalId: 7, at: Self.at(5), peer: peer)
    MessagesPublisher.shared.publisher.send(.update(.init(message: acked, animated: false, peer: peer)))
    #expect(viewModel.messages.map(\.message.messageId) == [9, 10, 11])
    #expect(
      viewModel.messages.map(\.id)
        == MessagesProgressiveViewModel.stableSortedMessages(viewModel.messages, reversed: false).map(\.id)
    )
  }

  @Test("a read taken before the ack and published after it does not move the row back")
  @MainActor
  func staleUpdateAfterAckIsIgnored() throws {
    let peer = Peer.user(id: 9_151)
    let first = message(1, at: Self.at(0), peer: peer)
    let incoming = message(2, at: Self.at(20), peer: peer)
    let pending = message(-5, globalId: 30, at: Self.at(10), peer: peer)
    let viewModel = makeViewModel(peer: peer, messages: [first, pending, incoming])

    let acked = message(3, globalId: 30, at: Self.at(21), peer: peer)
    MessagesPublisher.shared.publisher.send(.update(.init(message: acked, animated: false, peer: peer)))
    #expect(viewModel.messages.map(\.message.messageId) == [1, 2, 3])

    var changes = 0
    viewModel.observe { _ in changes += 1 }
    MessagesPublisher.shared.publisher.send(.update(.init(message: pending, animated: false, peer: peer)))
    #expect(viewModel.messages.map(\.message.messageId) == [1, 2, 3])
    #expect(changes == 0)
  }

  @Test("a send is never dated before the chat's newest message")
  func optimisticSendDateFollowsNewestMessage() throws {
    let database = AppDatabase.empty()
    try database.dbWriter.write { db in
      try User(id: 2, email: "order@example.com", firstName: "Order").insert(db)
      try Chat(id: 77, date: Self.at(0), type: .thread, title: "t", spaceId: nil).insert(db)
      // No messages yet: the device's clock stands.
      #expect(try Chat.optimisticSendDate(db, chatId: 77, proposed: Self.at(3)) == Self.at(3))

      var newest = Message(
        messageId: 5, fromId: 2, date: Self.at(100), text: "hi", peerUserId: nil, peerThreadId: 77, chatId: 77
      )
      try newest.saveMessage(db)
      try Chat.filter(Column("id") == 77).updateAll(db, [Column("lastMsgId").set(to: 5)])

      // A clock three seconds behind the server's: the send takes the newest message's date.
      #expect(try Chat.optimisticSendDate(db, chatId: 77, proposed: Self.at(97)) == Self.at(100))
      // A clock at or ahead of it: unchanged.
      #expect(try Chat.optimisticSendDate(db, chatId: 77, proposed: Self.at(100.4)) == Self.at(100.4))
      // And at that date the pending row still sorts after the message it answers.
      let pending = message(-1, globalId: 900, at: Self.at(100))
      let answered = message(5, globalId: 901, at: Self.at(100))
      #expect(MessagesProgressiveViewModel.compareMessages(answered, pending) == .orderedAscending)
    }
  }

  @Test("a message older than every row is left to paging while older history exists", arguments: [false, true])
  @MainActor
  func olderThanWindowIsLeftToPaging(reversed: Bool) throws {
    let peer = Peer.user(id: reversed ? 9_161 : 9_160)
    let rows = [message(5, at: Self.at(50), peer: peer), message(7, at: Self.at(70), peer: peer)]
    // Message 3 is the local message right below the window.
    let viewModel = makeViewModel(peer: peer, messages: reversed ? rows.reversed() : rows, reversed: reversed, olderCandidate: 3)
    #expect(viewModel.canLoadOlderFromLocal)

    // Older than the oldest row: as the top row it would make the older page skip message 3.
    MessagesPublisher.shared.publisher.send(.add(.init(messages: [message(4, at: Self.at(40), peer: peer)], peer: peer)))
    #expect(viewModel.messages.map(\.message.messageId).sorted() == [5, 7])

    // Inside the window: taken at its place.
    MessagesPublisher.shared.publisher.send(.add(.init(messages: [message(6, at: Self.at(60), peer: peer)], peer: peer)))
    #expect(viewModel.messages.map(\.message.messageId) == (reversed ? [7, 6, 5] : [5, 6, 7]))
  }

  @Test("a window that starts at the chat's first message takes an older message at the top")
  @MainActor
  func olderThanWindowAtChatStartIsTaken() throws {
    let peer = Peer.user(id: 9_162)
    let viewModel = makeViewModel(peer: peer, messages: [message(5, at: Self.at(50), peer: peer)])
    MessagesPublisher.shared.publisher.send(.add(.init(messages: [message(4, at: Self.at(40), peer: peer)], peer: peer)))
    #expect(viewModel.messages.map(\.message.messageId) == [4, 5])
  }

  // MARK: - Fixtures

  @MainActor
  private func makeViewModel(
    peer: Peer, messages: [FullMessage], reversed: Bool = false, olderCandidate: Int64? = nil
  ) -> MessagesProgressiveViewModel {
    MessagesProgressiveViewModel(
      peer: peer,
      reversed: reversed,
      initialState: .init(
        messages: messages,
        // Certified history: the whole window stays (an uncertified one keeps only the anchor's contiguous part).
        loadedWindowMetadata: .init(messages: messages, holes: [], olderCandidateMessageID: olderCandidate)
      )
    )
  }

  private func message(
    _ messageId: Int64, globalId: Int64? = nil, at date: Date, peer: Peer? = nil, fromId: Int64 = 1
  ) -> FullMessage {
    let peerUserId: Int64? = if case let .user(id) = peer { id } else { nil }
    var message = Message(
      messageId: messageId,
      fromId: fromId,
      date: date,
      text: "m\(messageId)",
      peerUserId: peerUserId,
      peerThreadId: peerUserId == nil ? 1 : nil,
      chatId: 1
    )
    message.globalId = globalId ?? (1_000 + messageId)
    return FullMessage(senderInfo: nil, message: message, reactions: [], repliedToMessage: nil, attachments: [])
  }
}

/// SplitMix64, so a failing seed reproduces.
private struct SeededRandom: RandomNumberGenerator {
  private var state: UInt64
  init(seed: UInt64) { state = seed }
  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D4_9BB0_1331_11EB
    return z ^ (z >> 31)
  }
}
