import Testing

@testable import InlineSearch

@Suite("In-chat search list and chat")
@MainActor
struct InChatSearchBarStateTests {
  private func makeState() -> (InChatSearchBarState, () -> [Int64]) {
    let state = InChatSearchBarState()
    let jumps = Jumps()
    state.jump = { jumps.ids.append($0.messageId) }
    return (state, { jumps.ids })
  }

  private final class Jumps {
    var ids: [Int64] = []
  }

  private func match(_ id: Int64) -> InChatSearchSelection {
    InChatSearchSelection(messageId: id, highlight: nil)
  }

  @Test("typing lists the matches and leaves the chat where it is")
  func typingDoesNotScroll() {
    let (state, jumps) = makeState()
    state.queryChanged(isEmpty: false)
    state.show(match(100))
    #expect(state.showsResults)
    #expect(jumps().isEmpty)
  }

  @Test("hiding the list jumps once, to the last match chosen in it")
  func hidingJumpsToChosen() {
    let (state, jumps) = makeState()
    state.queryChanged(isEmpty: false)
    state.show(match(100))
    state.show(match(80))
    state.setShowsResults(false)
    state.setShowsResults(false)
    #expect(jumps() == [80])
  }

  @Test("over the chat each match is shown at once")
  func showsAtOnceOverTheChat() {
    let (state, jumps) = makeState()
    state.show(match(100))
    state.show(match(80))
    #expect(jumps() == [100, 80])
  }

  @Test("a match of the old query is dropped when the query changes or clears")
  func newQueryDropsPending() {
    let (state, jumps) = makeState()
    state.queryChanged(isEmpty: false)
    state.show(match(100))
    state.queryChanged(isEmpty: true)
    #expect(!state.showsResults)
    state.queryChanged(isEmpty: false)
    state.setShowsResults(false)
    #expect(jumps().isEmpty)
  }
}
