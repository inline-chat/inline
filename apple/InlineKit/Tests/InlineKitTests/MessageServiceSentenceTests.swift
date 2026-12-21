import InlineKit
import Testing

@Suite("Service message sentences")
struct MessageServiceSentenceTests {
  let actor = MessageServiceDisplaySegment(text: "Ada", link: .user(9))
  let source = MessageServiceDisplaySegment(text: "Source", link: .thread(44))

  @Test("an English sentence keeps the actor first")
  func english() {
    #expect(MessageServiceDisplaySegment.sentence("%@ pinned a message", [[actor]]) == [
      actor,
      MessageServiceDisplaySegment(text: " pinned a message"),
    ])
  }

  @Test("a translation can move the actor and reorder arguments")
  func reordered() {
    #expect(MessageServiceDisplaySegment.sentence("从 %2$@ 链接：%1$@", [[actor], [source]]) == [
      MessageServiceDisplaySegment(text: "从 "),
      source,
      MessageServiceDisplaySegment(text: " 链接："),
      actor,
    ])
  }

  @Test("literal percent signs and missing arguments are safe")
  func edges() {
    #expect(MessageServiceDisplaySegment.sentence("%@ is 100%% done", [[actor]]).map(\.text).joined() == "Ada is 100% done")
    #expect(MessageServiceDisplaySegment.sentence("%1$@ and %2$@", [[actor]]).map(\.text).joined() == "Ada and ")
  }
}
