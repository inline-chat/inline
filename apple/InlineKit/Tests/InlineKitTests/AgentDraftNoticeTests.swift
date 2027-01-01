@testable import InlineKit
import InlineProtocol
import Testing

@Suite("Agent draft notice")
@MainActor
struct AgentDraftNoticeTests {
  private let sent = AsyncStream<RequestBotChatSettingsInput>.makeStream()

  private func makeNotice() -> AgentDraftNotice {
    AgentDraftNotice { [continuation = sent.continuation] in continuation.yield($0) }
  }

  private func context(model: String) -> AgentThreadContext {
    .with {
      $0.botUserID = 7
      $0.configuration.modelID = model
    }
  }

  @Test("an Agent hears about a new thread once, and again when its picks change")
  func newThread() async {
    let notice = makeNotice()
    var requests = sent.stream.makeAsyncIterator()

    notice.newThreadChanged(context(model: "sonnet"))
    notice.textChanged("@")
    let first = await requests.next()
    #expect(first?.peerID == InlineKit.Peer.user(id: 7).toInputPeer())
    #expect(first?.botUserID == 7)
    #expect(first?.version == 1)
    #expect(first?.draft.newThread == context(model: "sonnet"))

    notice.textChanged("@Claude hi")
    notice.newThreadChanged(context(model: "sonnet"))
    notice.newThreadChanged(context(model: "opus"))
    let second = await requests.next()
    #expect(second?.draft.newThread == context(model: "opus"))
  }

  @Test("an Agent picked earlier hears nothing until the text changes")
  func rememberedAgent() async {
    let notice = makeNotice()
    var requests = sent.stream.makeAsyncIterator()

    notice.textRestored("fix the login test")
    notice.newThreadChanged(context(model: "opened"))
    notice.textChanged("fix the login test")
    notice.newThreadChanged(context(model: "typed"))
    notice.textChanged("fix the login tests")
    let first = await requests.next()
    #expect(first?.draft.newThread == context(model: "typed"))
  }

  @Test("picking an Agent is enough")
  func pickedAgent() async {
    let notice = makeNotice()
    var requests = sent.stream.makeAsyncIterator()

    notice.newThreadChanged(context(model: "opus"))
    notice.agentPicked()
    let first = await requests.next()
    #expect(first?.draft.newThread == context(model: "opus"))
  }

  @Test("the next new thread is told again")
  func sentAndWrittenAgain() async {
    let notice = makeNotice()
    var requests = sent.stream.makeAsyncIterator()

    notice.newThreadChanged(context(model: "opus"))
    notice.textChanged("one")
    let first = await requests.next()
    notice.textChanged("")
    notice.newThreadChanged(context(model: "sonnet"))
    notice.newThreadChanged(context(model: "opus"))
    notice.textChanged("two")
    let second = await requests.next()
    #expect(second == first)
  }

  @Test("a message in an open chat names no new thread, and one written later is told again")
  func openChat() async {
    let notice = makeNotice()
    var requests = sent.stream.makeAsyncIterator()

    notice.writing(to: [7], in: .thread(id: 20))
    let first = await requests.next()
    #expect(first?.peerID == InlineKit.Peer.thread(id: 20).toInputPeer())
    #expect(first?.hasDraft == true)
    #expect(first?.draft.hasNewThread == false)

    // The @ is gone, then back.
    notice.writing(to: [], in: .thread(id: 20))
    notice.writing(to: [7], in: .thread(id: 20))
    let second = await requests.next()
    #expect(second == first)
  }
}
