import Foundation
import GRDB
import struct InlineProtocol.AgentThreadContext
import struct InlineProtocol.MessageEntities
import Testing

@testable import InlineKit

/// Observations that declare their region are fetched on a reader after each commit; `tracking { }` would refetch
/// them on the writer, inside the commit. A declared region has to cover everything its fetch reads, or a change
/// there never reaches the screen. Each test records the region `tracking { }` tracks for the same fetch, over
/// fixtures that take each branch, and checks the declared region covers it.
@Suite("Declared observation regions")
@MainActor
struct ObservedRegionTests {
  @Test("FullChat covers a DM and a subthread")
  func fullChat() throws {
    let db = try makeFixture()
    let peers: [Peer] = [
      .user(id: F.dmPeer), .thread(id: F.publicRoot), .thread(id: F.subthread), .thread(id: F.privateThread),
    ]
    for peer in peers {
      let recorded = try recordedRegion(db) { try FullChatViewModel.fetchChatItem(peer: peer, db: $0) }
      try expectDeclared(FullChatViewModel.observedRegion(peer: peer), covers: recorded, in: db, "\(peer)")
    }
  }

  @Test("Bot chat settings discovery covers a DM, a public subthread and a private thread")
  func botChatSettingsDiscovery() throws {
    let db = try makeFixture()
    for peer in [Peer.user(id: F.bot), .user(id: F.dmPeer), .thread(id: F.subthread), .thread(id: F.privateThread)] {
      let recorded = try recordedRegion(db) { try BotChatSettingsDiscoverySnapshot.fetch($0, peer: peer) }
      let declared = BotChatSettingsDiscoverySnapshot.observedRegion(peer: peer)
      try expectDeclared(declared, covers: recorded, in: db, "\(peer)")
    }
  }

  @Test("Bot chat settings discovery ignores presence and last-message writes")
  func botChatSettingsDiscoveryIgnoresUnrelatedColumns() throws {
    let db = try makeFixture()
    let region = try db.read { db in
      try BotChatSettingsDiscoverySnapshot.observedRegion(peer: .thread(id: F.subthread)).union(db)
    }
    let changed = Changed()
    let observer = DatabaseRegionObservation(tracking: region)
    let cancellable = observer.start(in: db, onError: { Issue.record($0) }, onChange: { _ in changed.count += 1 })
    defer { cancellable.cancel() }

    try db.write { db in
      try User.filter(id: F.member).updateAll(db, Column("online").set(to: true))
      try db.execute(sql: "UPDATE chat SET lastMsgId = NULL WHERE id = ?", arguments: [F.publicRoot])
    }
    #expect(changed.count == 0)

    try db.write { db in _ = try User.filter(id: F.member).updateAll(db, Column("bot").set(to: true)) }
    #expect(changed.count == 1)
  }

  @Test("Chat participants cover a DM, a public subthread and a private thread with a group")
  func chatParticipants() throws {
    let db = try makeFixture()
    for chatId in [F.dmChat, F.subthread, F.privateThread] {
      let recorded = try recordedRegion(db) {
        try ChatParticipantsWithMembersViewModel.participantsSnapshot($0, chatId: chatId)
      }
      let declared = ChatParticipantsWithMembersViewModel.participantsObservedRegion
      try expectDeclared(declared, covers: recorded, in: db, "\(chatId)")
    }
  }

  @Test("Full message covers a reply with media, reactions, an acknowledgement, attachments and a reply thread")
  func fullMessage() throws {
    let db = try makeFixture()
    try addMessageRelations(db)
    for (chatId, messageId) in [(F.dmChat, Int64(2)), (F.dmChat, 1), (F.publicRoot, 1)] {
      let recorded = try recordedRegion(db) {
        try FullMessageQuery(currentUserId: F.me)
          .filter(Column("messageId") == messageId && Column("chatId") == chatId)
          .fetchOne($0)?.message.messageId
      }
      try expectDeclared(FullMessageQuery.observedRegion, covers: recorded, in: db, "\(chatId)/\(messageId)")
    }
  }

  @Test("Forward and widget catalog covers an excluded dialog and a reply thread titled by a document")
  func destinationCatalog() throws {
    let db = try makeFixture()
    try db.write { db in
      try db.execute(
        sql: "INSERT INTO dialogCatalogExclusion (dialogId) VALUES (?)",
        arguments: [Dialog.getDialogId(peerThreadId: F.privateThread)]
      )
      // An untitled reply thread takes its title from the message it hangs off: the public root's first message,
      // which carries document 400.
      try db.execute(
        sql: """
        INSERT INTO chat (id, type, spaceId, parentChatId, parentMessageId, date)
        VALUES (?, 'thread', ?, ?, 1, ?)
        """,
        arguments: [F.replyThread, F.space, F.publicRoot, Date(timeIntervalSince1970: 1_000)]
      )
      try db.execute(
        sql: "INSERT INTO dialog (id, peerThreadId, spaceId, chatId) VALUES (?, ?, ?, ?)",
        arguments: [Dialog.getDialogId(peerThreadId: F.replyThread), F.replyThread, F.space, F.replyThread]
      )
    }
    let recorded = try recordedRegion(db) { try ChatDestinationCatalogSnapshotQuery.fetchAll($0).count }
    for table in ["dialogCatalogExclusion", "document"] {
      #expect(recorded.isModified(byEventsOfKind: .insert(tableName: table)), "the fixture reaches \(table)")
    }
    try expectDeclared(ChatDestinationCatalogSnapshotQuery.observedRegion, covers: recorded, in: db, "catalog")
  }

  @Test("Forward catalog ignores presence writes")
  func destinationCatalogIgnoresPresence() throws {
    let db = try makeFixture()
    let count = try changes(in: db, region: ChatDestinationCatalogSnapshotQuery.observedRegion) { db in
      try User.filter(id: F.dmPeer).updateAll(db, Column("online").set(to: true), Column("lastOnline").set(to: Date()))
    }
    #expect(count == 0)
    let renamed = try changes(in: db, region: ChatDestinationCatalogSnapshotQuery.observedRegion) { db in
      try User.filter(id: F.dmPeer).updateAll(db, Column("firstName").set(to: "Renamed"))
    }
    #expect(renamed == 1)
  }

  @Test("Chat activity covers its dialog and activity rows, and ignores other chats' dialogs")
  func chatActivity() throws {
    let db = try makeFixture()
    try db.write { db in
      try db.execute(
        sql: "INSERT INTO activityItem (chatId, messageId, kind) VALUES (?, 1, 0), (?, 1, 0)",
        arguments: [F.publicRoot, F.subthread]
      )
    }
    for (peer, chatId) in [(Peer.thread(id: F.publicRoot), F.publicRoot), (.user(id: F.dmPeer), F.dmChat)] {
      let recorded = try recordedRegion(db) {
        try ChatActivityNavigator.fetchSnapshot($0, peerId: peer, chatId: chatId).items.count
      }
      try expectDeclared(
        ChatActivityNavigator.observedRegion(peerId: peer, chatId: chatId), covers: recorded, in: db, "\(peer)"
      )
    }
    let region = ChatActivityNavigator.observedRegion(peerId: .thread(id: F.publicRoot), chatId: F.publicRoot)
    let other = try changes(in: db, region: region) { db in
      try db.execute(
        sql: "UPDATE dialog SET unreadCount = 3 WHERE id = ?", arguments: [Dialog.getDialogId(peerThreadId: F.subthread)]
      )
    }
    #expect(other == 0)
    let own = try changes(in: db, region: region) { db in
      try db.execute(
        sql: "UPDATE dialog SET unreadCount = 3 WHERE id = ?", arguments: [Dialog.getDialogId(peerThreadId: F.publicRoot)]
      )
    }
    #expect(own == 1)
  }

  @Test("Agent thread toolbar covers its chat and bot, and ignores presence and other chats")
  func agentThreadToolbar() throws {
    let db = try makeFixture()
    var context = InlineProtocol.AgentThreadContext()
    context.botUserID = F.bot
    try db.write { db in
      try db.execute(
        sql: "UPDATE chat SET agentContext = ? WHERE id = ?",
        arguments: [Chat.serializedAgentContext(context), F.subthread]
      )
      try db.execute(sql: "UPDATE user SET profilePhotoId = 77, badge = 'pro' WHERE id = ?", arguments: [F.bot])
    }
    // The bot comes with its avatar and badge columns, so the toolbar's first frame has the photo identity.
    let bot = try db.read { try AgentThreadToolbarModel.fetchSnapshot($0, chatID: F.subthread).bot }
    #expect(bot?.id == F.bot)
    #expect(bot?.profilePhotoId == 77)
    #expect(bot?.badge == .pro)
    for chatId in [F.subthread, F.dmChat] {
      let recorded = try recordedRegion(db) { try AgentThreadToolbarModel.fetchSnapshot($0, chatID: chatId).chat?.id }
      try expectDeclared(AgentThreadToolbarModel.observedRegion(chatID: chatId), covers: recorded, in: db, "\(chatId)")
    }
    let region = AgentThreadToolbarModel.observedRegion(chatID: F.subthread)
    let unrelated = try changes(in: db, region: region) { db in
      try User.filter(id: F.bot).updateAll(db, Column("online").set(to: true))
      try db.execute(sql: "UPDATE chat SET title = 'Other' WHERE id = ?", arguments: [F.publicRoot])
    }
    #expect(unrelated == 0)
    let own = try changes(in: db, region: region) { db in
      try db.execute(sql: "UPDATE chat SET title = 'Agent' WHERE id = ?", arguments: [F.subthread])
    }
    #expect(own == 1)
    let photo = try changes(in: db, region: region) { db in
      try db.execute(sql: "UPDATE user SET profilePhotoId = 78 WHERE id = ?", arguments: [F.bot])
    }
    #expect(photo == 1)
  }

  @Test("Agent thread toolbar follows a new thread's first message, and no messages after that")
  func agentThreadToolbarOpener() throws {
    let db = try makeFixture()
    let entities = MessageEntities.with {
      $0.entities = [.with {
        $0.type = .mention
        $0.offset = 0
        $0.length = 4
        $0.mention = .with { $0.userID = F.bot }
      }]
    }
    try db.write { db in
      try db.execute(
        sql: "UPDATE message SET text = '@Bot hi', entities = ? WHERE chatId = ?", arguments: [entities, F.subthread]
      )
    }
    let following = try db.read { try AgentThreadToolbarModel.fetchSnapshot($0, chatID: F.subthread).followingBotUserIDs }
    #expect(following == [F.bot])
    let recorded = try recordedRegion(db) { try AgentThreadToolbarModel.fetchSnapshot($0, chatID: F.subthread).chat?.id }
    let region = AgentThreadToolbarModel.observedRegion(chatID: F.subthread)
    try expectDeclared(region, covers: recorded, in: db, "first message")

    let edit: (Database) throws -> Void = { db in
      try db.execute(sql: "UPDATE message SET text = 'hi' WHERE chatId = ?", arguments: [F.subthread])
    }
    #expect(try changes(in: db, region: region, edit) == 1)
    try db.write { db in
      try db.execute(
        sql: "INSERT INTO message (messageId, chatId, fromId, date, text, peerThreadId) VALUES (2, ?, ?, ?, 'ok', ?)",
        arguments: [F.subthread, F.bot, Date(timeIntervalSince1970: 1_001), F.subthread]
      )
      try db.execute(sql: "UPDATE chat SET lastMsgId = 2 WHERE id = ?", arguments: [F.subthread])
    }
    #expect(try changes(in: db, region: region, edit) == 0)
  }

  /// Commits `write` and counts how many times a region observation of `region` fires.
  private func changes(
    in db: DatabaseQueue,
    region declared: [any DatabaseRegionConvertible],
    _ write: (Database) throws -> Void
  ) throws -> Int {
    let region = try db.read { try declared.union($0) }
    let changed = Changed()
    let observer = DatabaseRegionObservation(tracking: region)
    let cancellable = observer.start(in: db, onError: { Issue.record($0) }, onChange: { _ in changed.count += 1 })
    defer { cancellable.cancel() }
    try db.write(write)
    return changed.count
  }

  // MARK: - Recording

  private final class Recorded: @unchecked Sendable {
    var region: DatabaseRegion?
  }

  private final class Changed: @unchecked Sendable {
    var count = 0
  }

  /// The region `tracking { fetch }` tracks after its first fetch.
  private func recordedRegion<Value: Sendable>(
    _ db: DatabaseQueue,
    _ fetch: @escaping @Sendable (Database) throws -> Value
  ) throws -> DatabaseRegion {
    let recorded = Recorded()
    let cancellable = ValueObservation
      .tracking(fetch)
      .handleEvents(willTrackRegion: { recorded.region = $0 })
      .start(in: db, scheduling: .immediate, onError: { Issue.record($0) }, onChange: { _ in })
    cancellable.cancel()
    let region = try #require(recorded.region)
    #expect(!region.isEmpty)
    return region
  }

  private func expectDeclared(
    _ declared: [any DatabaseRegionConvertible],
    covers recorded: DatabaseRegion,
    in db: DatabaseQueue,
    _ label: String
  ) throws {
    let region = try db.read { try declared.union($0) }
    #expect(region.union(recorded) == region, "\(label): declared \(region) does not cover recorded \(recorded)")
  }

  // MARK: - Fixture

  private func makeFixture() throws -> DatabaseQueue {
    let queue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123"))
    _ = try AppDatabase(queue)
    try queue.write { db in
      let date = Date(timeIntervalSince1970: 1_000)
      for (id, isBot) in [(F.me, false), (F.dmPeer, false), (F.bot, true), (F.member, false), (F.groupMember, false)] {
        try db.execute(
          sql: "INSERT INTO user (id, firstName, date, bot) VALUES (?, ?, ?, ?)",
          arguments: [id, "User \(id)", date, isBot]
        )
      }
      try db.execute(
        sql: "INSERT INTO file (id, fileType, profileForUserId) VALUES ('f2', 'photo', ?)",
        arguments: [F.dmPeer]
      )
      try db.execute(sql: "INSERT INTO userFocus (userId, focused) VALUES (?, 1)", arguments: [F.dmPeer])

      try db.execute(sql: "INSERT INTO space (id, name, date) VALUES (?, 'Space', ?)", arguments: [F.space, date])
      for (id, userId) in [(1, F.me), (2, F.member), (3, F.groupMember), (4, F.bot)] {
        try db.execute(
          sql: "INSERT INTO member (id, userId, spaceId, date, role) VALUES (?, ?, ?, ?, 'member')",
          arguments: [id, userId, F.space, date]
        )
      }
      try db.execute(
        sql: "INSERT INTO userGroup (id, spaceId, name, date) VALUES (?, ?, 'Group', ?)",
        arguments: [F.group, F.space, date]
      )
      try db.execute(
        sql: "INSERT INTO userGroupMember (groupId, userId) VALUES (?, ?)",
        arguments: [F.group, F.groupMember]
      )

      try db.execute(sql: "INSERT INTO photo (id, photoId, date, format) VALUES (1, 300, ?, 'jpeg')", arguments: [date])
      try db.execute(sql: "INSERT INTO photoSize (photoId, type, width, height) VALUES (1, 'x', 10, 10)")
      try db.execute(
        sql: "INSERT INTO document (documentId, date, fileName) VALUES (400, ?, 'a.pdf')",
        arguments: [date]
      )

      // chat, peerUserId, type, spaceId, isPublic, parentChatId
      let chats: [(Int64, Int64?, String, Int64?, Bool?, Int64?)] = [
        (F.dmChat, F.dmPeer, "private", nil, nil, nil),
        (F.publicRoot, nil, "thread", F.space, true, nil),
        (F.subthread, nil, "thread", F.space, nil, F.publicRoot),
        (F.privateThread, nil, "thread", F.space, false, nil),
      ]
      for (id, peerUserId, type, spaceId, isPublic, parentChatId) in chats {
        try db.execute(
          sql: """
          INSERT INTO chat (id, peerUserId, type, spaceId, isPublic, parentChatId, title, date, lastMsgId)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
          """,
          arguments: [id, peerUserId, type, spaceId, isPublic, parentChatId, "Chat \(id)", date]
        )
        try db.execute(
          sql: """
          INSERT INTO message (messageId, chatId, fromId, date, text, peerUserId, peerThreadId, photoId, documentId)
          VALUES (1, ?, ?, ?, 'hello', ?, ?, 300, 400)
          """,
          arguments: [id, peerUserId ?? F.member, date, peerUserId, peerUserId == nil ? id : nil]
        )
        try db.execute(
          sql: "INSERT INTO translation (messageId, chatId, translation, language, date) VALUES (1, ?, 'hi', 'de', ?)",
          arguments: [id, date]
        )
        let dialogId = peerUserId.map { Dialog.getDialogId(peerUserId: $0) } ?? Dialog.getDialogId(peerThreadId: id)
        try db.execute(
          sql: "INSERT INTO dialog (id, peerUserId, peerThreadId, spaceId, chatId) VALUES (?, ?, ?, ?, ?)",
          arguments: [dialogId, peerUserId, peerUserId == nil ? id : nil, spaceId, id]
        )
      }
      let participants = [(F.publicRoot, F.me), (F.subthread, F.bot), (F.privateThread, F.me), (F.privateThread, F.bot)]
      for (chatId, userId) in participants {
        try db.execute(
          sql: "INSERT INTO chatParticipant (chatId, userId, date) VALUES (?, ?, ?)",
          arguments: [chatId, userId, date]
        )
      }
      try db.execute(
        sql: "INSERT INTO chatParticipantGroup (chatId, groupId, date) VALUES (?, ?, ?)",
        arguments: [F.privateThread, F.group, date]
      )
    }
    return queue
  }
}

/// A reply in the DM that carries every relation `MessageBundleLoader` reads: the replied-to message, a video
/// with a thumbnail, a file, a reaction, a translation, an acknowledgement, attachments with an external task
/// and a link preview, and a reply thread under it.
private func addMessageRelations(_ queue: DatabaseQueue) throws {
  try queue.write { db in
    let date = Date(timeIntervalSince1970: 2_000)
    try db.execute(
      sql: "INSERT INTO video (id, videoId, date, thumbnailPhotoId) VALUES (1, 500, ?, 1)", arguments: [date]
    )
    try db.execute(sql: "INSERT INTO file (id, fileType) VALUES ('f3', 'document')")
    try db.execute(
      sql: """
      INSERT INTO message (messageId, chatId, fromId, date, text, peerUserId, out, repliedToMessageId, videoId, fileId)
      VALUES (2, ?, ?, ?, 'reply', ?, 1, 1, 500, 'f3')
      """,
      arguments: [F.dmChat, F.me, date, F.dmPeer]
    )
    try db.execute(
      sql: "INSERT INTO reaction (id, messageId, userId, chatId, emoji, date) VALUES (900, 2, ?, ?, '👍', ?)",
      arguments: [F.member, F.dmChat, date]
    )
    try db.execute(
      sql: "INSERT INTO translation (messageId, chatId, translation, language, date) VALUES (2, ?, 'antwort', 'de', ?)",
      arguments: [F.dmChat, date]
    )
    try db.execute(
      sql: "INSERT INTO acknowledgement (chatId, userId, maxId) VALUES (?, ?, 2)",
      arguments: [F.dmChat, F.dmPeer]
    )
    try db.execute(
      sql: """
      INSERT INTO externalTask (id, application, taskId, status, title)
      VALUES (600, 'linear', 'T-1', 'todo', 'Task')
      """
    )
    try db.execute(sql: "INSERT INTO urlPreview (id, url, photoId) VALUES (700, 'https://inline.chat', 300)")
    let globalId = try Int64.fetchOne(
      db, sql: "SELECT globalId FROM message WHERE chatId = ? AND messageId = 2", arguments: [F.dmChat]
    )
    try db.execute(
      sql: """
      INSERT INTO attachment (messageId, externalTaskId, urlPreviewId, attachmentId)
      VALUES (?, 600, NULL, 800), (?, NULL, 700, 801)
      """,
      arguments: [globalId, globalId]
    )
    try db.execute(
      sql: """
      INSERT INTO chat (id, type, title, date, parentChatId, parentMessageId)
      VALUES (101, 'thread', 'Replies', ?, ?, 2)
      """,
      arguments: [date, F.dmChat]
    )
  }
}

/// Fixture ids.
private enum F {
  static let me: Int64 = 1
  static let dmPeer: Int64 = 2
  static let bot: Int64 = 3
  static let member: Int64 = 4
  static let groupMember: Int64 = 5
  static let space: Int64 = 10
  static let group: Int64 = 20
  static let dmChat: Int64 = 100
  static let publicRoot: Int64 = 200
  static let subthread: Int64 = 201
  static let privateThread: Int64 = 300
  static let replyThread: Int64 = 202
}

private extension [any DatabaseRegionConvertible] {
  func union(_ db: Database) throws -> DatabaseRegion {
    try reduce(into: DatabaseRegion()) { $0.formUnion(try $1.databaseRegion(db)) }
  }
}
