import Foundation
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

  @Test("a link answer reaches a press that has no message on screen, whichever comes first")
  func controlAnswersOpenLinks() throws {
    let state = MessageActionInteractionState()
    let link = BotResponseOpenURL(url: try #require(URL(string: "https://inline.chat")), isSensitive: false)
    var opened: [BotResponseOpenURL] = []
    state.expectControlAnswer(7, openURL: { opened.append($0) }) { _, _ in }
    state.finish(interactionId: 7, openURL: link)
    state.finish(interactionId: 8, openURL: link)
    state.expectControlAnswer(8, openURL: { opened.append($0) }) { _, _ in }
    #expect(opened == [link, link])
  }

  @Test("a press takes no answer from before it, long after it, or meant for a newer press")
  func pressesKeepToTheirOwnAnswer() {
    let state = MessageActionInteractionState()
    var heard: [String] = []
    // Another bot's answer under the same number, already waiting.
    state.finish(interactionId: 7, toastText: "old")
    state.expectControlAnswer(7, pressedAt: Date(timeIntervalSinceNow: 1)) { toast, _ in heard.append(toast ?? "") }
    #expect(heard.isEmpty)
    state.finish(interactionId: 7, toastText: "mine")
    #expect(heard == ["mine"])

    let longAgo = Date(timeIntervalSinceNow: -MessageActionInteractionState.answerWindow - 1)
    state.expectControlAnswer(8, pressedAt: longAgo) { toast, _ in heard.append(toast ?? "") }
    state.finish(interactionId: 8, toastText: "late")
    #expect(heard == ["mine"])

    // A press in a chat gets the number next, and its spinner stops.
    let key = MessageActionInteractionState.LoadingKey(peerId: .thread(id: 1), messageId: 2, rev: 0, actionId: "ok")
    state.expectControlAnswer(9, pressedAt: Date()) { toast, _ in heard.append(toast ?? "") }
    #expect(state.begin(key: key))
    state.attachInteractionId(9, for: key)
    state.finish(interactionId: 9, toastText: "chat")
    #expect(heard == ["mine"])
    #expect(!state.isLoading(key: key))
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
}
