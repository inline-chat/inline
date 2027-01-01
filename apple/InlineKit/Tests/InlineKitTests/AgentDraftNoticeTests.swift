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

  private func context(model: String?) -> AgentThreadContext {
    .with {
      $0.botUserID = 7
      if let model { $0.configuration.modelID = model }
    }
  }

  @Test("an Agent hears once about a new thread, and again when its picks change")
  func newThread() async {
    let notice = makeNotice()
    var requests = sent.stream.makeAsyncIterator()

    notice.writing(newThread: context(model: nil))
    let first = await requests.next()
    #expect(first?.peerID == InlineKit.Peer.user(id: 7).toInputPeer())
    #expect(first?.botUserID == 7)
    #expect(first?.version == 1)
    #expect(first?.draft.newThread == context(model: nil))

    notice.writing(newThread: context(model: nil))
    notice.writing(newThread: context(model: "opus"))
    let second = await requests.next()
    #expect(second?.draft.newThread == context(model: "opus"))
  }

  @Test("a message in an open chat names no new thread, and one written later is told again")
  func openChat() async {
    let notice = makeNotice()
    var requests = sent.stream.makeAsyncIterator()

    notice.writing(to: 7, in: .thread(id: 20))
    let first = await requests.next()
    #expect(first?.peerID == InlineKit.Peer.thread(id: 20).toInputPeer())
    #expect(first?.hasDraft == true)
    #expect(first?.draft.hasNewThread == false)

    // The @ is gone, then back.
    notice.writing(to: nil, in: .thread(id: 20))
    notice.writing(to: 7, in: .thread(id: 20))
    let second = await requests.next()
    #expect(second == first)
  }
}
