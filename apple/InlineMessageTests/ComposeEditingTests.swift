import Foundation
import InlineProtocol
import os
import Testing
@testable import InlineIOS
@testable import InlineKit
@testable import TextProcessing
import UIKit

/// An edit belongs to the composer that began it. The draft it set aside is always kept, and nothing typed
/// after the edit is gone can replace the edited message.
@Suite("Editing a message in the composer", .serialized)
@MainActor
struct ComposeEditingTests {
  private let peer = InlineKit.Peer.user(id: 9_100_640)

  @Test("A chat opened again has the draft and an ordinary Send, not the edit")
  func editEndsWithItsComposer() async throws {
    let saves = DraftSaves()
    let first = makeCompose(draft: "My separate draft", saves: saves)
    first.beginEditing(message(1, "Original message"))
    #expect(first.isEditing)
    #expect(first.textView.text == "Original message")
    #expect(first.sendButton.accessibilityLabel == String(localized: "Save"))
    first.textView.text = "Original message, amended"
    // What leaving the chat does.
    first.saveDraft()

    let second = makeCompose(draft: nil, saves: saves)
    #expect(!second.isEditing)
    #expect(second.sendButton.accessibilityLabel == String(localized: "Send"))
    // The draft's save runs in the background; the edited text must never be what it saves.
    for _ in 0 ..< 200 where saves.texts.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
    #expect(Set(saves.texts) == ["My separate draft"])
    #expect(saves.clears == 0)
    #expect(second.loadDraft(from: .with { $0.text = "My separate draft" }))
    #expect(second.textView.text == "My separate draft")
  }

  @Test("Cancel puts the draft back and never clears it", arguments: ["My separate draft", ""])
  func cancelRestoresDraft(draft: String) async throws {
    let saves = DraftSaves()
    let compose = makeCompose(draft: draft, saves: saves)
    compose.beginEditing(message(1, "Original message"))
    compose.dismissEmbed(mode: .edit)
    await nextMainTurn()
    #expect(!compose.isEditing)
    #expect(compose.textView.text == draft)
    #expect(compose.sendButton.accessibilityLabel == String(localized: "Send"))
    if !draft.isEmpty { #expect(saves.clears == 0) }
  }

  @Test("Cancel without an edit leaves the draft alone")
  func cancelWithoutEdit() async {
    let compose = makeCompose(draft: "My separate draft", saves: DraftSaves())
    compose.dismissEmbed(mode: .edit)
    await nextMainTurn()
    #expect(compose.textView.text == "My separate draft")
  }

  @Test("Moving from one edit to another keeps the first draft", arguments: [false, true])
  func secondEdit(afterCancel: Bool) async {
    let compose = makeCompose(draft: "My separate draft", saves: DraftSaves())
    compose.beginEditing(message(1, "First message"))
    // The next edit can begin before the cancelled one has put the draft back.
    if afterCancel { compose.dismissEmbed(mode: .edit) }
    compose.beginEditing(message(2, "Second message"))
    await nextMainTurn()
    #expect(compose.editingMessageId == 2)
    #expect(compose.textView.text == "Second message")
    compose.dismissEmbed(mode: .edit)
    await nextMainTurn()
    #expect(compose.textView.text == "My separate draft")
  }

  @Test("A draft from another device can't land in an emptied edit")
  func remoteDraftDuringEdit() {
    let compose = makeCompose(draft: "", saves: DraftSaves())
    compose.beginEditing(message(1, "Original message"))
    compose.textView.text = ""
    #expect(!compose.loadDraft(from: .with { $0.text = "From my other device" }))
    #expect(compose.textView.text.isEmpty)
    #expect(compose.editingMessageId == 1)
  }

  @Test("An edit saved by an older version is ignored and its reply kept")
  func olderSavedState() throws {
    let saved = Data(#"{"editingMessageId":138,"replyingMessageId":137}"#.utf8)
    let state = try JSONDecoder().decode(ChatState.State.self, from: saved)
    #expect(state.replyingMessageId == 137)
    let again = try #require(String(data: JSONEncoder().encode(state), encoding: .utf8))
    #expect(!again.contains("editing"))
  }

  /// Ending an edit puts the draft back on the next turn of the main queue.
  private func nextMainTurn() async {
    await withCheckedContinuation { continuation in
      DispatchQueue.main.async { continuation.resume() }
    }
  }

  private func message(_ id: Int64, _ text: String) -> FullMessage {
    var message = MessageTestFixtures.compactText()
    message.message.messageId = id
    message.message.text = text
    return message
  }

  private func makeCompose(draft: String?, saves: DraftSaves) -> ComposeView {
    let drafts = Drafts()
    let persistence = DraftPersistenceClient(
      registerIntent: { drafts.registerIntent(for: $0, kind: $1) },
      isLatestIntent: { drafts.isLatestIntent($0) },
      update: { _, text, _, _ in saves.save(text); return true },
      clear: { _, _ in saves.clear(); return true }
    )
    let compose = ComposeView(
      frame: CGRect(x: 0, y: 0, width: 390, height: 100),
      draftManager: DraftManager(debounceDelay: 2, persistence: persistence)
    )
    compose.peerId = peer
    compose.chatId = 9_100_640
    if let draft, !draft.isEmpty {
      compose.textView.text = draft
      // What typing does: only a typed draft is saved.
      compose.startDraftSaveTimer()
    }
    compose.updateSendButtonVisibility()
    return compose
  }
}

private final class DraftSaves: Sendable {
  private let state = OSAllocatedUnfairLock(initialState: (texts: [String](), clears: 0))

  var texts: [String] { state.withLock { $0.texts } }
  var clears: Int { state.withLock { $0.clears } }

  func save(_ text: String) { state.withLock { $0.texts.append(text) } }
  func clear() { state.withLock { $0.clears += 1 } }
}
