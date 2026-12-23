import Auth
import Foundation
import GRDB
import InlineProtocol
import Logger
import os

public struct ApiMessage: Codable, Hashable, Sendable {
  public var id: Int64
  public var randomId: String?
  public var peerId: Peer
  public var fromId: Int64
  public var chatId: Int64
  public var text: String?
  public var mentioned: Bool?
  public var pinned: Bool?
  public var out: Bool?
  public var editDate: Int?
  public var rev: Int64?
  public var date: Int
  public var repliedToMessageId: Int64?
  public var photo: [ApiPhoto]?
  public var replyToMsgId: Int64?
  public var isSticker: Bool?
  public var hasLink: Bool?
}

public enum MessageSendingStatus: Int64, Codable, DatabaseValueConvertible, Sendable {
  case sending
  case sent
  case failed
}

public struct Message: FetchableRecord, Identifiable, Codable, Hashable, PersistableRecord,
  TableRecord,
  Sendable, Equatable
{
  enum CodingKeys: String, CodingKey {
    case globalId
    case randomId
    case messageId
    case date
    case text
    case peerUserId
    case peerThreadId
    case chatId
    case storedFromId = "fromId"
    case mentioned
    case out
    case pinned
    case editDate
    case rev
    case fileId
    case status
    case repliedToMessageId
    case forwardFromPeerUserId
    case forwardFromPeerThreadId
    case forwardFromMessageId
    case forwardFromUserId
    case photoId
    case videoId
    case documentId
    case contentPayload
    case blockContentPayload
    case transactionId
    case isSticker
    case hasLink
    case entities
    case resourceFlags
    case groupedId
  }

  /// Locally autoincremented id
  public var globalId: Int64?

  /// Stable ID for fetched messages (not to be created messages)
  public var stableId: Int64 {
    globalId ?? 0
  }

  /// @Deprecated
  public var id: Int64 {
    // this is wrong
    messageId
  }

  public var peerId: Peer {
    if let peerUserId {
      .user(id: peerUserId)
    } else if let peerThreadId {
      .thread(id: peerThreadId)
    } else {
      fatalError("One of peerUserId or peerThreadId must be set")
    }
  }

  /// Only set for outgoing messages
  public var randomId: Int64?

  /// From API, unique per chat
  public var messageId: Int64

  public var date: Date

  /// Raw message text
  public var text: String?

  // One of these must be set
  public var peerUserId: Int64?
  public var peerThreadId: Int64?
  public var chatId: Int64
  // The legacy sender FK uses ON DELETE SET NULL. Retain that nullable identity
  // in storage while keeping the nonoptional accessor (0 for an unknown sender).
  private var storedFromId: Int64?
  public var fromId: Int64 {
    get { storedFromId ?? 0 }
    set { storedFromId = newValue }
  }

  public var mentioned: Bool?
  public var out: Bool?
  public var pinned: Bool?
  public var editDate: Date?
  public var rev: Int64
  public var fileId: String?
  public var status: MessageSendingStatus?
  public var repliedToMessageId: Int64?
  public var forwardFromPeerUserId: Int64?
  public var forwardFromPeerThreadId: Int64?
  public var forwardFromMessageId: Int64?
  public var forwardFromUserId: Int64?
  public var photoId: Int64?
  public var videoId: Int64?
  public var documentId: Int64?
  public var contentPayload: Client_MessageContentPayload?
  /// Dedicated structural payload. Kept separate from `contentPayload` so chat-list
  /// projections do not decode or carry the potentially large block tree.
  public var blockContentPayload: BlockContentPayload?
  public var transactionId: String?
  public var isSticker: Bool?
  public var hasLink: Bool?
  public var entities: MessageEntities?
  /// Authoritative tag membership. A filtered absence proof may clear a bit
  /// while retaining the canonical payload for ordinary history and byte cache.
  public var resourceFlags: Int64 = 0
  /// Album: consecutive photos and videos from one sender sharing this id are
  /// drawn as one grid (`MessageAlbums`). Nil for messages outside an album.
  public var groupedId: Int64?

  public var blockContent: InlineProtocol.BlockContent? {
    blockContentPayload?.content
  }

  public var actions: InlineProtocol.MessageActions? {
    get {
      guard let contentPayload, contentPayload.hasActions else { return nil }
      return contentPayload.actions
    }
    set {
      var payload = contentPayload ?? Client_MessageContentPayload()
      if let newValue {
        payload.actions = newValue
      } else {
        payload.clearActions()
      }

      if Self.hasContentPayload(payload) {
        contentPayload = payload
      } else {
        contentPayload = nil
      }
    }
  }

  public var hasForwardHeader: Bool {
    forwardFromUserId != nil
      || forwardFromPeerUserId != nil
      || forwardFromPeerThreadId != nil
  }

  private static let log = Log.scoped("Message")
  private static let allowedLinkSchemes: Set<String> = ["http", "https"]
  private static let linkDetector: NSDataDetector? = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link
    .rawValue)

  public enum Columns {
    public static let globalId = Column(CodingKeys.globalId)
    public static let messageId = Column(CodingKeys.messageId)
    public static let randomId = Column(CodingKeys.randomId)
    public static let date = Column(CodingKeys.date)
    public static let text = Column(CodingKeys.text)
    public static let peerUserId = Column(CodingKeys.peerUserId)
    public static let peerThreadId = Column(CodingKeys.peerThreadId)
    public static let chatId = Column(CodingKeys.chatId)
    public static let fromId = Column(CodingKeys.storedFromId)
    public static let mentioned = Column(CodingKeys.mentioned)
    public static let out = Column(CodingKeys.out)
    public static let pinned = Column(CodingKeys.pinned)
    public static let editDate = Column(CodingKeys.editDate)
    public static let rev = Column(CodingKeys.rev)
    public static let status = Column(CodingKeys.status)
    public static let repliedToMessageId = Column(CodingKeys.repliedToMessageId)
    public static let forwardFromPeerUserId = Column(CodingKeys.forwardFromPeerUserId)
    public static let forwardFromPeerThreadId = Column(CodingKeys.forwardFromPeerThreadId)
    public static let forwardFromMessageId = Column(CodingKeys.forwardFromMessageId)
    public static let forwardFromUserId = Column(CodingKeys.forwardFromUserId)
    public static let isSticker = Column(CodingKeys.isSticker)
    public static let photoId = Column(CodingKeys.photoId)
    public static let videoId = Column(CodingKeys.videoId)
    public static let documentId = Column(CodingKeys.documentId)
    public static let contentPayload = Column(CodingKeys.contentPayload)
    public static let blockContentPayload = Column(CodingKeys.blockContentPayload)
    public static let hasLink = Column(CodingKeys.hasLink)
    public static let entities = Column(CodingKeys.entities)
    public static let resourceFlags = Column(CodingKeys.resourceFlags)
    public static let groupedId = Column(CodingKeys.groupedId)
  }

  public static let acknowledgements = hasMany(
    Acknowledgement.self,
    using: ForeignKey(["chatId", "maxId"], to: ["chatId", "messageId"])
  )

  /// Filtered to the authenticated actor by FullMessage.queryRequest.
  public static let currentUserAcknowledgement = hasOne(
    Acknowledgement.self,
    using: ForeignKey(["chatId", "maxId"], to: ["chatId", "messageId"])
  )

  public static let chat = belongsTo(Chat.self)
  public var chat: QueryInterfaceRequest<Chat> {
    request(for: Message.chat)
  }

  public static let replyThread = hasOne(
    Chat.self,
    using: ForeignKey(["parentChatId", "parentMessageId"], to: ["chatId", "messageId"])
  )
  public var replyThread: QueryInterfaceRequest<Chat> {
    request(for: Message.replyThread)
  }

  public static let file = belongsTo(File.self)
  public var file: QueryInterfaceRequest<File> {
    request(for: Message.file)
  }

  /// Add hasMany for all files attached to this message
  public static let files = hasMany(
    File.self,
    using: ForeignKey(["id"], to: ["messageLocalId"])
  )
  public var files: QueryInterfaceRequest<File> {
    request(for: Message.files)
  }

  /// Relationship to photo using photoId (server ID)
  static let photo = belongsTo(Photo.self, using: ForeignKey(["photoId"], to: ["photoId"]))

  var photo: QueryInterfaceRequest<Photo> {
    request(for: Message.photo)
  }

  /// Relationship to video using videoId (server ID)
  static let video = belongsTo(Video.self, using: ForeignKey(["videoId"], to: ["videoId"]))

  var video: QueryInterfaceRequest<Video> {
    request(for: Message.video)
  }

  /// Relationship to document using documentId (server ID)
  static let document = belongsTo(Document.self, using: ForeignKey(["documentId"], to: ["documentId"]))

  var document: QueryInterfaceRequest<Document> {
    request(for: Message.document)
  }

  public static let from = belongsTo(User.self, using: ForeignKey(["fromId"], to: ["id"]))
  public var from: QueryInterfaceRequest<User> {
    request(for: Message.from)
  }

  public static let forwardFromUser = belongsTo(
    User.self,
    using: ForeignKey(["forwardFromUserId"], to: ["id"])
  )
  public var forwardFromUser: QueryInterfaceRequest<User> {
    request(for: Message.forwardFromUser)
  }

  public static let forwardFromPeerUser = belongsTo(
    User.self,
    using: ForeignKey(["forwardFromPeerUserId"], to: ["id"])
  )
  public var forwardFromPeerUser: QueryInterfaceRequest<User> {
    request(for: Message.forwardFromPeerUser)
  }

  public static let forwardFromPeerThread = belongsTo(
    Chat.self,
    using: ForeignKey(["forwardFromPeerThreadId"], to: ["id"])
  )
  public var forwardFromPeerThread: QueryInterfaceRequest<Chat> {
    request(for: Message.forwardFromPeerThread)
  }

  /// needs chat id as well
  public static let repliedToMessage = belongsTo(
    Message.self,
    key: "repliedToMessage",
    using: ForeignKey(["chatId", "repliedToMessageId"], to: ["chatId", "messageId"])
  )
  public var repliedToMessage: QueryInterfaceRequest<Message> {
    request(for: Message.repliedToMessage)
  }

  public static let reactions = hasMany(
    Reaction.self,
    using: ForeignKey(["chatId", "messageId"], to: ["chatId", "messageId"])
  )
  public var reactions: QueryInterfaceRequest<Reaction> {
    request(for: Message.reactions)
  }

  public static let attachments = hasMany(
    Attachment.self,
    using: ForeignKey(["messageId"], to: ["globalId"])
  )

  public var attachments: QueryInterfaceRequest<Attachment> {
    request(for: Message.attachments)
  }

  /// Relationship to translation
  public static let translations = hasMany(
    Translation.self,
    using: ForeignKey(["chatId", "messageId"], to: ["chatId", "messageId"])
  )

  public var translations: QueryInterfaceRequest<Translation> {
    request(for: Message.translations)
  }

  public init(
    messageId: Int64,
    randomId: Int64? = nil,
    fromId: Int64,
    date: Date,
    text: String?,
    peerUserId: Int64?,
    peerThreadId: Int64?,
    chatId: Int64,
    out: Bool? = nil,
    mentioned: Bool? = nil,
    pinned: Bool? = nil,
    editDate: Date? = nil,
    rev: Int64 = 0,
    status: MessageSendingStatus? = nil,
    repliedToMessageId: Int64? = nil,
    forwardFromPeerUserId: Int64? = nil,
    forwardFromPeerThreadId: Int64? = nil,
    forwardFromMessageId: Int64? = nil,
    forwardFromUserId: Int64? = nil,
    fileId: String? = nil,
    photoId: Int64? = nil,
    videoId: Int64? = nil,
    documentId: Int64? = nil,
    contentPayload: Client_MessageContentPayload? = nil,
    blockContentPayload: BlockContentPayload? = nil,
    actions: InlineProtocol.MessageActions? = nil,
    transactionId: String? = nil,
    isSticker: Bool? = nil,
    hasLink: Bool? = nil,
    entities: MessageEntities? = nil,
    groupedId: Int64? = nil
  ) {
    self.messageId = messageId
    self.groupedId = groupedId == 0 ? nil : groupedId
    self.randomId = randomId
    self.date = date
    self.text = text
    storedFromId = fromId
    self.peerUserId = peerUserId
    self.peerThreadId = peerThreadId
    self.editDate = editDate
    self.rev = rev
    self.chatId = chatId
    self.out = out
    self.mentioned = mentioned
    self.pinned = pinned
    self.status = status
    self.repliedToMessageId = repliedToMessageId
    self.forwardFromPeerUserId = forwardFromPeerUserId
    self.forwardFromPeerThreadId = forwardFromPeerThreadId
    self.forwardFromMessageId = forwardFromMessageId
    self.forwardFromUserId = forwardFromUserId
    self.fileId = fileId
    self.photoId = photoId
    self.videoId = videoId
    self.documentId = documentId
    self.contentPayload = contentPayload
    self.blockContentPayload = blockContentPayload
    if let actions {
      self.actions = actions
    }
    self.transactionId = transactionId
    self.isSticker = isSticker
    self.hasLink = hasLink
    self.entities = entities
    updateHasLinkIfNeeded()
    resourceFlags = MessageResourceFlags.classify(self).rawValue

    if peerUserId == nil, peerThreadId == nil {
      fatalError("One of peerUserId or peerThreadId must be set")
    }
  }

  public init(from: ApiMessage) {
    let randomId: Int64? = if let randomId = from.randomId {
      Int64(randomId)
    } else {
      nil
    }

    self.init(
      messageId: from.id,
      randomId: randomId,
      fromId: from.fromId,
      date: Date(timeIntervalSince1970: TimeInterval(from.date)),
      text: from.text,
      peerUserId: from.peerId.isPrivate ? from.peerId.id : nil,
      peerThreadId: from.peerId.isThread ? from.peerId.id : nil,
      chatId: from.chatId,
      out: from.out,
      mentioned: from.mentioned,
      pinned: from.pinned,
      editDate: from.editDate.map { Date(timeIntervalSince1970: TimeInterval($0)) },
      rev: from.rev ?? 0,
      status: from.out == true ? MessageSendingStatus.sent : nil,
      repliedToMessageId: from.replyToMsgId,
      isSticker: from.isSticker,
      hasLink: from.hasLink
    )
  }

  public init(from: InlineProtocol.Message) {
    let forwardHeader = from.hasFwdFrom ? from.fwdFrom : nil
    let forwardPeer = forwardHeader?.hasFromPeerID == true ? forwardHeader?.fromPeerID.toPeer() : nil

    self.init(
      messageId: from.id,
      randomId: nil,
      fromId: from.fromID,
      date: Date(timeIntervalSince1970: TimeInterval(from.date)),
      text: from.ownText,
      peerUserId: from.peerID.toPeer().asUserId(),
      peerThreadId: from.peerID.toPeer().asThreadId(),
      chatId: from.chatID,
      out: from.out,
      mentioned: from.mentioned,
      pinned: false,
      editDate: from.hasEditDate ? Date(timeIntervalSince1970: TimeInterval(from.editDate)) : nil,
      rev: from.hasRev ? from.rev : 0,
      status: from.out == true ? MessageSendingStatus.sent : nil,
      repliedToMessageId: from.hasReplyToMsgID ? from.replyToMsgID : nil,
      forwardFromPeerUserId: forwardPeer?.asUserId(),
      forwardFromPeerThreadId: forwardPeer?.asThreadId(),
      forwardFromMessageId: forwardHeader?.fromMessageID,
      forwardFromUserId: forwardHeader?.fromID,
      fileId: nil,
      photoId: from.media.photo.hasPhoto ? from.media.photo.photo.id : nil,
      videoId: from.media.video.hasVideo ? from.media.video.video.id : nil,
      documentId: from.media.document.hasDocument ? from.media.document.document.id : nil,
      contentPayload: Self.contentPayload(from: from),
      blockContentPayload: from.hasBlockContent ? BlockContentPayload(from.blockContent) : Self.quoteBlocks(from),
      actions: from.hasActions ? from.actions : nil,
      isSticker: from.isSticker,
      hasLink: from.hasHasLink_p ? from.hasLink_p : nil,
      entities: from.ownEntities,
      groupedId: from.hasGroupedID ? from.groupedID : nil
    )
  }

  /// Quote blocks for a message whose server did not project them. Servers from
  /// before quotes keep the blockquote range but send no blocks; without this the
  /// optimistic quote turns back into flat text once the send is confirmed.
  private static func quoteBlocks(_ from: InlineProtocol.Message) -> BlockContentPayload? {
    guard let text = from.ownText, let entities = from.ownEntities,
          entities.entities.contains(where: { $0.type == .blockquote }) else { return nil }
    return .literalBlocks(text: text, entities: entities)
  }

  public static let preview = Message(
    messageId: 1,
    fromId: 1,
    date: Date(),
    text: "This is a preview message.",
    peerUserId: 2,
    peerThreadId: nil,
    chatId: 1
  )

  private mutating func updateHasLinkIfNeeded() {
    guard hasLink != true else { return }
    if Message.detectHasLink(text: text, entities: entities) {
      hasLink = true
    }
  }

  static func detectHasLink(
    text: String?,
    entities: MessageEntities?,
    memo: LinkDetectionMemo = .shared
  ) -> Bool {
    if let entities,
       entities.entities.contains(where: { $0.type == .url || $0.type == .textURL })
    {
      return true
    }

    guard let text, !text.isEmpty else { return false }
    return textContainsLink(text, memo: memo)
  }

  /// Runs link detection for messages about to be saved, so the save inside the write transaction finds
  /// the answer in `LinkDetectionMemo` instead of running NSDataDetector while holding the writer. Only
  /// texts `init(from:)` will detect and the memo keeps, and no more than the memo holds. Longer texts are
  /// detected inside the write as before; detecting them here would be thrown away.
  static func prepareLinkDetection(
    _ messages: some Sequence<InlineProtocol.Message>,
    memo: LinkDetectionMemo = .shared
  ) {
    let texts = Array(messages.lazy.compactMap(textNeedingLinkDetection).filter(memo.keeps).prefix(memo.capacity))
    guard !texts.isEmpty else { return }
    memo.reserve(texts.count)
    for text in texts {
      _ = textContainsLink(text, memo: memo)
    }
  }

  /// The text `init(from:)` runs link detection on: none when the server marked a link or an entity is one.
  private static func textNeedingLinkDetection(_ message: InlineProtocol.Message) -> String? {
    guard let text = message.ownText, !text.isEmpty else { return nil }
    if message.hasHasLink_p, message.hasLink_p { return nil }
    if message.ownEntities?.entities.contains(where: { $0.type == .url || $0.type == .textURL }) == true { return nil }
    return text
  }

  private static func textContainsLink(_ text: String, memo: LinkDetectionMemo = .shared) -> Bool {
    if let known = memo.cached(text) { return known }
    let hasLink = detectLink(text)
    memo.store(text, hasLink)
    return hasLink
  }

  private static func detectLink(_ text: String) -> Bool {
    guard let detector = linkDetector else { return false }
    let range = NSRange(text.startIndex..., in: text)
    var hasLink = false

    detector.enumerateMatches(in: text, options: [], range: range) { match, _, stop in
      guard let url = match?.url,
            let scheme = url.scheme?.lowercased(),
            Self.allowedLinkSchemes.contains(scheme)
      else {
        return
      }
      hasLink = true
      stop.pointee = true
    }

    return hasLink
  }

  var detectedLinkPreview: UrlPreview? {
    guard hasLink == true else { return nil }
    guard let text, !text.isEmpty else { return nil }
    guard let url = Self.detectedLinkURL(text: text, entities: entities) else { return nil }

    return UrlPreview(
      id: Self.fallbackLinkPreviewId(messageId: messageId),
      url: url.absoluteString,
      siteName: url.host,
      title: url.absoluteString,
      description: nil,
      photoId: nil,
      duration: nil,
      mediaType: nil
    )
  }

  private static func detectedLinkURL(text: String, entities: MessageEntities?) -> URL? {
    if let entityURL = linkURL(from: text, entities: entities) {
      return entityURL
    }
    return firstLinkURL(in: text)
  }

  private static func linkURL(from text: String, entities: MessageEntities?) -> URL? {
    guard let entities else { return nil }
    let sorted = entities.entities.sorted { $0.offset < $1.offset }

    for entity in sorted {
      switch entity.type {
        case .url:
          let range = NSRange(location: Int(entity.offset), length: Int(entity.length))
          guard range.location >= 0, range.location + range.length <= text.utf16.count else { continue }
          let substring = (text as NSString).substring(with: range)
          if let url = urlFromString(substring) {
            return url
          }

        case .textURL:
          if case let .textURL(textURL) = entity.entity,
             let url = urlFromString(textURL.url)
          {
            return url
          }

        default:
          continue
      }
    }

    return nil
  }

  private static func firstLinkURL(in text: String) -> URL? {
    guard let detector = linkDetector else { return nil }
    let range = NSRange(text.startIndex..., in: text)
    var firstURL: URL? = nil

    detector.enumerateMatches(in: text, options: [], range: range) { match, _, stop in
      guard let url = match?.url,
            let scheme = url.scheme?.lowercased(),
            Self.allowedLinkSchemes.contains(scheme)
      else {
        return
      }

      firstURL = url
      stop.pointee = true
    }

    return firstURL
  }

  private static func urlFromString(_ value: String) -> URL? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }

    if let url = URL(string: trimmed),
       let scheme = url.scheme?.lowercased(),
       allowedLinkSchemes.contains(scheme)
    {
      return url
    }

    if let url = URL(string: "https://\(trimmed)"),
       let scheme = url.scheme?.lowercased(),
       allowedLinkSchemes.contains(scheme)
    {
      return url
    }

    return nil
  }

  private static func fallbackLinkPreviewId(messageId: Int64) -> Int64 {
    let baseId = messageId == 0 ? 1 : messageId
    return baseId > 0 ? -baseId : baseId
  }

  private static func hasContentPayload(_ payload: Client_MessageContentPayload) -> Bool {
    payload.hasVoice || payload.hasActions || payload.hasReplies || payload.hasServiceMessage || payload.hasSubthread || payload.hasCountsAsUnread
      || payload.hasVia || payload.hasSticker || payload.hasRemoteVideo || payload.hasGifID
  }

  private static func contentPayload(from voice: InlineProtocol.Voice) -> Client_MessageContentPayload {
    Client_MessageContentPayload.with {
      $0.voice = Client_MessageVoiceContent.with {
        $0.voiceID = voice.id
        $0.duration = Int32(voice.duration)
        $0.waveform = voice.waveform
        $0.mimeType = voice.mimeType
        $0.cdnURL = voice.cdnURL
        $0.size = Int64(voice.size)
      }
    }
  }

  private static func contentPayload(from message: InlineProtocol.Message) -> Client_MessageContentPayload? {
    var payload = Client_MessageContentPayload()

    if message.media.voice.hasVoice {
      payload.voice = contentPayload(from: message.media.voice.voice).voice
    }
    if message.hasReplies {
      payload.replies = message.replies
    }
    if message.hasServiceMessage {
      payload.serviceMessage = message.serviceMessage
    }
    if message.hasSubthread {
      payload.subthread = message.subthread
    }
    if message.hasCountsAsUnread { payload.countsAsUnread = message.countsAsUnread }
    if message.hasVia { payload.via = message.via }
    if message.hasSticker { payload.sticker = message.sticker }
    if message.hasRemoteVideo { payload.remoteVideo = message.remoteVideo }

    return hasContentPayload(payload) ? payload : nil
  }

  private static func materializeBlockPhotos(
    _ db: Database,
    blocks: [InlineProtocol.Block]
  ) throws {
    var materializedPhotoIDs = Set<Int64>()
    try materializeBlockPhotos(db, blocks: blocks, materializedPhotoIDs: &materializedPhotoIDs)
  }

  private static func materializeBlockPhotos(
    _ db: Database,
    blocks: [InlineProtocol.Block],
    materializedPhotoIDs: inout Set<Int64>
  ) throws {
    for block in blocks {
      switch block.kind {
        case let .image(image):
          try materializeBlockPhoto(db, image: image, materializedPhotoIDs: &materializedPhotoIDs)
        case let .album(album):
          for image in album.images {
            try materializeBlockPhoto(db, image: image, materializedPhotoIDs: &materializedPhotoIDs)
          }
        case let .list(list):
          for item in list.items {
            try materializeBlockPhotos(db, blocks: item.children, materializedPhotoIDs: &materializedPhotoIDs)
          }
        case let .disclosure(disclosure):
          try materializeBlockPhotos(
            db,
            blocks: disclosure.children,
            materializedPhotoIDs: &materializedPhotoIDs
          )
        case let .quote(quote):
          try materializeBlockPhotos(
            db,
            blocks: quote.children,
            materializedPhotoIDs: &materializedPhotoIDs
          )
        case let .callout(callout):
          try materializeBlockPhotos(
            db,
            blocks: callout.children,
            materializedPhotoIDs: &materializedPhotoIDs
          )
        case let .widget(widget):
          for image in widget.images {
            try materializeBlockPhoto(db, image: image, materializedPhotoIDs: &materializedPhotoIDs)
          }
        case let .planProposal(plan):
          try materializeBlockPhotos(db, blocks: plan.children, materializedPhotoIDs: &materializedPhotoIDs)
        case let .approval(approval):
          try materializeBlockPhotos(db, blocks: approval.children, materializedPhotoIDs: &materializedPhotoIDs)
        case .paragraph, .heading, .code, .separator, .footer, .table, .math,
             .diff, .fields, .steps, .meter, .form, .review, .taskSuggestion,
             .nextStep, .promptSuggestions, .embed, nil:
          break
      }
    }
  }

  private static func materializeBlockPhoto(
    _ db: Database,
    image: InlineProtocol.BlockImage,
    materializedPhotoIDs: inout Set<Int64>
  ) throws {
    guard case let .ready(photo)? = image.state else { return }
    guard photo.id > 0 else {
      throw HistoryPageAdmissionError.rejected("block photo id")
    }
    guard materializedPhotoIDs.insert(photo.id).inserted else { return }
    try Photo.savePhotoFromProtocol(db, photo: photo)
  }

  private static func mergedContentPayload(
    incoming: Client_MessageContentPayload?,
    existing: Client_MessageContentPayload?
  ) -> Client_MessageContentPayload? {
    switch (incoming, existing) {
      case let (incoming?, existing?):
        var merged = incoming
        if incoming.hasVoice || existing.hasVoice {
          if incoming.hasVoice {
            merged.voice = mergedVoiceContent(
              incoming: incoming.voice,
              existing: existing.hasVoice ? existing.voice : nil
            )
          } else if existing.hasVoice {
            merged.voice = existing.voice
          }
        }

        if incoming.hasActions || existing.hasActions {
          if incoming.hasActions {
            merged.actions = incoming.actions
          } else if existing.hasActions {
            merged.actions = existing.actions
          }
        }

        if incoming.hasReplies || existing.hasReplies {
          if incoming.hasReplies {
            merged.replies = incoming.replies
          } else if existing.hasReplies {
            merged.replies = existing.replies
          }
        }

        if incoming.hasServiceMessage || existing.hasServiceMessage {
          if incoming.hasServiceMessage {
            merged.serviceMessage = incoming.serviceMessage
          } else if existing.hasServiceMessage {
            merged.serviceMessage = existing.serviceMessage
          }
        }

        if incoming.hasSubthread || existing.hasSubthread {
          if incoming.hasSubthread {
            merged.subthread = incoming.subthread
          } else if existing.hasSubthread {
            merged.subthread = existing.subthread
          }
        }

        if incoming.hasCountsAsUnread {
          merged.countsAsUnread = incoming.countsAsUnread
        } else if existing.hasCountsAsUnread {
          merged.countsAsUnread = existing.countsAsUnread
        }

        // Set once at send; an edit or partial update never drops it.
        if incoming.hasVia {
          merged.via = incoming.via
        } else if existing.hasVia {
          merged.via = existing.via
        }

        if !incoming.hasSticker, existing.hasSticker {
          merged.sticker = existing.sticker
        }
        if !incoming.hasRemoteVideo, existing.hasRemoteVideo {
          merged.remoteVideo = existing.remoteVideo
        }

        return hasContentPayload(merged) ? merged : nil

      case let (incoming?, nil):
        return hasContentPayload(incoming) ? incoming : nil

      case let (nil, existing?):
        return hasContentPayload(existing) ? existing : nil

      case (nil, nil):
        return nil
    }
  }

  static func mergedVoiceContent(
    incoming: Client_MessageVoiceContent,
    existing: Client_MessageVoiceContent?
  ) -> Client_MessageVoiceContent {
    // Our own upload keeps its temporary negative id until the server's copy of the message
    // arrives with the real one; that is the same voice, so its local file stays attached.
    guard let existing,
          incoming.voiceID == 0 || incoming.voiceID == existing.voiceID || (existing.voiceID < 0 && incoming.voiceID > 0)
    else { return incoming }

    var merged = incoming
    if merged.voiceID == 0 {
      merged.voiceID = existing.voiceID
    }
    if merged.duration == 0 {
      merged.duration = existing.duration
    }
    if merged.waveform.isEmpty {
      merged.waveform = existing.waveform
    }
    if merged.mimeType.isEmpty {
      merged.mimeType = existing.mimeType
    }
    if merged.cdnURL.isEmpty {
      merged.cdnURL = existing.cdnURL
    }
    if merged.localRelativePath.isEmpty {
      merged.localRelativePath = existing.localRelativePath
    }
    if merged.size == 0 {
      merged.size = existing.size
    }
    if merged.transcription.isEmpty {
      merged.transcription = existing.transcription
    }
    return merged
  }
}

// MARK: - UI helpers

public struct MessageServiceDisplaySegment: Equatable, Sendable {
  public enum Link: Equatable, Sendable {
    case user(Int64)
    case thread(Int64)
  }

  public enum Tone: Equatable, Sendable {
    case primary
    case secondary
    case tertiary
  }

  public var text: String
  public var link: Link?
  public var tone: Tone

  public init(text: String, link: Link? = nil, tone: Tone = .secondary) {
    self.text = text
    self.link = link
    self.tone = tone
  }

  /// Splits a localized sentence around its `%@` / `%1$@` placeholders, so each argument keeps its own link and
  /// tone while translations choose the word order. Text between placeholders gets the default tone.
  public static func sentence(_ format: String, _ arguments: [[MessageServiceDisplaySegment]]) -> [MessageServiceDisplaySegment] {
    var segments: [MessageServiceDisplaySegment] = []
    var literal = ""
    var nextArgument = 0
    var index = format.startIndex
    func flush() {
      if !literal.isEmpty { segments.append(MessageServiceDisplaySegment(text: literal)) }
      literal = ""
    }
    while index < format.endIndex {
      let rest = format[index...]
      if rest.hasPrefix("%%") {
        literal.append("%")
        index = format.index(index, offsetBy: 2)
        continue
      }
      if rest.hasPrefix("%@") {
        flush()
        if nextArgument < arguments.count { segments += arguments[nextArgument] }
        nextArgument += 1
        index = format.index(index, offsetBy: 2)
        continue
      }
      if rest.hasPrefix("%"), let dollar = rest.firstIndex(of: "$"),
         let position = Int(rest[rest.index(after: rest.startIndex) ..< dollar]),
         rest[rest.index(after: dollar)...].hasPrefix("@")
      {
        flush()
        if position >= 1, position <= arguments.count { segments += arguments[position - 1] }
        index = format.index(dollar, offsetBy: 2)
        continue
      }
      literal.append(format[index])
      index = format.index(after: index)
    }
    flush()
    return segments
  }
}

public extension Message {
  var serviceMessage: MessageService? {
    guard let contentPayload, contentPayload.hasServiceMessage else { return nil }
    return contentPayload.serviceMessage
  }

  /// The pack sticker this message is. Nil for the older stickers that are only a photo.
  var sticker: InlineProtocol.Sticker? {
    guard let contentPayload, contentPayload.hasSticker else { return nil }
    return contentPayload.sticker
  }

  /// A video on another site, which this device loads from there itself.
  var remoteVideo: InlineProtocol.RemoteVideo? {
    guard let contentPayload, contentPayload.hasRemoteVideo else { return nil }
    return contentPayload.remoteVideo
  }

  /// The GIF an unsent message is. Its video came with it, so there is nothing to upload.
  var unsentGifID: Int64? {
    guard let contentPayload, contentPayload.hasGifID else { return nil }
    return contentPayload.gifID
  }

  var isServiceMessage: Bool {
    serviceMessage?.event != nil && !isGridTranscriptSpeech
  }

  var isGridTranscript: Bool {
    if case .gridTranscript = serviceMessage?.event {
      return true
    }
    return false
  }

  /// A transcript turn sent by its speaker renders as that person's ordinary
  /// message. Older turns stored under the run starter keep the service row.
  var isGridTranscriptSpeech: Bool {
    guard case let .gridTranscript(transcript) = serviceMessage?.event else { return false }
    return transcript.kind == .gridTranscriptTurn && transcript.hasSpeakerUserID && transcript.speakerUserID == fromId
  }

  /// Missing fields preserve ordinary-message behavior. Typed transcripts are
  /// also quiet if a transitional server omitted the explicit flag.
  var countsAsUnread: Bool { Self.countsAsUnread(contentPayload) }

  /// Whether this message adds to the dialog's unread count, as the server counts it: an incoming
  /// message that counts as unread. A service message counts only when the server says so
  /// explicitly (a pin does, a thread backlink does not); one cached before service messages
  /// counted carries no flag and stays quiet, as the server's backfill left it.
  var countsTowardUnread: Bool {
    out != true && Self.incomingCountsTowardUnread(contentPayload)
  }

  private static func countsAsUnread(_ payload: Client_MessageContentPayload?) -> Bool {
    guard let payload else { return true }
    if payload.hasServiceMessage, case .gridTranscript = payload.serviceMessage.event { return false }
    return !payload.hasCountsAsUnread || payload.countsAsUnread
  }

  private static func incomingCountsTowardUnread(_ payload: Client_MessageContentPayload?) -> Bool {
    guard let payload, payload.hasServiceMessage else { return countsAsUnread(payload) }
    return payload.hasCountsAsUnread && payload.countsAsUnread
  }

  /// Stored messages after `readInboxMaxId` (through `maxId`) that count toward unread, for a
  /// count over history this device holds in full.
  internal static func localUnreadCount(
    _ db: Database,
    chatId: Int64,
    after readInboxMaxId: Int64,
    through maxId: Int64 = .max
  ) throws -> Int {
    try countTowardUnread(Row.fetchCursor(
      db.cachedStatement(sql: """
      SELECT contentPayload FROM message
      WHERE chatId = ? AND messageId > ? AND messageId <= ? AND "out" = 0
      """),
      arguments: [chatId, readInboxMaxId, maxId]
    ))
  }

  /// How many of `messageIds` are stored, and how many of those count toward unread.
  internal static func storedUnread(
    _ db: Database, chatId: Int64, among messageIds: [Int64]
  ) throws -> (stored: Int, counted: Int) {
    var stored = 0
    var counted = 0
    for start in stride(from: 0, to: messageIds.count, by: 500) {
      let rows = Message
        .filter(Message.Columns.chatId == chatId)
        .filter(messageIds[start ..< min(start + 500, messageIds.count)].contains(Message.Columns.messageId))
      stored += try rows.fetchCount(db)
      counted += try countTowardUnread(
        Row.fetchCursor(db, rows.filter(Message.Columns.out == false).select(Message.Columns.contentPayload))
      )
    }
    return (stored, counted)
  }

  /// Counts incoming rows from their payload alone: most have none, and decoding whole messages would
  /// make a long unread range slow.
  private static func countTowardUnread(_ rows: RowCursor) throws -> Int {
    var count = 0
    while let row = try rows.next() {
      let payload = try row.decode(Client_MessageContentPayload?.self, atIndex: 0)
      if incomingCountsTowardUnread(payload) { count += 1 }
    }
    return count
  }

  /// The agent that sent this for its sender, or nil when the sender sent it themselves.
  var via: MessageVia? {
    guard let contentPayload, contentPayload.hasVia, contentPayload.via.source != nil else { return nil }
    return contentPayload.via
  }

  var serviceFallbackText: String? {
    guard let serviceMessage else { return nil }
    if isGridTranscript { return text }
    return serviceMessage.fallbackText
  }

  var servicePinnedMessageId: Int64? {
    guard let serviceMessage else { return nil }
    guard case let .pinnedMessage(pinnedMessage) = serviceMessage.event else { return nil }
    guard pinnedMessage.hasMessageID, pinnedMessage.messageID > 0 else { return nil }
    return pinnedMessage.messageID
  }

  func serviceDisplayText(actorName: String?) -> String? {
    serviceDisplaySegments(actorName: actorName)?.map(\.text).joined()
  }

  func serviceDisplaySegments(actorName: String?) -> [MessageServiceDisplaySegment]? {
    guard let serviceMessage, isServiceMessage else { return nil }

    let actor = serviceActorName(actorName)
    let actorLink: MessageServiceDisplaySegment.Link? = fromId > 0 ? .user(fromId) : nil
    let actorSegment = MessageServiceDisplaySegment(text: actor, link: actorLink)

    // Each event is one localized sentence; the actor (and source thread) stay their own linked segments.
    switch serviceMessage.event {
      case let .threadBacklink(backlink):
        if let sourceTitle = backlink.sourceDisplayTitle {
          let sourceLink = backlink.sourceChatLink
          let source = [
            MessageServiceDisplaySegment(text: "[[", link: sourceLink, tone: .tertiary),
            MessageServiceDisplaySegment(text: sourceTitle, link: sourceLink),
            MessageServiceDisplaySegment(text: "]]", link: sourceLink, tone: .tertiary),
          ]
          return MessageServiceDisplaySegment.sentence(
            String(localized: "%1$@ linked from %2$@", comment: "Service message: actor linked this thread from another thread"),
            [[actorSegment], source]
          )
        }
        return MessageServiceDisplaySegment.sentence(
          String(localized: "%@ linked to this thread", comment: "Service message: actor"),
          [[actorSegment]]
        )
      case .pinnedMessage:
        return MessageServiceDisplaySegment.sentence(
          String(localized: "%@ pinned a message", comment: "Service message: actor"),
          [[actorSegment]]
        )
      case let .autoDelete(autoDelete):
        let period = Int(autoDelete.period)
        if period > 0 {
          return MessageServiceDisplaySegment.sentence(
            String(localized: "%1$@ set messages to auto-delete after %2$@", comment: "Service message: actor, then a period such as 1 week"),
            [[actorSegment], [MessageServiceDisplaySegment(text: ChatAutoDelete.label(period))]]
          )
        }
        return MessageServiceDisplaySegment.sentence(
          String(localized: "%@ turned off auto-delete", comment: "Service message: actor"),
          [[actorSegment]]
        )
      case let .gridTranscript(transcript):
        let body = text ?? ""
        if transcript.kind == .gridTranscriptTurn {
          let prefix = "Transcript · "
          let speech = body.hasPrefix(prefix) ? String(body.dropFirst(prefix.count)) : body
          return [
            MessageServiceDisplaySegment(text: prefix, tone: .tertiary),
            MessageServiceDisplaySegment(text: speech, tone: .primary),
          ]
        }
        // Status and continuation links retain the server's self-contained
        // text. The sender is an attribution owner, not the speaker.
        return transcriptStatusSegments(text: body)
      case nil:
        return nil
    }
  }

  private func transcriptStatusSegments(text: String) -> [MessageServiceDisplaySegment] {
    let source = text as NSString
    let threadEntities = (entities?.entities ?? []).filter {
      $0.type == .thread && $0.thread.chatID > 0 && $0.offset >= 0 && $0.length > 0
    }.sorted { $0.offset < $1.offset }
    var cursor = 0
    var segments: [MessageServiceDisplaySegment] = []
    for entity in threadEntities {
      guard entity.offset <= Int64(source.length),
            entity.length <= Int64(source.length) - entity.offset else { continue }
      let range = NSRange(location: Int(entity.offset), length: Int(entity.length))
      guard range.location >= cursor else { continue }
      if range.location > cursor {
        segments.append(.init(text: source.substring(with: NSRange(location: cursor, length: range.location - cursor))))
      }
      segments.append(.init(text: source.substring(with: range), link: .thread(entity.thread.chatID)))
      cursor = NSMaxRange(range)
    }
    if cursor < source.length {
      segments.append(.init(text: source.substring(from: cursor)))
    }
    return segments.isEmpty ? [.init(text: text)] : segments
  }

  /// Returns a string representation of the message, including emojis for different media types.
  var stringRepresentationWithEmoji: String {
    if let serviceFallbackText {
      serviceFallbackText
    } else if let text, !text.isEmpty {
      text
    } else if isSticker == true {
      MessagePreviewText.sticker(sticker)
    } else if let remoteVideo {
      MessagePreviewText.video(isAnimated: remoteVideo.isAnimated)
    } else if fileId != nil {
      "📄 File"
    } else if let _ = photoId {
      "🖼️ Photo"
    } else if let _ = videoId {
      "🎥 Video"
    } else if let _ = documentId {
      "📄 Document"
    } else if hasVoice {
      "🎤 Voice message"
    } else {
      "Message"
    }
  }

  /// Returns a string representation of the message without emoji prefixes.
  var stringRepresentationPlain: String {
    if let serviceFallbackText {
      serviceFallbackText
    } else if let text, !text.isEmpty {
      text
    } else if isSticker == true {
      MessagePreviewText.sticker(sticker, fallbackEmoji: nil)
    } else if let remoteVideo {
      MessagePreviewText.video(isAnimated: remoteVideo.isAnimated, includesEmoji: false)
    } else if fileId != nil {
      "File"
    } else if let _ = photoId {
      "Photo"
    } else if let _ = videoId {
      "Video"
    } else if let _ = documentId {
      "Document"
    } else if hasVoice {
      "Voice message"
    } else {
      "Message"
    }
  }

  var outgoing: Bool {
    out ?? false
  }
}

public enum MessagePreviewText {
  /// A pack sticker reads as the emoji it stands for.
  public static func sticker(_ sticker: InlineProtocol.Sticker?, fallbackEmoji: String? = "🖼️") -> String {
    [sticker?.emojis.first ?? fallbackEmoji, "Sticker"].compactMap(\.self).joined(separator: " ")
  }

  public static func video(isAnimated: Bool, includesEmoji: Bool = true) -> String {
    let label = isAnimated ? "GIF" : "Video"
    return includesEmoji ? "\(isAnimated ? "🎞️" : "🎥") \(label)" : label
  }

  /// A video that Inline stores. Until GIFs are on, a looping one is still called a video.
  public static func storedVideo(
    isAnimated: Bool, includesEmoji: Bool = true, gifsEnabled: Bool = ExperimentalFeatureFlags.gifsEnabled
  ) -> String {
    video(isAnimated: isAnimated && gifsEnabled, includesEmoji: includesEmoji)
  }

  public static func document(fileName: String?, includesEmoji: Bool = true) -> String {
    let normalizedName = fileName?
      .components(separatedBy: .whitespacesAndNewlines)
      .filter { !$0.isEmpty }
      .joined(separator: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let label: String = if let normalizedName, !normalizedName.isEmpty {
      normalizedName
    } else {
      "Document"
    }
    return includesEmoji ? "📄 \(label)" : label
  }
}

public extension InlineProtocol.Message {
  var stringRepresentationWithEmoji: String {
    if hasServiceMessage, let serviceFallbackText = serviceMessage.fallbackText {
      serviceFallbackText
    } else if let ownText {
      ownText
    } else if hasRemoteVideo {
      MessagePreviewText.video(isAnimated: remoteVideo.isAnimated)
    } else if isSticker == true {
      MessagePreviewText.sticker(hasSticker ? sticker : nil)
    } else if case .nudge = media.media {
      "👋 Nudge"
    } else if media.photo.hasPhoto {
      "🖼️ Photo"
    } else if media.video.hasVideo {
      MessagePreviewText.storedVideo(isAnimated: media.video.video.isAnimated)
    } else if media.document.hasDocument {
      MessagePreviewText.document(fileName: media.document.document.fileName)
    } else if media.voice.hasVoice {
      "🎤 Voice message"
    } else {
      "Message"
    }
  }

  var stringRepresentationPlain: String {
    if hasServiceMessage, let serviceFallbackText = serviceMessage.fallbackText {
      serviceFallbackText
    } else if let ownText {
      ownText
    } else if hasRemoteVideo {
      MessagePreviewText.video(isAnimated: remoteVideo.isAnimated, includesEmoji: false)
    } else if isSticker == true {
      MessagePreviewText.sticker(hasSticker ? sticker : nil, fallbackEmoji: nil)
    } else if case .nudge = media.media {
      "Nudge"
    } else if media.photo.hasPhoto {
      "Photo"
    } else if media.video.hasVideo {
      MessagePreviewText.storedVideo(isAnimated: media.video.video.isAnimated, includesEmoji: false)
    } else if media.document.hasDocument {
      MessagePreviewText.document(fileName: media.document.document.fileName, includesEmoji: false)
    } else if media.voice.hasVoice {
      "Voice message"
    } else {
      "Message"
    }
  }
}

public extension MessageService {
  var fallbackText: String? {
    switch event {
      case let .threadBacklink(backlink):
        if let sourceTitle = backlink.sourceDisplayTitle {
          return String(localized: "Linked from \(sourceTitle)")
        }
        return String(localized: "Linked from another thread")
      case .pinnedMessage:
        return String(localized: "Pinned a message")
      case let .autoDelete(autoDelete):
        return ChatAutoDelete.serviceText(period: Int(autoDelete.period))
      case .gridTranscript:
        // Its meaningful fallback is the encrypted Message.message text.
        return nil
      case nil:
        return nil
    }
  }
}

public extension MessageServiceThreadBacklink {
  var sourceDisplayTitle: String? {
    guard hasSourceTitle else { return nil }
    let trimmed = sourceTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  var sourceChatLink: MessageServiceDisplaySegment.Link? {
    guard hasSourceChatID, sourceChatID > 0 else { return nil }
    return .thread(sourceChatID)
  }
}

private extension Message {
  func serviceActorName(_ actorName: String?) -> String {
    if outgoing {
      return "You"
    }

    if let actorName = actorName?.trimmingCharacters(in: .whitespacesAndNewlines), !actorName.isEmpty {
      return actorName
    }

    return "Someone"
  }
}

// MARK: - DB Helpers

public extension Message {
  // todo create another one for fetching

  @discardableResult
  mutating func saveMessage(
    _ db: Database,
    onConflict: Database.ConflictResolution = .abort,
    publishChanges: Bool = false,
    preserveExistingBlockContentWhenMissing: Bool = true,
    knownNew: Bool = false
  ) throws -> Message {
    var isExisting = false

    // Check if message exists
    if knownNew {
      // The caller read the key in this transaction and found no row.
    } else if globalId == nil {
      if let existing = try? Message.fetchOne(db, messageId: messageId, chatId: chatId) {
        globalId = existing.globalId

        fileId = fileId ?? existing.fileId
        photoId = photoId ?? existing.photoId
        documentId = documentId ?? existing.documentId
        videoId = videoId ?? existing.videoId
        contentPayload = Message.mergedContentPayload(incoming: contentPayload, existing: existing.contentPayload)
        if preserveExistingBlockContentWhenMissing, blockContentPayload == nil {
          blockContentPayload = existing.blockContentPayload
        }
        hasLink = hasLink ?? existing.hasLink
        entities = entities ?? existing.entities
        groupedId = groupedId ?? existing.groupedId
        rev = max(rev, existing.rev)
        transactionId = existing.transactionId
        isExisting = true
      }
    } else {
      isExisting = true
    }

    updateHasLinkIfNeeded()

    // Save the message
    let savedMessage = try saveAndFetch(db, onConflict: .ignore)

    // Publish changes if needed
    if publishChanges {
      let messageForPublish = self
      let peer = peerId // Capture the peer value
      let wasExisting = isExisting

      db.afterNextTransaction { _ in
        Task { @MainActor in
          if wasExisting {
            await MessagesPublisher.shared.messageUpdated(message: messageForPublish, peer: peer, animated: false)
          } else {
            await MessagesPublisher.shared.messageAdded(message: messageForPublish, peer: peer)
          }
        }
      }
    }

    return savedMessage
  }
}

public extension ApiMessage {
  func saveFullMessage(
    _ db: Database, publishChanges: Bool = false
  )
    throws -> Message
  {
    let existing = try? Message.fetchOne(db, key: ["messageId": id, "chatId": chatId])
    let isUpdate = existing != nil
    var message = Message(from: self)

    if let existing {
      message.globalId = existing.globalId
      message.status = existing.status
      message.fileId = existing.fileId
      message.text = existing.text
      message.contentPayload = existing.contentPayload
      message.blockContentPayload = existing.blockContentPayload
      message.actions = existing.actions
      message.transactionId = existing.transactionId
      message.hasLink = existing.hasLink
      message.editDate = editDate.map { Date(timeIntervalSince1970: TimeInterval($0)) }
      message.rev = max(message.rev, existing.rev)
      // ... anything else?
    } else {
      // attach main photo
      // TODO: handle multiple files
      let file: File? =
        if let photo = photo?.first {
          try? File.save(db, apiPhoto: photo)
        } else {
          nil
        }
      message.fileId = file?.id
      message.resourceFlags = MessageResourceFlags.classify(message).rawValue

      try message.saveMessage(db, publishChanges: false) // publish is below
    }

    if publishChanges {
      let messageForPublish = message
      let peer = messageForPublish.peerId
      // Publish changes when save is successful
      if isUpdate {
        db.afterNextTransaction { _ in
          Task { @MainActor in
            await MessagesPublisher.shared.messageUpdated(message: messageForPublish, peer: peer, animated: false)
          }
        }
      } else {
        db.afterNextTransaction { _ in
          // This code runs after the transaction successfully commits
          Task { @MainActor in
            await MessagesPublisher.shared.messageAdded(message: messageForPublish, peer: peer)
          }
        }
      }
    }

    return message
  }
}

enum ProtocolMessageSaveDisposition: Equatable, Sendable {
  case inserted
  case newer
  case equal
  case stale

  var isAccepted: Bool {
    self != .stale
  }
}

extension Message {
  /// Keyed lookup through a cached statement. `fetchOne(db, key:)` compiles its SQL on every call, and
  /// update apply runs it for every incoming message.
  static func fetchOne(_ db: Database, messageId: Int64, chatId: Int64) throws -> Message? {
    try Message.fetchOne(
      db.cachedStatement(sql: "SELECT * FROM message WHERE messageId = ? AND chatId = ?"),
      arguments: [messageId, chatId]
    )
  }
}

struct ProtocolMessageSaveResult: Equatable, Sendable {
  let message: Message
  let disposition: ProtocolMessageSaveDisposition
  let textOrEntitiesChanged: Bool
}

public extension Message {
  static func save(
    _ db: Database,
    protocolMessage: InlineProtocol.Message,
    publishChanges: Bool = false,
    materializeMissingReferences: Bool = false,
    authoritativeSnapshot: Bool = false
  ) throws -> Message {
    try saveWithResult(
      db,
      protocolMessage: protocolMessage,
      publishChanges: publishChanges,
      materializeMissingReferences: materializeMissingReferences,
      authoritativeSnapshot: authoritativeSnapshot
    ).message
  }

  internal static func saveWithResult(
    _ db: Database,
    protocolMessage: InlineProtocol.Message,
    publishChanges: Bool = false,
    materializeMissingReferences: Bool = false,
    authoritativeSnapshot: Bool = false
  ) throws -> ProtocolMessageSaveResult {
    let id = protocolMessage.id
    let chatId = protocolMessage.chatID
    let existing = try Message.fetchOne(db, messageId: id, chatId: chatId)
    let insertsWithinKnownSpan: Bool = if existing == nil, id > 0 {
      try (Int64.fetchOne(
        db.cachedStatement(sql: "SELECT MAX(messageId) FROM message WHERE chatId = ? AND messageId > 0"),
        arguments: [chatId]
      ) ?? 0) >= id
    } else {
      false
    }
    let disposition = protocolSaveDisposition(
      protocolMessage: protocolMessage,
      existing: existing
    )

    // A lower revision, or an unversioned snapshot after a versioned one, is a
    // complete no-op. This check intentionally precedes reference/media
    // materialization so stale snapshots cannot mutate side tables.
    if disposition == .stale, let existing {
      return ProtocolMessageSaveResult(
        message: existing,
        disposition: .stale,
        textOrEntitiesChanged: false
      )
    }

    if materializeMissingReferences {
      try ensureLocalReferences(db, protocolMessage: protocolMessage)
    }

    let isUpdate = existing != nil
    var message = Message(from: protocolMessage)
    if protocolMessage.attachments.attachments.contains(where: {
      if case .urlPreview = $0.attachment {
        return true
      }
      return false
    }) {
      message.hasLink = true
    }
    let textOrEntitiesChanged = existing.map {
      let sameText: Bool = switch ($0.text, message.text) {
        case let (previous?, current?): previous.utf8.elementsEqual(current.utf8)
        case (nil, nil): true
        default: false
      }
      // Entity and block offsets address literal UTF-16, not Swift String's
      // canonical Unicode equivalence. Translation invalidation must agree.
      return !sameText || $0.entities != message.entities
    } ?? false

    if protocolMessage.hasBlockContent {
      do {
        try materializeBlockPhotos(db, blocks: protocolMessage.blockContent.blocks)
      } catch {
        // Rich content is an additive projection. A malformed or temporarily
        // unmaterializable photo must not prevent the ordinary message from
        // being stored and rendered through its text/entities fallback.
        Self.log.error("Failed to materialize rich-content photos", error: error)
        message.blockContentPayload = nil
      }
    }
    message.pinned = try PinnedMessage.isPinned(db, chatId: chatId, messageId: id)

    if let existing {
      message.globalId = existing.globalId
      message.randomId = existing.randomId
      if !authoritativeSnapshot {
        message.status = existing.status
      }
      message.fileId = existing.fileId
      if !authoritativeSnapshot {
        message.date = existing.date
      }
      if !authoritativeSnapshot && !protocolMessage.hasMedia {
        message.photoId = message.photoId ?? existing.photoId
        message.videoId = message.videoId ?? existing.videoId
        message.documentId = message.documentId ?? existing.documentId
      }
      message.transactionId = message.transactionId ?? existing.transactionId
      if !authoritativeSnapshot {
        message.isSticker = message.isSticker ?? existing.isSticker
        message.hasLink = message.hasLink ?? existing.hasLink
        // A send's own album id until the server echoes it.
        message.groupedId = message.groupedId ?? existing.groupedId
      }
      message.editDate = message.editDate ?? existing.editDate
      message.repliedToMessageId = message.repliedToMessageId ?? existing.repliedToMessageId
      message.forwardFromPeerUserId = message.forwardFromPeerUserId ?? existing.forwardFromPeerUserId
      message.forwardFromPeerThreadId = message.forwardFromPeerThreadId ?? existing.forwardFromPeerThreadId
      message.forwardFromMessageId = message.forwardFromMessageId ?? existing.forwardFromMessageId
      message.forwardFromUserId = message.forwardFromUserId ?? existing.forwardFromUserId
      if authoritativeSnapshot {
        // A full snapshot owns presence as well as value. Only same-voice local
        // bytes are retained; omitted structural associations stay omitted.
        if var payload = message.contentPayload, payload.hasVoice {
          payload.voice = mergedVoiceContent(incoming: payload.voice, existing: existing.voiceContent)
          message.contentPayload = payload
        }
      } else {
        message.contentPayload = mergedContentPayload(
          incoming: message.contentPayload,
          existing: existing.contentPayload
        )
      }
      // Its pack was taken down: the server now sends words in the sticker's place.
      if !protocolMessage.hasSticker, !protocolMessage.isSticker, message.contentPayload?.hasSticker == true {
        message.contentPayload?.clearSticker()
        if let payload = message.contentPayload, !hasContentPayload(payload) { message.contentPayload = nil }
        message.photoId = protocolMessage.hasMedia ? message.photoId : nil
      }
      // The server's message says whether there is a remote video, and a sent GIF is a video like any other.
      if var payload = message.contentPayload,
         payload.hasGifID || (payload.hasRemoteVideo && !protocolMessage.hasRemoteVideo)
      {
        payload.clearGifID()
        if !protocolMessage.hasRemoteVideo { payload.clearRemoteVideo() }
        message.contentPayload = hasContentPayload(payload) ? payload : nil
      }
      if authoritativeSnapshot || protocolMessage.hasMedia, !protocolMessage.media.voice.hasVoice {
        message.setVoiceContent(nil)
      }
      if authoritativeSnapshot || protocolMessage.hasMedia {
        message.fileId = nil
      }
      if !protocolMessage.hasActions {
        message.actions = nil
      }

      if protocolMessage.hasReactions {
        for reaction in protocolMessage.reactions.reactions {
          Self.log.debug("Saving reaction: \(reaction)")
          try Reaction.save(db, protocolMessage: reaction)
        }
      }

      // Update media selectively if needed
      if protocolMessage.hasMedia {
        try processMediaAttachments(db, protocolMessage: protocolMessage, message: &message)
      }

      if authoritativeSnapshot, let globalId = message.globalId {
        try Attachment.filter(Column("messageId") == globalId).deleteAll(db)
      }

      // 2. Then save attachments, using the now-persisted message.globalId
      if protocolMessage.hasAttachments {
        for attachment in protocolMessage.attachments.attachments {
          let saved = try Attachment.saveWithInnerItems(
            db,
            attachment: attachment,
            messageClientGlobalId: message.globalId!
          )
          if authoritativeSnapshot,
             saved.messageId != message.globalId
          {
            throw HistoryPageAdmissionError.rejected("attachment owner")
          }
        }
      }

      message.resourceFlags = MessageResourceFlags.classify(message).rawValue
      if !authoritativeSnapshot {
        // Partial updates must not reconstruct a previously suppressed tag from
        // stale omitted media. Explicit media/text fields alone replace tags.
        let mediaMask: MessageResourceFlags = [.photo, .video, .file, .voice]
        if !protocolMessage.hasMedia {
          message.resourceFlags = (message.resourceFlags & ~mediaMask.rawValue)
            | (existing.resourceFlags & mediaMask.rawValue)
        }
        if !protocolMessage.hasMessage, !protocolMessage.hasEntities, !protocolMessage.hasHasLink_p {
          message.resourceFlags = (message.resourceFlags & ~MessageResourceFlags.link.rawValue)
            | (existing.resourceFlags & MessageResourceFlags.link.rawValue)
        }
      }
      message = try message.saveMessage(
        db,
        publishChanges: false,
        preserveExistingBlockContentWhenMissing: false
      ) // publish is below
    } else {
      // Process media attachments if present
      if protocolMessage.hasMedia {
        try processMediaAttachments(db, protocolMessage: protocolMessage, message: &message)
      }

      message.resourceFlags = MessageResourceFlags.classify(message).rawValue

      // `existing` was read in this transaction: there is no row to merge with.
      message = try message.saveMessage(db, publishChanges: false, knownNew: true) // publish is below

      if protocolMessage.hasReactions {
        for reaction in protocolMessage.reactions.reactions {
          try Reaction.save(db, protocolMessage: reaction)
        }
      }

      if protocolMessage.hasAttachments {
        for attachment in protocolMessage.attachments.attachments {
          let saved = try Attachment.saveWithInnerItems(
            db,
            attachment: attachment,
            messageClientGlobalId: message.globalId!
          )
          if authoritativeSnapshot,
             saved.messageId != message.globalId
          {
            throw HistoryPageAdmissionError.rejected("attachment owner")
          }
        }
      }
    }

    if insertsWithinKnownSpan || (existing.map { $0.resourceFlags != message.resourceFlags } ?? false) {
      try HistoryPageAdmissionToken.advanceRevision(db, chatId: chatId)
    }

    if publishChanges {
      let messageForPublish = message
      let peer = messageForPublish.peerId
      // Publish changes when save is successful
      if isUpdate {
        db.afterNextTransaction { _ in
          Task { @MainActor in
            await MessagesPublisher.shared.messageUpdated(message: messageForPublish, peer: peer, animated: false)
          }
        }
      } else {
        db.afterNextTransaction { _ in
          // This code runs after the transaction successfully commits
          Task { @MainActor in
            await MessagesPublisher.shared.messageAdded(message: messageForPublish, peer: peer)
          }
        }
      }
    }

    return ProtocolMessageSaveResult(
      message: message,
      disposition: disposition,
      textOrEntitiesChanged: textOrEntitiesChanged
    )
  }

  private static func protocolSaveDisposition(
    protocolMessage: InlineProtocol.Message,
    existing: Message?
  ) -> ProtocolMessageSaveDisposition {
    guard let existing else { return .inserted }

    guard protocolMessage.hasRev else {
      return existing.rev > 0 ? .stale : .equal
    }
    if protocolMessage.rev < existing.rev {
      return .stale
    }
    if protocolMessage.rev > existing.rev {
      return .newer
    }
    return .equal
  }

  private static func ensureLocalReferences(_ db: Database, protocolMessage: InlineProtocol.Message) throws {
    try ensureUserExists(db, userId: protocolMessage.fromID)
    let date = Date(timeIntervalSince1970: TimeInterval(protocolMessage.date))

    switch protocolMessage.peerID.toPeer() {
      case let .user(userId):
        try ensureUserExists(db, userId: userId)
        try ensurePrivateChatExists(
          db,
          chatId: protocolMessage.chatID,
          peerUserId: userId,
          date: date
        )

      case let .thread(threadId):
        try ensureThreadChatExists(
          db,
          chatId: protocolMessage.chatID,
          date: date
        )
        if threadId != protocolMessage.chatID {
          try ensureThreadChatExists(
            db,
            chatId: threadId,
            date: date
          )
        }
    }

    guard protocolMessage.hasFwdFrom else { return }

    let forwardHeader = protocolMessage.fwdFrom
    try ensureUserExists(db, userId: forwardHeader.fromID)

    guard forwardHeader.hasFromPeerID else { return }

    switch forwardHeader.fromPeerID.toPeer() {
      case let .user(userId):
        try ensureUserExists(db, userId: userId)
      case let .thread(threadId):
        try ensureThreadChatExists(db, chatId: threadId, date: date)
    }
  }

  /// Existence checks run for every applied message: a cached statement, no record decode.
  private static func rowExists(_ db: Database, sql: String, id: Int64) throws -> Bool {
    try Bool.fetchOne(db.cachedStatement(sql: sql), arguments: [id]) ?? false
  }

  private static func ensureUserExists(_ db: Database, userId: Int64) throws {
    guard userId > 0 else { return }
    guard try !rowExists(db, sql: "SELECT EXISTS(SELECT 1 FROM user WHERE id = ?)", id: userId) else { return }
    try User(id: userId, email: nil, firstName: nil).insert(db)
  }

  private static func ensurePrivateChatExists(
    _ db: Database,
    chatId: Int64,
    peerUserId: Int64,
    date: Date
  ) throws {
    guard chatId > 0 else { return }
    guard peerUserId > 0 else { return }
    guard try !rowExists(db, sql: "SELECT EXISTS(SELECT 1 FROM chat WHERE id = ?)", id: chatId) else { return }
    try Chat(
      id: chatId,
      date: date,
      type: .privateChat,
      title: nil,
      spaceId: nil,
      peerUserId: peerUserId
    ).insert(db)
  }

  private static func ensureThreadChatExists(
    _ db: Database,
    chatId: Int64,
    date: Date
  ) throws {
    guard chatId > 0 else { return }
    guard try !rowExists(db, sql: "SELECT EXISTS(SELECT 1 FROM chat WHERE id = ?)", id: chatId) else { return }
    try Chat(
      id: chatId,
      date: date,
      type: .thread,
      title: nil,
      spaceId: nil
    ).insert(db)
  }

  private static func processMediaAttachments(
    _ db: Database,
    protocolMessage: InlineProtocol.Message,
    message: inout Message
  ) throws {
    switch protocolMessage.media.media {
      case let .photo(photoMessage):
        try processPhotoAttachment(db, photoMessage: photoMessage.photo, message: &message)

      case let .video(videoMessage):
        try processVideoAttachment(db, videoMessage: videoMessage.video, message: &message)

      case let .document(documentMessage):
        try processDocumentAttachment(db, documentMessage: documentMessage.document, message: &message)

      case let .voice(voiceMessage):
        processVoiceAttachment(voiceMessage: voiceMessage.voice, message: &message)

      default:
        break
    }
  }

  private static func processPhotoAttachment(
    _ db: Database,
    photoMessage: InlineProtocol.Photo,
    message: inout Message
  ) throws {
    // Use the new update method that preserves local paths
    let photo = try Photo.updateFromProtocol(db, protoPhoto: photoMessage)

    // Update message with photo reference
    message.photoId = photo.photoId
  }

  private static func processVideoAttachment(
    _ db: Database,
    videoMessage: InlineProtocol.Video,
    message: inout Message
  ) throws {
    // Process thumbnail photo if present
    var thumbnailPhotoId: Int64?
    if videoMessage.hasPhoto {
      let photo = try Photo.updateFromProtocol(db, protoPhoto: videoMessage.photo)
      thumbnailPhotoId = photo.id
    }

    // Use the new update method that preserves local path
    let video = try Video.updateFromProtocol(db, protoVideo: videoMessage, thumbnailPhotoId: thumbnailPhotoId)

    // Update message with video reference
    message.videoId = video.videoId
  }

  private static func processDocumentAttachment(
    _ db: Database,
    documentMessage: InlineProtocol.Document,
    message: inout Message
  ) throws {
    var thumbnailPhotoId: Int64?
    if documentMessage.hasPhoto {
      let photo = try Photo.updateFromProtocol(db, protoPhoto: documentMessage.photo)
      thumbnailPhotoId = photo.id
    }

    // Use the new update method that preserves local path
    let document = try Document.updateFromProtocol(
      db,
      protoDocument: documentMessage,
      thumbnailPhotoId: thumbnailPhotoId
    )

    // Update message with document reference
    message.documentId = document.documentId
  }

  private static func processVoiceAttachment(
    voiceMessage: InlineProtocol.Voice,
    message: inout Message
  ) {
    message.contentPayload = mergedContentPayload(
      incoming: contentPayload(from: voiceMessage),
      existing: message.contentPayload
    )
  }
}

public extension Message {
  var isEdited: Bool {
    editDate != nil
  }

  var hasPhoto: Bool {
    fileId != nil || photoId != nil
  }

  var hasVideo: Bool {
    videoId != nil
  }

  var voiceContent: Client_MessageVoiceContent? {
    guard let contentPayload, contentPayload.hasVoice else { return nil }
    return contentPayload.voice
  }

  var hasVoice: Bool {
    voiceContent != nil
  }

  var voiceRemoteId: Int64? {
    guard let voiceContent else { return nil }
    return voiceContent.voiceID > 0 ? voiceContent.voiceID : nil
  }

  var voiceLocalRelativePath: String? {
    guard let voiceContent else { return nil }
    let trimmed = voiceContent.localRelativePath.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  var voiceLocalURL: URL? {
    guard let voiceLocalRelativePath else { return nil }
    return FileCache.getUrl(for: .voices, localPath: voiceLocalRelativePath)
  }

  var hasText: Bool {
    if isSubthreadPlacement {
      return false
    }
    guard let text else { return false }
    return !text.isEmpty
  }

  mutating func setVoiceContent(_ voiceContent: Client_MessageVoiceContent?) {
    var payload = contentPayload ?? Client_MessageContentPayload()
    if let voiceContent {
      payload.voice = voiceContent
    } else {
      payload.clearVoice()
    }
    contentPayload = Self.hasContentPayload(payload) ? payload : nil
  }

  mutating func setVoiceLocalRelativePath(_ localRelativePath: String?) {
    guard var voiceContent else { return }
    voiceContent.localRelativePath = localRelativePath ?? ""
    setVoiceContent(voiceContent)
  }

  var replyThreadSummary: MessageReplies? {
    guard let contentPayload, contentPayload.hasReplies else { return nil }
    return contentPayload.replies
  }

  var threadCard: MessageThreadCard? {
    if let contentPayload, contentPayload.hasSubthread {
      let subthread = contentPayload.subthread
      guard subthread.chatID > 0 else { return nil }

      let kind: MessageThreadCard.Kind
      switch subthread.kind {
        case .reply:
          kind = .reply
        case .subthread:
          kind = .subthread
        case .unspecified, .UNRECOGNIZED:
          return nil
      }

      let title = subthread.hasTitle
        ? subthread.title.trimmingCharacters(in: .whitespacesAndNewlines)
        : nil
      if kind == .subthread, title?.isEmpty != false {
        return nil
      }

      return MessageThreadCard(
        chatId: subthread.chatID,
        kind: kind,
        title: title?.isEmpty == false ? title : nil,
        messageCount: Int(subthread.messageCount),
        hasUnread: subthread.hasUnread_p,
        recentAuthorUserIds: subthread.recentAuthorUserIds
      )
    }

    guard let replies = replyThreadSummary, replies.chatID > 0 else { return nil }
    return MessageThreadCard(
      chatId: replies.chatID,
      kind: .reply,
      title: nil,
      messageCount: Int(replies.replyCount),
      hasUnread: replies.hasUnread_p,
      recentAuthorUserIds: replies.recentReplierUserIds
    )
  }

  var threadCardPeer: Peer? {
    guard let threadCard else { return nil }
    return .thread(id: threadCard.chatId)
  }

  var hasThreadCard: Bool {
    guard let threadCard else { return false }
    return threadCard.kind == .subthread || threadCard.messageCount > 0
  }

  var isSubthreadPlacement: Bool {
    threadCard?.kind == .subthread
  }

  var replyThreadPeer: Peer? {
    threadCardPeer
  }

  var replyThreadRecentReplierUserIds: [Int64] {
    threadCard?.recentAuthorUserIds ?? []
  }

  var hasReplyThreadSummary: Bool {
    hasThreadCard
  }
}

public struct MessageThreadCard: Equatable, Sendable {
  public enum Kind: Equatable, Sendable {
    case reply
    case subthread
  }

  public let chatId: Int64
  public let kind: Kind
  public let title: String?
  public let messageCount: Int
  public let hasUnread: Bool
  public let recentAuthorUserIds: [Int64]
}

public extension Message {
  enum AdjacentMessageSide: Sendable {
    case older
    case newer
  }

  /// The nearest server message ID on one side of `messageId` in a peer's timeline,
  /// or nil when no saved message lies there.
  ///
  /// This is one seek in the `(chatId, messageId)` index. The peer check is
  /// deliberately unindexed (`+column`) so SQLite keeps that seek instead of
  /// scanning and sorting the peer's whole timeline.
  static func adjacentMessageId(
    _ db: Database,
    chatId: Int64,
    peer: Peer,
    _ side: AdjacentMessageSide,
    of messageId: Int64
  ) throws -> Int64? {
    let (peerColumn, peerValue): (String, Int64) = switch peer {
      case let .thread(id): ("peerThreadId", id)
      case let .user(id): ("peerUserId", id)
    }
    let (comparison, order) = switch side {
      case .older: ("<", "DESC")
      case .newer: (">", "ASC")
    }
    return try Int64.fetchOne(
      db,
      sql: """
      SELECT messageId FROM message
      WHERE chatId = ? AND messageId > 0 AND messageId \(comparison) ? AND +\(peerColumn) = ?
      ORDER BY messageId \(order)
      LIMIT 1
      """,
      arguments: [chatId, messageId, peerValue]
    )
  }
}

public extension Message {
  /// Points the chat's `lastMsgId` at its newest message: the highest confirmed id, unless a
  /// pending or failed send sorts after it.
  internal static func promoteLastMessage(_ db: Database, chatId: Int64) throws {
    let confirmedCursor = try Message
      .filter(Column("chatId") == chatId && Column("messageId") > 0)
      .filter(Column("status") == nil || Column("status") == MessageSendingStatus.sent)
      .order(Column("messageId").desc)
      .fetchCursor(db)
    let confirmed = try firstActivityMessage(in: confirmedCursor)
    let optimisticCursor = try Message
      .filter(Column("chatId") == chatId)
      .filter(Column("messageId") <= 0 || [MessageSendingStatus.sending, .failed].contains(Column("status")))
      // Newest first, as the timeline sorts them: at one date a pending send follows a numbered
      // row, and pending sends keep their insertion order (their temporary ids are random).
      .order(sql: "date DESC, messageId > 0, CASE WHEN messageId > 0 THEN messageId END DESC, globalId DESC")
      .fetchCursor(db)
    let optimistic = try firstActivityMessage(in: optimisticCursor)
    var survivor = confirmed
    if let optimistic, Chat.shouldAdvanceLastMessage(
      currentLastMsgId: confirmed?.messageId,
      currentLastMsgDate: confirmed?.date,
      newLastMsgId: optimistic.messageId,
      newDate: optimistic.date
    ) {
      survivor = optimistic
    }
    try Chat.filter(Chat.Columns.id == chatId).updateAll(db, Chat.Columns.lastMsgId.set(to: survivor?.messageId))
  }

  /// Deletes the given messages from the database and makes sure the parent chat's
  /// `lastMsgId` stays consistent after the deletion.
  ///
  /// - Parameters:
  ///   - db: The GRDB `Database` instance to perform the deletion on.
  ///   - messageIds: An array of **absolute** message IDs to delete.
  ///   - chatId: The identifier of the chat the messages belong to.
  /// - Returns: Whether unread messages that are not stored here may be among them, so only the server
  ///   knows the chat's unread count now.
  /// - Throws: Rethrows any database error that occurs.
  @discardableResult
  static func deleteMessages(
    _ db: Database,
    messageIds: [Int64],
    chatId: Int64,
    deleteMedia: Bool = false
  ) throws -> Bool {
    let needsServerCount = try Dialog.uncountMessages(db, chatId: chatId, messageIds: messageIds)
    let promotesLast = try Chat.fetchOne(db, id: chatId)?.lastMsgId.map(messageIds.contains) ?? false
    if promotesLast {
      // The composite SET NULL FK would also null chat.id. Clear its nullable
      // coordinate explicitly, then choose a survivor after the entire batch.
      try Chat.filter(Chat.Columns.id == chatId).updateAll(db, Chat.Columns.lastMsgId.set(to: nil))
    }
    for start in stride(from: 0, to: messageIds.count, by: 500) {
      let chunk = Array(messageIds[start ..< min(start + 500, messageIds.count)])
      try Message.filter(Column("chatId") == chatId)
        .filter(chunk.contains(Column("messageId"))).deleteAll(db)
      // A server deletion can target a message outside the local cache.
      try Acknowledgement.filter(Acknowledgement.Columns.chatId == chatId)
        .filter(chunk.contains(Acknowledgement.Columns.maxId)).deleteAll(db)
    }
    if promotesLast {
      try promoteLastMessage(db, chatId: chatId)
    }
    // A delete of an uncached coordinate still fences every dispatched page.
    try HistoryPageAdmissionToken.advanceRevision(db, chatId: chatId)
    if let account = try? Auth.shared.handle.beginAccountMutation() {
      let nativeMessageIDs = messageIds.filter { $0 > 0 }
      if !nativeMessageIDs.isEmpty {
        db.afterNextTransaction { _ in
          Task { @MainActor in
            await FileDownloader.shared.discardMessageDownloads(
              accountToken: account, chatID: chatId, messageIDs: nativeMessageIDs
            )
          }
        }
      }
    }
    return needsServerCount
  }

  /// Generated transcript rows are history, never sidebar activity. The
  /// existing protobuf payload requires decoding; a cursor avoids loading a
  /// whole transcript into memory when an ordinary chat-tail message is deleted.
  private static func firstActivityMessage(in cursor: RecordCursor<Message>) throws -> Message? {
    while let message = try cursor.next() {
      if !message.isGridTranscript { return message }
    }
    return nil
  }
}

// MARK: - Row coding

// Hand-written row coding for the hottest record. The synthesized Codable path costs a keyed lookup,
// `contains` and `decodeNil` per optional column plus a dynamic cast per value: ~45% of a 100-message
// bundle page and of each applied insert. Same columns, NULL for nil, and the same conversions as GRDB's
// Codable decoding of DatabaseValueConvertible values (a value that fails to convert throws).
// `MessageRowCodingTests` pins this to `CodingKeys`.
extension Message {
  public init(row: Row) throws {
    globalId = try row.decode(Int64?.self, forColumn: "globalId")
    randomId = try row.decode(Int64?.self, forColumn: "randomId")
    messageId = try row.decode(Int64.self, forColumn: "messageId")
    date = try row.decode(Date.self, forColumn: "date")
    text = try row.decode(String?.self, forColumn: "text")
    peerUserId = try row.decode(Int64?.self, forColumn: "peerUserId")
    peerThreadId = try row.decode(Int64?.self, forColumn: "peerThreadId")
    chatId = try row.decode(Int64.self, forColumn: "chatId")
    storedFromId = try row.decode(Int64?.self, forColumn: "fromId")
    mentioned = try row.decode(Bool?.self, forColumn: "mentioned")
    out = try row.decode(Bool?.self, forColumn: "out")
    pinned = try row.decode(Bool?.self, forColumn: "pinned")
    editDate = try row.decode(Date?.self, forColumn: "editDate")
    rev = try row.decode(Int64.self, forColumn: "rev")
    fileId = try row.decode(String?.self, forColumn: "fileId")
    status = try row.decode(MessageSendingStatus?.self, forColumn: "status")
    repliedToMessageId = try row.decode(Int64?.self, forColumn: "repliedToMessageId")
    forwardFromPeerUserId = try row.decode(Int64?.self, forColumn: "forwardFromPeerUserId")
    forwardFromPeerThreadId = try row.decode(Int64?.self, forColumn: "forwardFromPeerThreadId")
    forwardFromMessageId = try row.decode(Int64?.self, forColumn: "forwardFromMessageId")
    forwardFromUserId = try row.decode(Int64?.self, forColumn: "forwardFromUserId")
    photoId = try row.decode(Int64?.self, forColumn: "photoId")
    videoId = try row.decode(Int64?.self, forColumn: "videoId")
    documentId = try row.decode(Int64?.self, forColumn: "documentId")
    contentPayload = try row.decode(Client_MessageContentPayload?.self, forColumn: "contentPayload")
    blockContentPayload = try row.decode(BlockContentPayload?.self, forColumn: "blockContentPayload")
    transactionId = try row.decode(String?.self, forColumn: "transactionId")
    isSticker = try row.decode(Bool?.self, forColumn: "isSticker")
    hasLink = try row.decode(Bool?.self, forColumn: "hasLink")
    entities = try row.decode(MessageEntities?.self, forColumn: "entities")
    resourceFlags = try row.decode(Int64.self, forColumn: "resourceFlags")
    groupedId = try row.decode(Int64?.self, forColumn: "groupedId")
  }

  public func encode(to container: inout PersistenceContainer) throws {
    container["globalId"] = globalId
    container["randomId"] = randomId
    container["messageId"] = messageId
    container["date"] = date
    container["text"] = text
    container["peerUserId"] = peerUserId
    container["peerThreadId"] = peerThreadId
    container["chatId"] = chatId
    container["fromId"] = storedFromId
    container["mentioned"] = mentioned
    container["out"] = out
    container["pinned"] = pinned
    container["editDate"] = editDate
    container["rev"] = rev
    container["fileId"] = fileId
    container["status"] = status
    container["repliedToMessageId"] = repliedToMessageId
    container["forwardFromPeerUserId"] = forwardFromPeerUserId
    container["forwardFromPeerThreadId"] = forwardFromPeerThreadId
    container["forwardFromMessageId"] = forwardFromMessageId
    container["forwardFromUserId"] = forwardFromUserId
    container["photoId"] = photoId
    container["videoId"] = videoId
    container["documentId"] = documentId
    container["contentPayload"] = contentPayload
    container["blockContentPayload"] = blockContentPayload
    container["transactionId"] = transactionId
    container["isSticker"] = isSticker
    container["hasLink"] = hasLink
    container["entities"] = entities
    container["resourceFlags"] = resourceFlags
    container["groupedId"] = groupedId
  }
}

/// Link detection answers for recently seen texts. NSDataDetector is the costliest step of saving a
/// message, and one save asks twice (building the record, then saving it). Batch applies also detect
/// before taking the writer, so the lookups inside the transaction are hits. Bounded by entry count and
/// text length; cleared when full.
final class LinkDetectionMemo: Sendable {
  static let shared = LinkDetectionMemo()

  let capacity: Int
  /// Longer texts are detected every time instead of being kept.
  let maxTextLength: Int
  private let memo = OSAllocatedUnfairLock(initialState: [String: Bool]())

  init(capacity: Int = 512, maxTextLength: Int = 4096) {
    self.capacity = capacity
    self.maxTextLength = maxTextLength
  }

  func cached(_ text: String) -> Bool? {
    memo.withLock { $0[text] }
  }

  /// Whether `store` keeps an answer for `text`.
  func keeps(_ text: String) -> Bool {
    text.utf16.count <= maxTextLength
  }

  func store(_ text: String, _ hasLink: Bool) {
    guard keeps(text) else { return }
    memo.withLock { memo in
      if memo.count >= capacity { memo.removeAll(keepingCapacity: true) }
      memo[text] = hasLink
    }
  }

  /// Makes room for `count` new entries now, so a batch prewarmed before a write isn't cleared halfway.
  func reserve(_ count: Int) {
    memo.withLock { memo in
      if memo.count + count > capacity { memo.removeAll(keepingCapacity: true) }
    }
  }
}
