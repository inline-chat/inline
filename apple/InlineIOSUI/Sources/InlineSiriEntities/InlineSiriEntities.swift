#if compiler(>=6.4)
import AppIntents
import CoreTransferable
import Foundation
import GeoToolbox
import LinkPresentation
import UniformTypeIdentifiers

// Standard OS 27 shapes stay separate from the identifiers/types used by existing shortcuts.
// Queries resolve on demand. Declaring these entities does not index private message history.
@available(iOS 27.0, macOS 27.0, *)
@AppEntity(schema: .messages.messagePerson)
public struct InlineSiriPersonEntity {
  public static let defaultQuery = InlineSiriPersonQuery()
  public var id: String
  public var person: IntentPerson
  public var displayRepresentation: DisplayRepresentation { person.displayRepresentation }

  package init(userID: Int64, accountID: Int64, name: String, username: String? = nil) {
    id = "p1:\(accountID):\(userID)"
    let username = username?.trimmingCharacters(in: .whitespacesAndNewlines)
    let handle = username.flatMap { $0.isEmpty ? nil : IntentPerson.Handle(applicationDefined: "inline:username:\($0)", label: String(localized: "Inline")) }
    person = IntentPerson(
      identifier: .applicationDefined(id),
      name: .displayName(name),
      handle: handle,
      aliases: [IntentPerson.Handle(applicationDefined: "inline:user:\(userID)", label: String(localized: "Inline"))],
      isMe: userID == accountID
    )
  }

  package func userID(for accountID: Int64) -> Int64? {
    let parts = id.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[0] == "p1", Int64(parts[1]) == accountID,
          let userID = Int64(parts[2]), userID > 0 else { return nil }
    return userID
  }

  package var inlineDisplayName: String {
    switch person.name {
    case let .displayName(value): value
    case let .components(value): PersonNameComponentsFormatter.localizedString(from: value, style: .default)
    case .unknown: String(localized: "Inline User")
    @unknown default: String(localized: "Inline User")
    }
  }

  package var username: String? {
    guard let handle = person.handle, case let .applicationDefined(value) = handle.value,
          value.hasPrefix("inline:username:") else { return nil }
    return String(value.dropFirst("inline:username:".count))
  }
}

@available(iOS 27.0, macOS 27.0, *)
extension InlineSiriPersonEntity: Transferable {
  public static var transferRepresentation: some TransferRepresentation {
    IntentValueRepresentation(exporting: \.person)
  }
}

@available(iOS 27.0, macOS 27.0, *)
@AppEntity(schema: .messages.conversation)
public struct InlineSiriConversationEntity {
  public static let defaultQuery = InlineSiriConversationQuery()
  public var id: String
  public var recipients: [InlineSiriPersonEntity]
  public var displayName: String
  public var previewText: AttributedString
  public var conversationName: String?
  public var isRead: Bool
  public var attributes: Set<InlineSiriConversationAttribute>
  public var dateLastActive: Date?
  @Property(title: "Context") public var context: String
  @Property(title: "Unread Count") public var unreadCount: Int
  public var displayRepresentation: DisplayRepresentation {
    .init(title: "\(displayName)", subtitle: "\(context)")
  }

  package init(
    id: InlineIntentChatID,
    recipients: [InlineSiriPersonEntity],
    name: String,
    context: String,
    previewText: String,
    unreadCount: Int,
    isRead: Bool,
    isPinned: Bool,
    dateLastActive: Date
  ) {
    self.id = id.rawValue
    displayName = name
    conversationName = name
    self.context = context
    self.previewText = AttributedString(previewText)
    self.unreadCount = unreadCount
    self.isRead = isRead
    attributes = isPinned ? [.favorited] : []
    self.dateLastActive = dateLastActive
    self.recipients = recipients
  }
}

@available(iOS 27.0, macOS 27.0, *)
@AppEntity(schema: .messages.message)
public struct InlineSiriMessageEntity: IndexedEntity {
  // Apple's mutation schemas require a resolvable/index-capable message type. Conformance
  // does not index anything: we donate no history and resolve explicit read results by ID.
  public static let defaultQuery = InlineSiriMessageQuery()
  public var id: String
  public var messageType: InlineSiriMessageType
  public var author: InlineSiriPersonEntity
  public var isRead: Bool
  public var attributes: Set<InlineSiriMessageAttribute>
  public var conversation: InlineSiriConversationEntity
  public var date: Date
  public var subject: AttributedString?
  public var body: AttributedString?
  public var attachments: [IntentFile]
  public var audioMessage: IntentFile?
  public var customAttachments: [InlineSiriCustomAttachment]
  public var locations: [PlaceDescriptor]
  public var links: [LinkPresentation.LinkMetadata]
  public var messageEffect: InlineSiriMessageEffect?
  public var reaction: InlineSiriMessageReaction?
  public var referencedMessage: InlineSiriMessageEntity?
  public var notificationIdentifier: String?
  public var displayRepresentation: DisplayRepresentation {
    // A locked phone gets no text.
    let text = body.map { String($0.characters) } ?? ""
    return .init(title: "\(text.isEmpty ? author.inlineDisplayName : text)", subtitle: "\(conversation.displayName)")
  }

  package init(
    id: InlineIntentMessageID,
    author: InlineSiriPersonEntity,
    isRead: Bool,
    conversation: InlineSiriConversationEntity,
    date: Date,
    text: String,
    notificationIdentifier: String?
  ) {
    self.id = id.rawValue
    messageType = .unspecified
    self.author = author
    self.isRead = isRead
    attributes = []
    self.conversation = conversation
    self.date = date
    body = AttributedString(text)
    attachments = []
    customAttachments = []
    locations = []
    links = []
    self.notificationIdentifier = notificationIdentifier
  }
}

@available(iOS 27.0, macOS 27.0, *)
extension InlineSiriMessageEntity: Transferable {
  public static var transferRepresentation: some TransferRepresentation {
    DataRepresentation(exportedContentType: .plainText) { entity in
      let text = entity.body.map { String($0.characters) } ?? ""
      return Data(text.utf8)
    }
  }
}

@available(iOS 27.0, macOS 27.0, *)
@AppEntity(schema: .messages.customAttachment)
public struct InlineSiriCustomAttachment {
  public static let defaultQuery = Query()
  public var id: String
  public var sourceName: AttributedString?
  public var description: AttributedString?
  public var displayRepresentation: DisplayRepresentation { .init(title: "Attachment") }
  public struct Query: EntityQuery {
    public static var allowedExecutionTargets: IntentExecutionTargets { .main }
    public init() {}
    public func entities(for identifiers: [String]) async throws -> [InlineSiriCustomAttachment] { [] }
  }
}

@available(iOS 27.0, macOS 27.0, *)
@AppEnum(schema: .messages.conversationAttribute)
public enum InlineSiriConversationAttribute: String {
  case favorited
  public static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [.favorited: "Favorited"]
}
@available(iOS 27.0, macOS 27.0, *)
@AppEnum(schema: .messages.messageType)
public enum InlineSiriMessageType: String {
  case unspecified
  public static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [.unspecified: "Message"]
}
@available(iOS 27.0, macOS 27.0, *)
@AppEnum(schema: .messages.messageAttribute)
public enum InlineSiriMessageAttribute: String {
  case favorited
  public static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [.favorited: "Favorited"]
}
@available(iOS 27.0, macOS 27.0, *)
@AppEnum(schema: .messages.messageEffect)
public enum InlineSiriMessageEffect: String {
  case love
  public static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [.love: "Love"]
}
@available(iOS 27.0, macOS 27.0, *)
@AppEnum(schema: .messages.customReaction)
public enum InlineSiriCustomReaction: String {
  case sticker
  public static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [.sticker: "Sticker"]
}
@available(iOS 27.0, macOS 27.0, *)
@UnionValue
public enum InlineSiriMessageReaction: Sendable { case customReaction(InlineSiriCustomReaction) }
#endif
