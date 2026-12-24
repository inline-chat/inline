import Foundation
import InlineProtocol
import Testing

@testable import InlineKit

@Suite("Draft before an edit")
@MainActor
struct DraftBeforeEditTests {
  private let peer: InlineKit.Peer = .thread(id: 5)

  @Test("an edit gives back the draft it interrupted")
  func givesDraftBack() {
    let composer = DraftBeforeEdit(peer: peer, store: Drafts2(database: AppDatabase.empty()))
    composer.begin(typed: NSAttributedString(string: "half a thought"), text: Drafts2Text(text: "half a thought"))

    #expect(composer.end(render: render)?.string == "half a thought")
    #expect(composer.end(render: render) == nil)
  }

  @Test("going from one edit to another keeps the first draft")
  func keepsFirstDraft() {
    let composer = DraftBeforeEdit(peer: peer, store: Drafts2(database: AppDatabase.empty()))
    composer.begin(typed: NSAttributedString(string: "draft"), text: Drafts2Text(text: "draft"))
    composer.begin(typed: NSAttributedString(string: "first edit"), text: Drafts2Text(text: "first edit"))

    #expect(composer.end(render: render)?.string == "draft")
  }

  @Test("the draft outlives the composer and the app, with its formatting")
  func survivesRelaunch() async {
    let database = AppDatabase.empty()
    let drafts = Drafts2(database: database)
    let bold = MessageEntities.with { $0.entities = [.with { $0.type = .bold; $0.length = 4 }] }
    DraftBeforeEdit(peer: peer, store: drafts)
      .begin(typed: NSAttributedString(string: "bold"), text: Drafts2Text(text: "bold", entities: bold))
    drafts.updateText(peer: peer, text: "the edit")
    await drafts.flush()

    let reopened = Drafts2(database: database)
    #expect(reopened.load(peer: peer)?.text == "the edit")
    let composer = DraftBeforeEdit(peer: peer, store: reopened)
    composer.resume()
    var restored: Drafts2Text?
    _ = composer.end { text in
      restored = text
      return render(text)
    }
    #expect(restored == Drafts2Text(text: "bold", entities: bold))

    await reopened.flush()
    #expect(Drafts2(database: database).takeTextBeforeEdit(peer: peer) == nil)
  }

  @Test("an edit begun with nothing typed leaves nothing, whatever an earlier one left")
  func emptyDraftReplacesOlder() async {
    let database = AppDatabase.empty()
    let drafts = Drafts2(database: database)
    drafts.keepTextBeforeEdit(peer: peer, Drafts2Text(text: "older"))
    await drafts.flush()

    let reopened = Drafts2(database: database)
    reopened.keepTextBeforeEdit(peer: peer, Drafts2Text(text: ""))
    await reopened.flush()

    #expect(reopened.takeTextBeforeEdit(peer: peer) == nil)
    #expect(Drafts2(database: database).takeTextBeforeEdit(peer: peer) == nil)
  }

  @Test("an edit begun with nothing typed has no draft to give back")
  func nothingTyped() {
    let composer = DraftBeforeEdit(peer: peer, store: Drafts2(database: AppDatabase.empty()))
    composer.begin(typed: NSAttributedString(), text: Drafts2Text(text: ""))

    #expect(composer.end(render: render) == nil)
  }

  @Test("a window with an empty composer leaves the draft the other window keeps", arguments: [true, false])
  func twoWindows(emptyFirst: Bool) {
    let drafts = Drafts2(database: AppDatabase.empty())
    drafts.updateText(peer: peer, text: "hello")
    let typedHere = DraftBeforeEdit(peer: peer, store: drafts)
    let empty = DraftBeforeEdit(peer: peer, store: drafts)
    // Each composer keeps what it has, then shows the edit and saves it as the draft, as the app does.
    let begin = [
      { typedHere.begin(typed: NSAttributedString(string: "hello"), text: Drafts2Text(text: "hello")) },
      { empty.begin(typed: NSAttributedString(), text: Drafts2Text(text: "")) },
    ]
    for start in emptyFirst ? begin.reversed() : begin {
      start()
      drafts.updateText(peer: peer, text: "the edit")
    }

    // A composer opened during the edit has only the store to go by.
    let reopened = DraftBeforeEdit(peer: peer, store: drafts)
    reopened.resume()
    #expect(reopened.end(render: render)?.string == "hello")
    #expect(typedHere.end(render: render)?.string == "hello")
    #expect(empty.end(render: render) == nil)
  }

  @Test("the kept text is not the peer's draft")
  func staysApartFromDraft() {
    let drafts = Drafts2(database: AppDatabase.empty())
    drafts.keepTextBeforeEdit(peer: peer, Drafts2Text(text: "kept"))

    #expect(drafts.load(peer: peer) == nil)
    drafts.clear(peer: peer)
    #expect(drafts.takeTextBeforeEdit(peer: peer)?.text == "kept")
  }

  private func render(_ text: Drafts2Text) -> NSAttributedString { NSAttributedString(string: text.text) }
}
