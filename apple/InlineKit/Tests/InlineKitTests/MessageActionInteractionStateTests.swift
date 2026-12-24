import Combine
import Foundation
import GRDB
import InlineProtocol
import RealtimeV2
import Testing

@testable import InlineKit

@Suite("Message Action Interaction State")
@MainActor
struct MessageActionInteractionStateTests {
  @Test("loading is scoped to the message revision")
  func loadingIsScopedToRevision() {
    let state = MessageActionInteractionState()
    let peer = Peer.thread(id: 44)
    let oldKey = MessageActionInteractionState.LoadingKey(
      peerId: peer,
      messageId: 10,
      rev: 1,
      actionId: "btn_1_1"
    )
    let newKey = MessageActionInteractionState.LoadingKey(
      peerId: peer,
      messageId: 10,
      rev: 2,
      actionId: "btn_1_1"
    )

    #expect(state.begin(key: oldKey))
    #expect(state.isLoading(key: oldKey))
    #expect(!state.isLoading(key: newKey))
    #expect(state.loadingActionIds(peerId: peer, messageId: 10, rev: 1) == ["btn_1_1"])
    #expect(state.loadingActionIds(peerId: peer, messageId: 10, rev: 2).isEmpty)

    state.fail(key: oldKey)
  }

  @Test("a press nobody got stops loading and can be made again")
  func pressNobodyGotStopsLoading() {
    let state = MessageActionInteractionState()
    let key = MessageActionInteractionState.LoadingKey(
      peerId: Peer.thread(id: 44),
      messageId: 10,
      rev: 1,
      actionId: "btn_1_1"
    )

    #expect(state.begin(key: key))
    state.attachInteractionId(0, for: key)
    #expect(!state.isLoading(key: key))
    #expect(state.begin(key: key))
  }

  @Test("a control's answer reaches its handler whether it lands before or after the call returns")
  func controlAnswersReachTheirHandler() {
    let state = MessageActionInteractionState()
    var heard: [String] = []
    // After: the call returned first.
    state.expectControlAnswer(7) { toast, _ in heard.append(toast ?? "") }
    state.finish(interactionId: 7, toastText: "Nothing is running.")
    // Before: the answer arrived while the call was still returning.
    state.finish(interactionId: 8, toastText: "Stopped.")
    state.expectControlAnswer(8) { toast, _ in heard.append(toast ?? "") }
    #expect(heard == ["Nothing is running.", "Stopped."])
    // Each handler runs once.
    state.finish(interactionId: 7, toastText: "again")
    #expect(heard.count == 2)
  }

  @Test("answers nothing claims are not kept forever")
  func unclaimedAnswersStayBounded() {
    let state = MessageActionInteractionState()
    for id in 1 ... 200 {
      state.finish(interactionId: Int64(id), toastText: "x")
    }
    var heard = false
    state.expectControlAnswer(1) { _, _ in heard = true }
    #expect(!heard)
    state.expectControlAnswer(200) { _, _ in heard = true }
    #expect(heard)
  }

  private func key(_ messageId: Int64, chat: Int64 = 44) -> MessageActionInteractionState.LoadingKey {
    .init(peerId: .thread(id: chat), messageId: messageId, rev: 1, actionId: "btn_1_1")
  }

  @Test("an answer from catch-up ends a press this device waits for")
  func catchUpAnswerEndsAWaitingPress() {
    let state = MessageActionInteractionState()
    var toasts: [String?] = []
    let answers = state.answeredPublisher.sink { toasts.append($0.toastText) }
    defer { answers.cancel() }

    // The number was known already.
    #expect(state.begin(key: key(1)))
    state.attachInteractionId(7, for: key(1))
    state.finish(interactionId: 7, toastText: "Allowed", caughtUpFrom: Date())
    #expect(!state.isLoading(key: key(1)))

    // The answer overtook the number.
    #expect(state.begin(key: key(2)))
    state.finish(interactionId: 8, toastText: "Denied", caughtUpFrom: Date())
    #expect(state.isLoading(key: key(2)))
    state.attachInteractionId(8, for: key(2))
    #expect(!state.isLoading(key: key(2)))
    #expect(toasts == ["Allowed", "Denied"])
  }

  @Test("an answer from catch-up that nobody here waits for is not kept for a later press")
  func catchUpAnswerIsNotKeptForLater() {
    let state = MessageActionInteractionState()
    // Pressed on another device, or long ago.
    state.finish(interactionId: 7, toastText: "old", caughtUpFrom: Date())
    #expect(state.begin(key: key(1)))
    state.attachInteractionId(7, for: key(1))
    #expect(state.isLoading(key: key(1)))

    // It came while a press was on its way, and that press was another one.
    #expect(state.begin(key: key(2)))
    state.finish(interactionId: 8, toastText: "old", caughtUpFrom: Date())
    state.attachInteractionId(9, for: key(2))
    #expect(state.begin(key: key(3)))
    state.attachInteractionId(8, for: key(3))
    #expect(state.isLoading(key: key(3)))
  }

  @Test("an answer from catch-up that is older than the press belongs to another bot's button")
  func catchUpAnswerOlderThanThePressIsIgnored() {
    // The server's clock is ten minutes ahead of this device's.
    let state = MessageActionInteractionState(serverClockOffset: { 600_000 })
    let serverNow = Date().addingTimeInterval(600)
    let old = serverNow.addingTimeInterval(-60)
    var toasts: [String?] = []
    let answers = state.answeredPublisher.sink { toasts.append($0.toastText) }
    defer { answers.cancel() }

    #expect(state.begin(key: key(1)))
    state.attachInteractionId(7, for: key(1))
    state.finish(interactionId: 7, toastText: "old", caughtUpFrom: old)
    #expect(state.isLoading(key: key(1)))
    state.finish(interactionId: 7, toastText: "mine", caughtUpFrom: serverNow)
    #expect(!state.isLoading(key: key(1)))

    // Before the number is known, the old one must not keep the right one out.
    #expect(state.begin(key: key(2)))
    state.finish(interactionId: 8, toastText: "old", caughtUpFrom: old)
    state.finish(interactionId: 8, toastText: "mine too", caughtUpFrom: serverNow)
    state.attachInteractionId(8, for: key(2))
    #expect(!state.isLoading(key: key(2)))
    #expect(toasts == ["mine", "mine too"])

    // Stop and Resume.
    var heard: [String?] = []
    state.expectControlAnswer(9) { toast, _ in heard.append(toast) }
    state.finish(interactionId: 9, toastText: "old", caughtUpFrom: old)
    state.finish(interactionId: 9, toastText: "Stopped.", caughtUpFrom: serverNow)
    #expect(heard == ["Stopped."])
  }

  @Test("catch-up hands a button's answer on")
  func catchUpHandsTheAnswerOn() async throws {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    let engine = try UpdatesEngine(database: AppDatabase(queue), authenticatedUserID: { 1 })
    let state = MessageActionInteractionState.shared
    let pressed = key(1, chat: 990_144)
    #expect(state.begin(key: pressed))
    defer { state.fail(key: pressed) }
    state.attachInteractionId(990_144, for: pressed)

    let now = Int64(Date().timeIntervalSince1970)
    let answered = InlineProtocol.Update.with {
      $0.seq = 1
      $0.date = now
      $0.messageActionAnswered = .with { $0.interactionID = 990_144 }
    }
    let result = await engine.applyBatch(
      updates: [answered],
      source: .syncCatchup,
      bucketCommit: UpdateBucketCommit(key: .user, state: BucketState(date: now, seq: 1))
    )
    #expect(result.succeeded)
    for _ in 0 ..< 200 where state.isLoading(key: pressed) {
      try await Task.sleep(for: .milliseconds(10))
    }
    #expect(!state.isLoading(key: pressed))
  }
}
