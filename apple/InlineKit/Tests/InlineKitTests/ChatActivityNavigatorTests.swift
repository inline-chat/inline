import Foundation
import GRDB
import InlineProtocol
import Synchronization
import Testing

@testable import InlineKit

/// Offline lab for the @ and ♥ buttons: which message a tap jumps to, when an on-screen item
/// counts as seen, and when the navigator asks the server for missing items.
@MainActor
@Suite("Chat activity navigator")
struct ChatActivityNavigatorTests {
  private let chatId: Int64 = 55

  private actor Recorder {
    private(set) var requests: [ChatActivityNavigator.Request] = []
    func record(_ request: ChatActivityNavigator.Request) { requests.append(request) }
  }

  /// A dwell clock the test moves by hand: sleeps end only when `advance(to:)` passes them.
  private final class ManualClock: Sendable {
    private struct Sleeper {
      let id: UUID
      let deadline: Duration
      let continuation: CheckedContinuation<Void, any Error>
    }

    private struct State {
      var now: Duration = .zero
      var sleepers: [Sleeper] = []
    }

    private let state = Mutex(State())

    var dwellClock: ChatActivityNavigator.DwellClock {
      .init(now: { self.state.withLock { $0.now } }, sleep: { try await self.sleep(for: $0) })
    }

    private func sleep(for duration: Duration) async throws {
      let id = UUID()
      try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { continuation in
          let resumeNow: Bool = state.withLock { state in
            if Task.isCancelled || duration <= .zero { return true }
            state.sleepers.append(.init(id: id, deadline: state.now + duration, continuation: continuation))
            return false
          }
          if resumeNow {
            if Task.isCancelled { continuation.resume(throwing: CancellationError()) } else { continuation.resume() }
          }
        }
      } onCancel: {
        let sleeper = state.withLock { state -> Sleeper? in
          guard let index = state.sleepers.firstIndex(where: { $0.id == id }) else { return nil }
          return state.sleepers.remove(at: index)
        }
        sleeper?.continuation.resume(throwing: CancellationError())
      }
    }

    func advance(to time: Duration) {
      let due = state.withLock { state -> [Sleeper] in
        state.now = time
        let due = state.sleepers.filter { $0.deadline <= time }
        state.sleepers.removeAll { $0.deadline <= time }
        return due
      }
      for sleeper in due { sleeper.continuation.resume() }
    }

    var deadlines: [Duration] { state.withLock { $0.sleepers.map(\.deadline) } }
  }

  /// Lets the navigator's dwell task run until `done` holds (real time bounds only a hang).
  private func waitUntil(_ done: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(5)
    while !done() {
      guard ContinuousClock.now < deadline else { throw DwellDidNotSettle() }
      try await Task.sleep(for: .milliseconds(1))
    }
  }

  private struct DwellDidNotSettle: Error {}

  private func makeNavigator(
    items: [ChatActivityItem],
    counts: (mentions: Int32, reactions: Int32),
    clock: ManualClock? = nil,
    database: AppDatabase = .empty()
  ) throws -> (ChatActivityNavigator, Recorder) {
    try database.dbWriter.write { db in
      try Chat(id: chatId, date: .init(timeIntervalSince1970: 1), type: .thread, title: "Lab", spaceId: nil).insert(db)
      try Self.saveDialog(db, chatId: chatId, counts: counts)
      for item in items { try item.insert(db) }
    }
    let recorder = Recorder()
    let send: ChatActivityNavigator.Sender = { request, _, _ in await recorder.record(request) }
    let navigator = if let clock {
      ChatActivityNavigator(
        peerId: .thread(id: chatId), chatId: chatId, database: database, clock: clock.dwellClock, send: send
      )
    } else {
      ChatActivityNavigator(peerId: .thread(id: chatId), chatId: chatId, database: database, send: send)
    }
    navigator.start()
    return (navigator, recorder)
  }

  private nonisolated static func saveDialog(
    _ db: Database, chatId: Int64, counts: (mentions: Int32, reactions: Int32)
  ) throws {
    let peer = InlineProtocol.Peer.with { $0.chat = .with { $0.chatID = chatId } }
    try InlineProtocol.Dialog.with {
      $0.peer = peer
      $0.chatID = chatId
      $0.unreadMentionsCount = counts.mentions
      $0.unreadReactionsCount = counts.reactions
    }.saveFull(db)
  }

  private func item(_ id: Int64, _ kind: ChatActivityItem.Kind) -> ChatActivityItem {
    ChatActivityItem(chatId: chatId, messageId: id, kind: kind)
  }

  private func settle(_ ms: Int = 350) async throws {
    try await Task.sleep(for: .milliseconds(ms))
  }

  /// Waits for the recorder to hold at least `count` requests; fixed sleeps flake under load.
  private func requests(_ recorder: Recorder, atLeast count: Int) async throws -> [ChatActivityNavigator.Request] {
    let deadline = ContinuousClock.now + .seconds(5)
    while ContinuousClock.now < deadline {
      let requests = await recorder.requests
      if requests.count >= count { return requests }
      try await Task.sleep(for: .milliseconds(20))
    }
    return await recorder.requests
  }

  @Test("Taps go to the oldest mention, and the heart to the oldest reaction")
  func jumpOrder() async throws {
    let (navigator, _) = try makeNavigator(
      items: [item(30, .mention), item(10, .mention), item(20, .mention), item(5, .reaction), item(8, .reaction)],
      counts: (3, 2)
    )
    #expect(navigator.state == .init(mentionsCount: 3, reactionsCount: 2))
    #expect(await navigator.nextMessageId() == 10)
    #expect(await navigator.nextReactionMessageId() == 5)
  }

  @Test("Messages on screen for the dwell are read once, mentions and reactions together")
  func dwellReadsOnce() async throws {
    let (navigator, recorder) = try makeNavigator(
      items: [item(10, .mention), item(12, .mention), item(5, .reaction)],
      counts: (2, 1)
    )
    navigator.noteVisible(messageIds: [4, 5, 10, 11])
    #expect(try await requests(recorder, atLeast: 1) == [.read(messageIds: [5, 10])])
    navigator.noteVisible(messageIds: [5, 10, 11]) // still on screen, must not resend
    try await settle()
    #expect(await recorder.requests == [.read(messageIds: [5, 10])])
  }

  @Test("Scrolling past an item faster than the dwell does not read it")
  func quickScrollDoesNotRead() async throws {
    let clock = ManualClock()
    let (navigator, recorder) = try makeNavigator(items: [item(10, .mention)], counts: (1, 0), clock: clock)
    navigator.noteVisible(messageIds: [10])
    try await waitUntil { clock.deadlines == [.milliseconds(200)] }
    clock.advance(to: .milliseconds(60))
    navigator.noteVisible(messageIds: [40, 41])
    clock.advance(to: .milliseconds(350))
    try await waitUntil { !navigator.hasPendingDwell }
    #expect(clock.deadlines.isEmpty)

    navigator.noteVisible(messageIds: [10])
    try await waitUntil { clock.deadlines == [.milliseconds(550)] }
    clock.advance(to: .milliseconds(410))
    navigator.clearVisible() // window resigned / app backgrounded
    #expect(clock.deadlines.isEmpty)
    clock.advance(to: .milliseconds(1000))
    #expect(!navigator.hasPendingDwell)
    try await settle(50)
    #expect(await recorder.requests.isEmpty)
  }

  @Test("Each item serves its own dwell: one that replaces another on screen does not inherit its time")
  func dwellIsPerItem() async throws {
    let clock = ManualClock()
    let (navigator, recorder) = try makeNavigator(
      items: [item(10, .mention), item(20, .mention)], counts: (2, 0), clock: clock
    )
    navigator.noteVisible(messageIds: [10])
    try await waitUntil { clock.deadlines == [.milliseconds(200)] }
    clock.advance(to: .milliseconds(160))
    navigator.noteVisible(messageIds: [20])

    // A's dwell ends with only B on screen, 40 ms in: nothing is read; it waits for B's own dwell.
    clock.advance(to: .milliseconds(200))
    try await waitUntil { clock.deadlines == [.milliseconds(360)] }
    try await settle(50)
    #expect(await recorder.requests.isEmpty)

    clock.advance(to: .milliseconds(360))
    #expect(try await requests(recorder, atLeast: 1) == [.read(messageIds: [20])])
    try await waitUntil { !navigator.hasPendingDwell }
    try await settle(50)
    #expect(await recorder.requests == [.read(messageIds: [20])])
  }

  @Test("Activity arriving on a message already on screen serves its own dwell from when it arrived")
  func dwellStartsWhenActivityArrives() async throws {
    let clock = ManualClock()
    let database = AppDatabase.empty()
    let (navigator, recorder) = try makeNavigator(items: [], counts: (0, 0), clock: clock, database: database)
    navigator.noteVisible(messageIds: [5, 6])
    #expect(!navigator.hasPendingDwell)
    clock.advance(to: .milliseconds(300))

    // A reaction lands on message 5, which has been on screen for 300 ms.
    let chatId = chatId
    let reaction = item(5, .reaction)
    try await database.dbWriter.write { db in
      try Self.saveDialog(db, chatId: chatId, counts: (0, 1))
      try reaction.insert(db)
    }
    try await waitUntil { navigator.state.reactionsCount == 1 }
    try await waitUntil { clock.deadlines == [.milliseconds(500)] }
    try await settle(50)
    #expect(await recorder.requests.isEmpty)

    clock.advance(to: .milliseconds(450))
    try await settle(50)
    #expect(await recorder.requests.isEmpty)

    clock.advance(to: .milliseconds(500))
    #expect(try await requests(recorder, atLeast: 1) == [.read(messageIds: [5])])
  }

  @Test("Missing local rows trigger one refill of that kind")
  func refillWhenCountsExceedLocalItems() async throws {
    let (_, recorder) = try makeNavigator(items: [item(10, .mention), item(4, .reaction)], counts: (3, 1))
    #expect(try await requests(recorder, atLeast: 1) == [.refill(.mention)])
    try await settle(100)
    #expect(await recorder.requests == [.refill(.mention)])
  }

  @Test("Mark all sends one request per button kind")
  func markAll() async throws {
    let (navigator, recorder) = try makeNavigator(items: [item(10, .mention), item(5, .reaction)], counts: (1, 1))
    navigator.markAllMentionsRead()
    navigator.markAllReactionsRead()
    let requests = try await requests(recorder, atLeast: 2)
    // Bounded by the newest message this device knows (no chat lastMsgId here, so the newest item).
    #expect(requests.contains(.readAll(.mention, maxId: 10)))
    #expect(requests.contains(.readAll(.reaction, maxId: 10)))
  }
}
