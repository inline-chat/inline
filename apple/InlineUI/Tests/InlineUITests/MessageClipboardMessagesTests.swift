import TextProcessing
import Testing

@Suite("Copying several messages")
struct MessageClipboardMessagesTests {
  typealias Part = MessageClipboardDocument.MessagePart

  @Test("names a sender once per run when several people wrote them")
  func namesSenderRuns() {
    let document = MessageClipboardDocument(messages: [
      part(1, "Ana", "one"), part(1, "Ana", "two"), part(2, "Ben", "three"), part(1, "Ana", "four"),
    ])

    #expect(document.blocks == [
      .sender("Ana"), text("one"), text("two"), .sender("Ben"), text("three"), .sender("Ana"), text("four"),
    ])
  }

  @Test("one person's messages carry no name")
  func leavesOutOnlySender() {
    let document = MessageClipboardDocument(messages: [part(1, "Ana", "one"), part(1, "Ana", "two")])

    #expect(document.blocks == [text("one"), text("two")])
  }

  @Test("a message with nothing to copy is left out, its sender with it")
  func skipsEmptyMessages() {
    let photo = Part(senderId: 2, senderName: "Ben", blocks: [])
    let document = MessageClipboardDocument(messages: [part(1, "Ana", "one"), photo])

    #expect(document.blocks == [text("one")])
    #expect(MessageClipboardDocument(messages: [photo]).isEmpty)
  }

  private func part(_ id: Int64, _ name: String, _ string: String) -> Part {
    Part(senderId: id, senderName: name, blocks: [text(string)])
  }

  private func text(_ string: String) -> MessageClipboardDocument.Block {
    .paragraph(.init(string: string))
  }
}
