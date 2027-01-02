import Foundation
import GRDB
import InlineKit
@testable import InlineMacUI
import Testing

/// The Mac message list's rows, over the real view model with its own database and publisher.
@Suite("Chat rows")
@MainActor
struct ChatRowListViewModelTests {
  /// An open chat of 12 messages that records how each change reached its rows.
  @MainActor
  private final class OpenChat {
    let fixture: DebugChatFixture
    let model: ChatRowListViewModel
    var changes: [ChatRowListViewModel.UpdateKind] = []

    /// Messages with a server ID up to `clearedUpTo` are behind the cleared boundary.
    init(clearedUpTo: Int64?) throws {
      fixture = try DebugChatFixture(messageCount: 12, dense: true)
      model = ChatRowListViewModel(
        progressiveViewModel: MessagesProgressiveViewModel(
          peer: fixture.peer, chatId: fixture.chatId, database: fixture.database, publisher: fixture.publisher,
          currentUserId: fixture.currentUserId
        ),
        collapsedMaxId: clearedUpTo
      )
      model.observe { [weak self] update in
        guard let self else { return }
        changes.append(model.apply(update))
      }
    }

    func stableId(_ messageId: Int64) throws -> Int64 {
      try #require(model.messages.first { $0.message.messageId == messageId }).id
    }
  }

  @Test("A send and its confirmation come as row changes, never a reload, with or without cleared history",
        arguments: [nil, 8] as [Int64?])
  func sendAndConfirmation(clearedUpTo: Int64?) async throws {
    let chat = try OpenChat(clearedUpTo: clearedUpTo)
    defer { chat.model.dispose() }
    #expect(chat.model.rows.contains(.collapsedHistory) == (clearedUpTo != nil))
    #expect(chat.model.messages.count == 12 - (clearedUpTo ?? 0))

    try await chat.fixture.sendAndAcknowledge(text: "forget it", after: .milliseconds(1))
    let sent = try #require(chat.model.messages.last)
    let row = try #require(chat.model.rows.firstIndex(of: .message(id: sent.id)))
    #expect(sent.message.text == "forget it" && sent.message.status == .sent)
    // An insert is what the list animates; a reload names no row, so nothing moves and nothing is redrawn.
    // The server's ID can regroup the message with the one above it, so that one is redrawn as well.
    #expect(chat.changes == [.insert(IndexSet(integer: row)), .reloadRows(IndexSet(integersIn: row - 1 ... row))])
    #expect(chat.model.contentVersion(forMessageStableId: sent.id) != 0)
  }

  @Test("A change to a cleared message leaves the rows alone")
  func changeBehindTheBoundary() throws {
    let chat = try OpenChat(clearedUpTo: 8)
    defer { chat.model.dispose() }
    let rows = chat.model.rows
    try chat.fixture.editFromComposer(messageId: 3, text: "edited")
    #expect(chat.changes == [.none])
    #expect(chat.model.rows == rows)
  }

  @Test("Messages read again carry a new content version only where their content changed")
  func contentVersionsFollowRereads() throws {
    let chat = try OpenChat(clearedUpTo: nil)
    defer { chat.model.dispose() }
    let edited = try chat.stableId(10), untouched = try chat.stableId(11)
    // Saved without being published, then read by a jump: nothing names the change.
    _ = try chat.fixture.database.dbWriter.write { db in
      try Message.filter(Column("messageId") == 10).updateAll(db, Column("text").set(to: "edited elsewhere"))
    }
    try #require(chat.model.loadLocalWindowAroundMessage(messageId: 11, publish: false))
    _ = chat.model.syncFromViewModelAfterManualMutation()
    #expect(chat.model.messages.first { $0.id == edited }?.message.text == "edited elsewhere")
    #expect(chat.model.contentVersion(forMessageStableId: edited) != 0)
    #expect(chat.model.contentVersion(forMessageStableId: untouched) == 0)
  }
}
