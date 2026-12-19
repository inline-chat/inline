import Auth
import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

public struct CreateSubthreadTransaction: Transaction2 {
  private var log = Log.scoped("Transactions/CreateSubthread")

  public var method: InlineProtocol.Method = .createSubthread
  public var context: Context
  public var type: TransactionKindType = .mutation()

  /// The server keeps one reply thread per parent message and returns it when asked again, so a
  /// creation whose answer was lost with the connection can be sent again.
  public var reconnectReplayPolicy: TransactionReconnectPolicy? {
    context.parentMessageId == nil ? .neverReplay : .replaySafe
  }

  public struct Context: Sendable, Codable {
    public var parentChatId: Int64
    public var parentMessageId: Int64?
    public var title: String?
    public var description: String?
    public var emoji: String?
    public var participants: [Int64]
    public var agentContext: Data?
    /// Server-issued id claimed on creation. With it, the thread exists locally
    /// under its final id before the server responds.
    public var reservedChatId: Int64?
  }

  enum CodingKeys: String, CodingKey {
    case context
  }

  public init(
    parentChatId: Int64,
    parentMessageId: Int64?,
    title: String? = nil,
    description: String? = nil,
    emoji: String? = nil,
    participants: [Int64] = [],
    agentContext: InlineProtocol.AgentThreadContext? = nil,
    reservedChatId: Int64? = nil
  ) {
    context = Context(
      parentChatId: parentChatId,
      parentMessageId: parentMessageId,
      title: title,
      description: description,
      emoji: emoji,
      participants: participants,
      agentContext: Chat.serializedAgentContext(agentContext),
      reservedChatId: reservedChatId
    )
  }

  public func input(from context: Context) -> InlineProtocol.RpcCall.OneOf_Input? {
    .createSubthread(.with {
      $0.parentChatID = context.parentChatId
      if let parentMessageId = context.parentMessageId {
        $0.parentMessageID = parentMessageId
      }
      if let title = context.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
        $0.title = title
      }
      if let description = context.description?.trimmingCharacters(in: .whitespacesAndNewlines),
         !description.isEmpty
      {
        $0.description_p = description
      }
      if let emoji = context.emoji?.trimmingCharacters(in: .whitespacesAndNewlines), !emoji.isEmpty {
        $0.emoji = emoji
      }
      $0.participants = context.participants.map { userId in
        InputChatParticipant.with { $0.userID = userId }
      }
      if let data = context.agentContext,
         let agentContext = try? InlineProtocol.AgentThreadContext(serializedBytes: data)
      {
        $0.agentContext = agentContext
      }
      if let reservedChatId = context.reservedChatId {
        $0.reservedChatID = reservedChatId
      }
    })
  }

  // Dependents (history, first sends) wait on `.chatCreated(reservedChatId)`.
  // Not marking it satisfied here makes them consult the database instead: the
  // confirmed chat satisfies it, while a reservation that lost the race to an
  // existing reply thread is deleted locally and fails them.
  public var satisfiedBlockersOnSuccess: [TransactionBlocker] { [] }

  public func optimistic() async {
    guard context.reservedChatId != nil else { return }
    do {
      let currentUserId = Auth.shared.getCurrentUserId()
      let moved = try await AppDatabase.shared.dbWriter.write { db in
        try saveOptimisticState(db, currentUserId: currentUserId)
      }
      if let reservedChatId = context.reservedChatId {
        await Self.finishMove(from: moved, to: reservedChatId)
      }
    } catch {
      log.error("Failed to create optimistic subthread", error: error)
    }
  }

  /// Returns the earlier shells whose content the new one took over.
  @discardableResult
  func saveOptimisticState(_ db: Database, currentUserId: Int64?) throws -> [Int64] {
    guard let reservedChatId = context.reservedChatId,
          let parentChat = try Chat.fetchOne(db, key: context.parentChatId)
    else { return [] }

    let title = context.title?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasTitle = title?.isEmpty == false
    let chat = Chat(
      id: reservedChatId,
      date: Date(),
      type: .thread,
      title: hasTitle ? title : nil,
      spaceId: parentChat.spaceId,
      emoji: context.emoji,
      isPublic: parentChat.isPublic,
      createdBy: currentUserId,
      isUntitled: hasTitle ? nil : true,
      parentChatId: context.parentChatId,
      parentMessageId: context.parentMessageId,
      createState: .pending,
      agentContext: context.agentContext
    )
    var dialog = Dialog(optimisticForChat: chat)
    // Matches the server: an opened reply thread stays out of the chat list.
    dialog.chatListHidden = true

    try chat.save(db)
    try dialog.save(db)

    // An earlier attempt that failed may hold messages and a draft. Nothing else leads back to it.
    return try otherShells(db, than: reservedChatId).filter { shellId in
      do {
        try Self.moveShell(db, from: shellId, to: reservedChatId)
        return true
      } catch let error as MoveError {
        log.error("Kept an earlier shell that could not be moved", error: error)
        return false
      }
    }
  }

  /// Local threads for the same message that the server hasn't confirmed.
  private func otherShells(_ db: Database, than chatId: Int64) throws -> [Int64] {
    guard let parentMessageId = context.parentMessageId else { return [] }
    return try Chat
      .filter(Chat.Columns.parentChatId == context.parentChatId && Chat.Columns.parentMessageId == parentMessageId)
      .filter(Chat.Columns.createState != nil && Chat.Columns.id != chatId)
      .select(Chat.Columns.id, as: Int64.self)
      .fetchAll(db)
  }

  public func validateOptimisticState() async -> Bool {
    guard let reservedChatId = context.reservedChatId else { return true }
    do {
      return try await AppDatabase.shared.reader.read { db in
        try Chat.fetchOne(db, key: reservedChatId) != nil
      }
    } catch {
      log.error("Failed to validate optimistic subthread", error: error)
      return false
    }
  }

  public func apply(_ result: RpcResult.OneOf_Result?) async throws(TransactionExecutionError) {
    guard case let .createSubthread(response) = result, response.hasChat else {
      throw TransactionExecutionError.invalid
    }

    let redirectedFrom = context.reservedChatId.flatMap { $0 == response.chat.id ? nil : $0 }
    // Its latest text may not be saved yet. Asked first, so that it moves in the same write.
    let openDraft = if let redirectedFrom {
      await OpenComposerDraftRequest.send(for: .thread(id: redirectedFrom))
    } else {
      MessageDraft?.none
    }
    do {
      let moved = try await AppDatabase.shared.dbWriter.write { db -> [Int64] in
        var chat = Chat(from: response.chat)
        // A thread that already existed names a last message this device may not have yet.
        try chat.saveWithValidLastMsg(db, keepingLocalLastMessage: true)

        if response.hasDialog {
          _ = try response.dialog.saveFull(db)
        }

        // The returned anchor is owned by the parent bucket. Creation's
        // child metadata does not witness its freshness; parent navigation
        // hydrates through the parent's guarded getMessages/history path.

        // Save the target before moving rows, so its foreign keys exist. Queued
        // sends keep their old dependency and fail; the moved rows are explicit retries.
        var shells = try otherShells(db, than: chat.id)
        if let redirectedFrom, !shells.contains(redirectedFrom) {
          // Already moved, but a screen may still need to follow.
          shells.append(redirectedFrom)
        }
        for shellId in shells {
          try Self.moveShell(
            db, from: shellId, to: chat.id, openDraft: shellId == redirectedFrom ? openDraft : nil
          )
        }
        return shells
      }
      await Self.finishMove(from: moved, to: response.chat.id)
    } catch {
      log.error("Failed to save createSubthread result", error: error)
      throw TransactionExecutionError.invalid
    }
  }

  public func failed(error: TransactionError2) async {
    log.error("Failed to create subthread", error: error)
    await markOptimisticCreationFailed()
  }

  public func commitOutcomeUnknown() async {
    log.warning("Subthread creation outcome is unknown; retaining the local shell as failed")
    await markOptimisticCreationFailed()
  }

  public func cancelled() async {
    guard let reservedChatId = context.reservedChatId else { return }
    do {
      try await AppDatabase.shared.dbWriter.write { db in
        try Self.removeCancelledShell(db, chatId: reservedChatId)
      }
    } catch {
      log.error("Failed to remove cancelled optimistic subthread", error: error)
    }
  }

  static func removeCancelledShell(_ db: Database, chatId: Int64) throws {
    guard var chat = try Chat.fetchOne(db, key: chatId), chat.createState == .pending else { return }
    // It may have taken over an earlier shell's content. As a failed one, the next attempt does too.
    guard try Message.filter(Message.Columns.chatId == chatId).isEmpty(db),
          try dialogDraft(db, chatId: chatId)?.isEmpty ?? true
    else {
      chat.createState = .failed
      try chat.update(db)
      return
    }
    try Dialog.deleteOne(db, key: Dialog.getDialogId(peerThreadId: chatId))
    try Chat.deleteOne(db, key: chatId)
  }

  private func markOptimisticCreationFailed() async {
    guard let reservedChatId = context.reservedChatId else { return }
    do {
      _ = try await AppDatabase.shared.dbWriter.write { db in
        try Chat
          .filter(Chat.Columns.id == reservedChatId)
          .updateAll(db, Chat.Columns.createState.set(to: ChatCreateState.failed.rawValue))
      }
    } catch {
      log.error("Failed to mark subthread creation as failed", error: error)
    }
  }

  /// Moves what a local shell holds into the thread that replaces it, then removes the shell.
  /// Unsent messages become failed rows there, to retry: sends still queued name the deleted
  /// shell, so they fail their `.chatCreated` dependency instead of posting twice.
  /// `openDraft`, the text in the shell's open composer, replaces the shell's saved draft.
  static func moveShell(
    _ db: Database, from chatId: Int64, to targetChatId: Int64, openDraft: MessageDraft? = nil
  ) throws {
    let unsent = try Message
      .filter(Message.Columns.chatId == chatId)
      .order(Message.Columns.date.asc, Message.Columns.globalId.asc)
      .fetchAll(db)
    guard let target = try Chat.fetchOne(db, key: targetChatId) else { throw MoveError.targetMissing }
    for message in unsent {
      guard message.messageId < 0, message.out == true,
            message.status == .sending || message.status == .failed
      else { throw MoveError.unexpectedMessage }
      // The local key is per chat and uses ON CONFLICT REPLACE. Never let an
      // improbable negative-ID collision erase a different target message.
      guard try Message.fetchOne(db, key: ["messageId": message.messageId, "chatId": targetChatId]) == nil else {
        throw MoveError.messageIdentityConflict
      }
    }
    // The shell's reference to its last message is a key on (id, lastMsgId): moving that message
    // would also change the shell's id. Clear it first.
    try Chat.filter(Chat.Columns.id == chatId).updateAll(db, Chat.Columns.lastMsgId.set(to: nil))
    for var message in unsent {
      message.chatId = targetChatId
      message.peerThreadId = targetChatId
      message.peerUserId = nil
      message.status = .failed
      try message.update(db)
      try Chat.updateLastMsgId(db, chatId: targetChatId, lastMsgId: message.messageId, date: message.date)
    }

    if let shellDraft = try openDraft ?? dialogDraft(db, chatId: chatId), !shellDraft.isEmpty {
      if try Dialog.fetchOne(db, key: Dialog.getDialogId(peerThreadId: targetChatId)) == nil {
        var dialog = Dialog(optimisticForChat: target)
        dialog.chatListHidden = true
        try dialog.save(db)
      }
      let drafts = try [shellDraft, dialogDraft(db, chatId: targetChatId)].compactMap(\.self)
      if let draft = joinedDraft(drafts) {
        try Drafts.shared.save(db, peerId: .thread(id: targetChatId), draft: draft)
      }
    }
    try Dialog.deleteOne(db, key: Dialog.getDialogId(peerThreadId: chatId))
    try Chat.deleteOne(db, key: chatId)
  }

  /// After the write that moved shells: macOS keeps drafts apart from the dialog, and open screens
  /// and navigation history follow.
  private static func finishMove(from shellIds: [Int64], to chatId: Int64) async {
    #if os(macOS)
    for shellId in shellIds {
      moveDraft(from: shellId, to: chatId)
    }
    #endif
    await MainActor.run {
      for shellId in shellIds {
        let redirect = ReplyThreadRedirect(reservedChatId: shellId, chatId: chatId)
        NotificationCenter.default.post(name: ReplyThreadRedirect.notification, object: redirect)
      }
    }
  }

  private enum MoveError: Error {
    case targetMissing
    case unexpectedMessage
    case messageIdentityConflict
  }

  private static func dialogDraft(_ db: Database, chatId: Int64) throws -> MessageDraft? {
    try Dialog.fetchOne(db, key: Dialog.getDialogId(peerThreadId: chatId))?.draftMessage.map {
      MessageDraft(text: $0.text, entities: $0.hasEntities ? $0.entities : nil)
    }
  }

  /// Joins drafts in order, shifting each one's formatting to its place in the joined text.
  static func joinedDraft(_ drafts: [MessageDraft]) -> MessageDraft? {
    let parts = drafts.filter { !$0.isEmpty }
    guard !parts.isEmpty else { return nil }
    var entities: [InlineProtocol.MessageEntity] = []
    var offset: Int64 = 0
    for part in parts {
      entities += (part.entities?.entities ?? []).map { entity in
        var entity = entity
        entity.offset += offset
        return entity
      }
      offset += Int64(part.text.utf16.count) + 2
    }
    return MessageDraft(
      text: parts.map(\.text).joined(separator: "\n\n"),
      entities: entities.isEmpty ? nil : MessageEntities.with { $0.entities = entities }
    )
  }

  /// Carries the composer draft and its attachments into the thread that replaces the shell.
  static func moveDraft(from reservedChatId: Int64, to chatId: Int64, drafts: Drafts2 = .shared) {
    let reservedPeer = Peer.thread(id: reservedChatId)
    let targetPeer = Peer.thread(id: chatId)
    let reservedDraft = drafts.load(peer: reservedPeer)
    let draftParts = [reservedDraft, drafts.load(peer: targetPeer)].compactMap { draft in
      draft.map { MessageDraft(text: $0.text, entities: $0.entities) }
    }
    if let joined = joinedDraft(draftParts) {
      let revision = drafts.updateText(peer: targetPeer, text: joined.text)
      drafts.updateEntities(peer: targetPeer, entities: joined.entities, forRevision: revision)
    }
    for attachment in reservedDraft?.attachments ?? [] {
      drafts.appendAttachment(peer: targetPeer, media: attachment.media, id: attachment.id)
    }
    drafts.clear(peer: reservedPeer)
  }
}

/// Posted on the main thread when a reserved reply thread resolves to a different,
/// already existing thread. Windows showing the reserved id should switch to `chatId`.
public struct ReplyThreadRedirect: Sendable, Equatable {
  public static let notification = Notification.Name("inline.replyThreadRedirect")

  public let reservedChatId: Int64
  public let chatId: Int64
}

/// Asks the composer open on a chat for its text, which may not be saved yet.
@MainActor
public final class OpenComposerDraftRequest {
  public static let notification = Notification.Name("inline.openComposerDraftRequest")

  public let peer: Peer
  /// Nil when no composer is open; empty text when the open one is empty.
  private(set) var draft: MessageDraft?

  private init(peer: Peer) {
    self.peer = peer
  }

  /// With the chat open in several windows, the one with text in it answers.
  public func answer(_ draft: MessageDraft) {
    if self.draft?.text.isEmpty != false {
      self.draft = draft
    }
  }

  static func send(for peer: Peer) -> MessageDraft? {
    let request = OpenComposerDraftRequest(peer: peer)
    NotificationCenter.default.post(name: notification, object: request)
    return request.draft
  }
}

public extension Transaction2 where Self == CreateSubthreadTransaction {
  static func createSubthread(
    parentChatId: Int64,
    parentMessageId: Int64?,
    title: String? = nil,
    description: String? = nil,
    emoji: String? = nil,
    participants: [Int64] = [],
    agentContext: InlineProtocol.AgentThreadContext? = nil,
    reservedChatId: Int64? = nil
  ) -> CreateSubthreadTransaction {
    CreateSubthreadTransaction(
      parentChatId: parentChatId,
      parentMessageId: parentMessageId,
      title: title,
      description: description,
      emoji: emoji,
      participants: participants,
      agentContext: agentContext,
      reservedChatId: reservedChatId
    )
  }
}
