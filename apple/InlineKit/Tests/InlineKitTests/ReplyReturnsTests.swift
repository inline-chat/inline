import Testing

@testable import InlineKit

@Suite("Reply returns")
struct ReplyReturnsTests {
  @Test("goes back through a chain of jumps, last one first")
  func unwindsJumps() {
    var returns = ReplyReturns()
    returns.jumped(from: 100, to: 60)
    returns.jumped(from: 60, to: 20)

    #expect(returns.next(visible: [20]) == 60)
    #expect(returns.next(visible: [60]) == 100)
    #expect(returns.next(visible: [100]) == nil)
  }

  @Test("a jump that left its reply on screen has nothing to go back to")
  func skipsVisibleReply() {
    var returns = ReplyReturns()
    returns.jumped(from: 100, to: 98)

    #expect(returns.next(visible: [98, 99, 100]) == nil)
  }

  @Test("scrolling back down past the reply forgets it")
  func forgetsPassedReply() {
    var returns = ReplyReturns()
    returns.jumped(from: 100, to: 20)
    // The jump starts with the reply still on screen.
    returns.scrolled(newestVisible: 104)
    #expect(!returns.isEmpty)

    returns.scrolled(newestVisible: 25)
    returns.scrolled(newestVisible: 101)
    #expect(returns.isEmpty)
  }

  @Test("the same reply clicked twice is one return; a newer target is none")
  func ignoresRepeatsAndForwardJumps() {
    var returns = ReplyReturns()
    returns.jumped(from: 100, to: 20)
    returns.jumped(from: 100, to: 20)
    returns.jumped(from: 30, to: 40)

    #expect(returns.next(visible: []) == 100)
    #expect(returns.next(visible: []) == nil)
  }
}
