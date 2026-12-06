import Auth
import Combine
import Foundation
import GRDB
import InlineProtocol
import Logger
import SwiftUI
import QuartzCore
import RealtimeV2

public struct FullAttachment: FetchableRecord, Identifiable, Codable, Hashable, PersistableRecord,
  TableRecord,
  Sendable, Equatable
{
  public var id: Int64 {
    attachment.id ?? 0
  }

  public var attachment: Attachment
  public var externalTask: ExternalTask?
  public var urlPreview: UrlPreview?
  public var photoInfo: PhotoInfo?
  public var authorPhotoInfo: PhotoInfo?
  public var userInfo: UserInfo?

  enum CodingKeys: String, CodingKey {
    case attachment
    case externalTask
    case urlPreview
    case userInfo
    case photoInfo
    case authorPhotoInfo
  }

  public init(
    attachment: Attachment,
    externalTask: ExternalTask? = nil,
    urlPreview: UrlPreview? = nil,
    photoInfo: PhotoInfo? = nil,
    authorPhotoInfo: PhotoInfo? = nil,
    userInfo: UserInfo? = nil
  ) {
    self.attachment = attachment
    self.externalTask = externalTask
    self.urlPreview = urlPreview
    self.photoInfo = photoInfo
    self.authorPhotoInfo = authorPhotoInfo
    self.userInfo = userInfo
  }
}

public struct FullReaction: FetchableRecord, Identifiable, Codable, Hashable, PersistableRecord,
  TableRecord,
  Sendable, Equatable
{
  public var id: Int64 {
    reaction.id ?? 0
  }

  public var reaction: Reaction
  public var userInfo: UserInfo?

  public init(reaction: Reaction, userInfo: UserInfo? = nil) {
    self.reaction = reaction
    self.userInfo = userInfo
  }
}

public struct FullMessage: FetchableRecord, Identifiable, Codable, Hashable, PersistableRecord,
  TableRecord,
  Sendable, Equatable
{
  public var file: File?
  public var senderInfo: UserInfo?
  public var forwardFromUserInfo: UserInfo?
  public var forwardFromPeerUserInfo: UserInfo?
  public var forwardFromChatInfo: Chat?
  public var message: Message
  public var replyThread: Chat?
  public var reactions: [FullReaction]
  public var acknowledgements: [FullAcknowledgement]? = nil
  public var currentUserAcknowledgement: Acknowledgement? = nil
  public var repliedToMessage: EmbeddedMessage?
  public var attachments: [FullAttachment]
  public var photoInfo: PhotoInfo?
  public var videoInfo: VideoInfo?
  public var documentInfo: DocumentInfo?
  public var translations: [Translation]

  public var from: User? {
    senderInfo?.user
  }

  public func translation(for language: String) -> Translation? {
    translations.first { $0.language == language }
  }

  public var groupedReactions: [GroupedReaction] {
    let groupedDictionary = Dictionary(grouping: reactions, by: { $0.reaction.emoji })
    return groupedDictionary.enumerated().map { _, item in
      let (emoji, reactions) = item
      return GroupedReaction(emoji: emoji, reactions: reactions)
    }
    // A chip keeps its place when more people add its emoji: chips are ordered by when their emoji was
    // first used, so a new emoji joins at the end. Dictionary order differs between instances and
    // reaction dates are whole seconds, so a tie needs its own order or chips swap places whenever the
    // message is rebuilt.
    .sorted { ($0.firstDate, $0.emoji) < ($1.firstDate, $1.emoji) }
  }

  // stable id
  public var id: Int64 {
    message.globalId ?? message.id
  }

  public var hasMedia: Bool {
    photoInfo != nil || videoInfo != nil || documentInfo != nil || file != nil
  }

  //  public static let preview = FullMessage(user: User, message: Message)
  public init(
    senderInfo: UserInfo?,
    forwardFromUserInfo: UserInfo? = nil,
    forwardFromPeerUserInfo: UserInfo? = nil,
    forwardFromChatInfo: Chat? = nil,
    message: Message,
    replyThread: Chat? = nil,
    reactions: [FullReaction],
    repliedToMessage: EmbeddedMessage?,
    attachments: [FullAttachment],
    translations: [Translation] = []
  ) {
    self.senderInfo = senderInfo
    self.forwardFromUserInfo = forwardFromUserInfo
    self.forwardFromPeerUserInfo = forwardFromPeerUserInfo
    self.forwardFromChatInfo = forwardFromChatInfo
    self.message = message
    self.replyThread = replyThread
    self.reactions = reactions
    self.repliedToMessage = repliedToMessage
    self.attachments = attachments
    self.translations = translations

    // Group reactions and store on a property
//    if reactions.count > 0 {
//      let groupedDictionary = Dictionary(grouping: reactions, by: { $0.emoji })
//      groupedReactions = groupedDictionary.enumerated().map { _, item in
//        let (emoji, reactions) = item
//        return GroupedReaction(emoji: emoji, reactions: reactions)
//      }
//    }
  }

  public init(from embeddedMessage: EmbeddedMessage) {
    message = embeddedMessage.message
    senderInfo = embeddedMessage.senderInfo
    forwardFromUserInfo = nil
    forwardFromPeerUserInfo = nil
    forwardFromChatInfo = nil
    replyThread = nil
    translations = embeddedMessage.translations
    photoInfo = embeddedMessage.photoInfo
    videoInfo = embeddedMessage.videoInfo
    reactions = []
    repliedToMessage = nil
    attachments = []
  }
}

public extension FullMessage {
  var canReply: Bool {
    guard !message.isServiceMessage else { return false }
    guard let status = message.status else { return true }
    switch status {
      case .sent:
        return true
      case .sending, .failed:
        return false
    }
  }

  var serviceDisplayText: String? {
    message.serviceDisplayText(actorName: senderInfo?.user.shortDisplayName)
  }

  var serviceDisplaySegments: [MessageServiceDisplaySegment]? {
    message.serviceDisplaySegments(actorName: senderInfo?.user.shortDisplayName)
  }
}

public extension EmbeddedMessage {
  var serviceDisplayText: String? {
    message.serviceDisplayText(actorName: senderInfo?.user.shortDisplayName)
  }

  var serviceDisplaySegments: [MessageServiceDisplaySegment]? {
    message.serviceDisplaySegments(actorName: senderInfo?.user.shortDisplayName)
  }
}

public extension FullMessage {
  var threadCardTitle: String? {
    if let title = message.threadCard?.title {
      return title
    }
    return replyThreadCustomTitle
  }

  var replyThreadCustomTitle: String? {
    guard replyThread?.isUntitled != true,
          let title = replyThread?.title?.trimmingCharacters(in: .whitespacesAndNewlines),
          title.isEmpty == false
    else {
      return nil
    }

    return title
  }
}

public extension FullMessage {
  var debugDescription: String {
    """
    FullMessage(
        id: \(id),
        file: \(String(describing: file)),
        from: \(String(describing: from)),
        message: \(message),
        reactions: \(reactions),
        repliedToMessage: \(String(describing: repliedToMessage)),
        attachments: \(attachments)
    )
    """
  }
}

// Helpers
public extension FullMessage {
  var peerId: Peer {
    message.peerId
  }

  var chatId: Int64 {
    message.chatId
  }
}

public extension FullMessage {
  static func queryRequest(currentUserId: Int64? = Auth.shared.getCurrentUserId()) -> QueryInterfaceRequest<FullMessage> {
    Message
      // user info
      .including(
        optional:
        Message.from
          .forKey(CodingKeys.senderInfo)
          .including(all: User.photos.forKey(UserInfo.CodingKeys.profilePhoto))
      )
      .including(
        optional:
        Message.forwardFromUser
          .forKey(CodingKeys.forwardFromUserInfo)
          .including(all: User.photos.forKey(UserInfo.CodingKeys.profilePhoto))
      )
      .including(
        optional:
        Message.forwardFromPeerUser
          .forKey(CodingKeys.forwardFromPeerUserInfo)
          .including(all: User.photos.forKey(UserInfo.CodingKeys.profilePhoto))
      )
      .including(
        optional:
        Message.forwardFromPeerThread
          .forKey(CodingKeys.forwardFromChatInfo)
      )
      .including(
        all: Message.acknowledgements.forKey("acknowledgements")
          .order(Column("userId"))
          .including(optional: Acknowledgement.user.forKey("userInfo")
            .including(all: User.photos.forKey(UserInfo.CodingKeys.profilePhoto)))
      )
      .including(optional: Message.currentUserAcknowledgement
        .filter(Acknowledgement.Columns.userId == (currentUserId ?? 0))
        .forKey("currentUserAcknowledgement"))
      .including(optional: Message.replyThread.forKey(CodingKeys.replyThread))
      .including(optional: Message.file)
      .including(
        all: Message.reactions
          .including(
            optional: Reaction.user.forKey("userInfo")
              .including(all: User.photos.forKey(UserInfo.CodingKeys.profilePhoto))
          )
      )
      .including(
        optional: Message.repliedToMessage.forKey("repliedToMessage")
          .including(
            optional: Message.from
              .forKey(EmbeddedMessage.CodingKeys.senderInfo)
              .including(all: User.photos.forKey(UserInfo.CodingKeys.profilePhoto))
          )
          .including(all: Message.translations.forKey(EmbeddedMessage.CodingKeys.translations))
          .including(
            optional: Message.photo.forKey(EmbeddedMessage.CodingKeys.photoInfo)
              .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
          )
          .including(
            optional: Message.video.forKey(EmbeddedMessage.CodingKeys.videoInfo)
              .including(
                optional: Video.thumbnail
                  .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
                  .forKey(VideoInfo.CodingKeys.thumbnail)
              )
          )
          .including(
            optional: Message.document.forKey(EmbeddedMessage.CodingKeys.document)
          )
      )
      .including(
        all: Message.attachments
          .including(
            optional: Attachment.externalTask
              .including(
                optional: ExternalTask.assignedUser
                  .forKey(FullAttachment.CodingKeys.userInfo)
                  .including(all: User.photos.forKey(UserInfo.CodingKeys.profilePhoto))
              )
          )
          .including(
            optional: Attachment.urlPreview
              .including(
                optional: UrlPreview.photo.forKey(FullAttachment.CodingKeys.photoInfo)
                  .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
              )
              .including(
                optional: UrlPreview.authorPhoto.forKey(FullAttachment.CodingKeys.authorPhotoInfo)
                  .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
              )
          )
      )
      // Include photo info with sizes
      .including(
        optional: Message.photo.forKey(CodingKeys.photoInfo)
          .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
      )
      // Include video info with thumbnail
      .including(
        optional: Message.video.forKey(CodingKeys.videoInfo)
          .including(
            optional: Video.thumbnail
              .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
              .forKey(VideoInfo.CodingKeys.thumbnail)
          )
      )
      // Include document info with thumbnail
      .including(
        optional: Message.document.forKey(CodingKeys.documentInfo)
          .including(
            optional: Document.thumbnail
              .including(all: Photo.sizes.forKey(PhotoInfo.CodingKeys.sizes))
              .forKey(DocumentInfo.CodingKeys.thumbnail)
          )
      )
      // Include all translations
      .including(all: Message.translations.forKey(CodingKeys.translations))
      .asRequest(of: FullMessage.self)
  }
}

public final class FullChatViewModel: ObservableObject, @unchecked Sendable {
  /// The chat, its dialog and peer user, always the latest the database has.
  ///
  /// Observers (`objectWillChange`, `chatItemPublisher`) hear only about changes a chat screen
  /// shows (`notifies(from:to:)`). Read progress, the read markers and unread counts moving while
  /// the chat stays read or unread, updates the value without notifying: a read reply lands each
  /// time the user scrolls through unread messages, and re-rendering the chat screen and its
  /// toolbar for it hitches the list. Live counts come from `ChatActivityNavigator`.
  public private(set) var chatItem: SpaceChatItem?
  private let chatItemChanges = PassthroughSubject<SpaceChatItem?, Never>()

  /// The current item on subscription, then each change `notifies(from:to:)` lets through.
  public var chatItemPublisher: AnyPublisher<SpaceChatItem?, Never> {
    Deferred { [weak self, chatItemChanges] in
      Just(self?.chatItem).append(chatItemChanges)
    }
    .eraseToAnyPublisher()
  }

  public var messageIdToGlobalId: [Int64: Int64] = [:]

  public var chat: Chat? {
    chatItem?.chat
  }

  public var peerUser: User? {
    chatItem?.user
  }

  public var peerUserInfo: UserInfo? {
    chatItem?.userInfo
  }

  private var chatCancellable: AnyCancellable?
  private var refetchTask: Task<Void, Never>?
  private var historyRefetchTask: Task<Void, Never>?
  private var lastHistoryRefetchTime: CFTimeInterval = 0
  private let historyRefetchCooldown: CFTimeInterval = 1.0
  private let peerProfileRefresh = PeerProfileRefresh()
  private var didStartChatObservation = false
  private let log = Log.scoped("FullChat")

  private var db: AppDatabase
  public var peer: Peer

  public init(
    db: AppDatabase,
    peer: Peer,
    initialChatItem: SpaceChatItem? = nil,
    startObservation: Bool = true
  ) {
    self.db = db
    self.peer = peer
    chatItem = initialChatItem

    if startObservation {
      startChatObservationIfNeeded()
    }
  }

  public func startChatObservationIfNeeded() {
    guard !didStartChatObservation else { return }
    didStartChatObservation = true
    fetchChat()
  }

  /// Stores `item`, notifying observers only for a change a chat screen shows.
  private func setChatItem(_ item: SpaceChatItem) {
    guard Self.notifies(from: chatItem, to: item) else {
      chatItem = item
      return
    }
    objectWillChange.send()
    chatItem = item
    chatItemChanges.send(item)
  }

  /// Whether going from `old` to `new` changes what a chat screen shows: its dialog (with read
  /// progress reduced to read or unread), the chat's identity and header fields, or the peer user.
  /// The chat's last message and other list-only fields never count.
  static func notifies(from old: SpaceChatItem?, to new: SpaceChatItem) -> Bool {
    guard let old else { return true }
    return old.dialog.withReadProgressAsUnreadFlags != new.dialog.withReadProgressAsUnreadFlags
      || old.chat?.id != new.chat?.id
      || old.chat?.title != new.chat?.title
      || old.chat?.emoji != new.chat?.emoji
      || old.chat?.parentChatId != new.chat?.parentChatId
      || old.chat?.parentMessageId != new.chat?.parentMessageId
      || old.chat?.isPublic != new.chat?.isPublic
      || old.chat?.canUpdateInfo != new.chat?.canUpdateInfo
      || old.user != new.user
      || old.userInfo?.focus != new.userInfo?.focus
  }

  func fetchChat() {
    let peerId = peer
    db.warnIfInMemoryDatabaseForObservation("FullChatViewModel.chatItem")
    chatCancellable =
      ValueObservation
        .tracking(regions: Self.observedRegion(peer: peerId)) { db in
          try Self.fetchChatItem(peer: peerId, db: db)
        }
        // A presence update or a message elsewhere leaves the item as it was; drop those off the main thread.
        .removeDuplicates()
        .publisher(in: db.dbWriter, scheduling: .immediate)
        .sink(
          receiveCompletion: { [log] in log.error("Failed to get full chat \($0)") },
          receiveValue: { [weak self] (fullChat: SpaceChatItem?) in
            guard let self, let fullChat else { return }
            setChatItem(fullChat)
          }
        )
  }

  public func refetchChatViewAsync() async {
    let peer_ = peer

    let cachedChatItem = await (try? queryChatItemFromDatabase())
    guard !Task.isCancelled else { return }

    if cachedChatItem?.chat != nil {
      await refetchHistoryAndUser(peer: peer_, cachedUser: cachedChatItem?.user)
      return
    }

    _ = try? await Api.realtime.send(.getChat(peer: peer_))

    guard !Task.isCancelled else { return }
    await MessageHistoryRepairCoordinator.shared.loadLatest(peer: peer_)
  }

  public func refetchChatView() {
    log.trace("Refetching chat view for peer \(peer)")
    refetchTask?.cancel()
    refetchTask = Task { [weak self] in
      await self?.refetchChatViewAsync()
    }
  }

  @MainActor
  public func refetchHistoryOnly() {
    log.trace("Refetching history only for peer \(peer)")
    let now = CACurrentMediaTime()
    if historyRefetchTask != nil || now - lastHistoryRefetchTime < historyRefetchCooldown {
      return
    }
    lastHistoryRefetchTime = now
    historyRefetchTask?.cancel()
    historyRefetchTask = Task { [weak self] in
      await self?.refetchHistoryOnlyAsync()
      await MainActor.run { [weak self] in
        self?.historyRefetchTask = nil
      }
    }
  }

  private func refetchHistoryOnlyAsync() async {
    let peer_ = peer
    await refetchHistoryAndUser(peer: peer_, cachedUser: chatItem?.user)
  }

  private func refetchHistoryAndUser(peer: Peer, cachedUser: User?) async {
    await withTaskGroup(of: Void.self) { group in
      group.addTask {
        guard !Task.isCancelled else { return }
        await MessageHistoryRepairCoordinator.shared.loadLatest(peer: peer)
      }

      group.addTask {
        guard !Task.isCancelled else { return }
        await self.fetchPeerUserIfNeeded(peer: peer, cachedUser: cachedUser)
      }
    }
  }

  private func fetchPeerUserIfNeeded(peer: Peer, cachedUser: User?) async {
    guard peer.asUserId() != nil else { return }
    guard let account = try? Auth.shared.handle.beginAccountMutation() else { return }

    do {
      // A cached name says nothing about whether its time zone is still shared.
      // Keep the first frame local, then refresh the full profile at a bounded rate.
      try await peerProfileRefresh.refresh(account: account, force: cachedUser?.needsDisplayNameFetch ?? true) {
        _ = try await Api.realtime.send(.getChat(peer: peer), expectedAccount: account)
      }
    } catch {
      if Self.isCancellation(error) { return }
      log.error("Failed to refetch user info", error: error)
    }
  }

  /// The locally stored chat item for a peer, read synchronously so a chat
  /// info opened from elsewhere renders on its first frame.
  public static func cachedChatItem(peer: Peer, db: AppDatabase = .shared) -> SpaceChatItem? {
    try? db.reader.read { db in try fetchChatItem(peer: peer, db: db) }
  }

  /// Query chat item from database directly.
  private func queryChatItemFromDatabase() async throws -> SpaceChatItem? {
    let peer_ = peer
    return try await db.reader.read { db in
      try Self.fetchChatItem(peer: peer_, db: db)
    }
  }

  /// Everything `fetchChatItem` reads: the peer's dialog row and the tables its item joins. Declared, so it is
  /// fetched on a reader (see `wholeTables`); recorded by `tracking { }`, it cost about 3 ms of each sent message,
  /// and a fetch in every presence update, on the writer.
  static func observedRegion(peer: Peer) -> [any DatabaseRegionConvertible] {
    [Dialog.filter(id: Dialog.getDialogId(peerId: peer))] + wholeTables(
      Chat.self, User.self, UserFocus.self, File.self,
      Message.self, Translation.self, Photo.self, PhotoSize.self, Document.self
    )
  }

  static func fetchChatItem(peer: Peer, db: Database) throws -> SpaceChatItem? {
    let item: SpaceChatItem?
    switch peer {
      case .user:
        item = try Dialog
          .spaceChatItemQueryForUser()
          .filter(id: Dialog.getDialogId(peerId: peer))
          .fetchOne(db)

      case .thread:
        item = try Dialog
          .spaceChatItemQueryForChat()
          .filter(id: Dialog.getDialogId(peerId: peer))
          .fetchOne(db)
    }

    return try item.map { try fillMissingChat(in: $0, peer: peer, db: db) }
  }

  private static func fillMissingChat(in item: SpaceChatItem, peer: Peer, db: Database) throws -> SpaceChatItem {
    guard item.chat == nil else { return item }

    var item = item
    if let chatId = item.dialog.chatId {
      item.chat = try Chat.fetchOne(db, id: chatId)
    }
    if item.chat == nil {
      item.chat = try Chat.getByPeerId(db: db, peerId: peer)
    }
    return item
  }

  /// Ensure chat is loaded, if not fetch it
  public func ensureChat() async throws -> Chat? {
    if let chatItem, let chat = chatItem.chat {
      return chat
    }

    let peer_ = peer
    let cachedChatItem = try await queryChatItemFromDatabase()
    try Task.checkCancellation()

    if let cachedChatItem {
      await MainActor.run {
        self.setChatItem(cachedChatItem)
      }

      if let chat = cachedChatItem.chat {
        return chat
      }
    }

    do {
      try Task.checkCancellation()
      // Wait for getChat transaction to complete and save to database
      _ = try await Api.realtime.send(.getChat(peer: peer_))
      try Task.checkCancellation()

      if let loadedChatItem = try await queryChatItemFromDatabase() {
        await MainActor.run {
          self.setChatItem(loadedChatItem)
        }
        return loadedChatItem.chat
      }

      return cachedChatItem?.chat
    } catch {
      if Self.isCancellation(error) { throw error }
      if let cachedChatItem, let chat = cachedChatItem.chat {
        Log.shared.warning("Failed to refresh chat from server; using cached chat")
        return chat
      }
      log.error("Failed to ensure chat", error: error)
      throw error
    }
  }

  public func dispose() {
    chatCancellable?.cancel()
    chatCancellable = nil
    refetchTask?.cancel()
    refetchTask = nil
    historyRefetchTask?.cancel()
    historyRefetchTask = nil
  }

  deinit {
    dispose()
  }

  private static func isCancellation(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    // A newer history load superseded this fetch; RealtimeV2 treats it the same way.
    if case .staleHistory = error as? TransactionExecutionError { return true }
    return (error as? URLError)?.code == .cancelled
  }
}

public extension FullMessage {
  static func get(messageId: Int64, chatId: Int64) throws -> FullMessage? {
    try AppDatabase.shared.reader.read { db in
      try FullMessage
        .queryRequest()
        .filter(Column("messageId") == messageId)
        .filter(Column("chatId") == chatId)
        .fetchOne(db)
    }
  }
}

extension Dialog {
  /// The dialog with its read markers dropped and each unread count reduced to whether it is
  /// above zero, so read progress compares equal until a kind flips between read and unread.
  var withReadProgressAsUnreadFlags: Dialog {
    var dialog = self
    dialog.readInboxMaxId = nil
    dialog.serverReadInboxMaxId = nil
    dialog.readOutboxMaxId = nil
    dialog.unreadCount = (unreadCount ?? 0) > 0 ? 1 : 0
    dialog.unreadMentionsCount = (unreadMentionsCount ?? 0) > 0 ? 1 : 0
    dialog.unreadReactionsCount = (unreadReactionsCount ?? 0) > 0 ? 1 : 0
    return dialog
  }
}
