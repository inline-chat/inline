import Foundation
import GRDB
import InlineProtocol

public struct ApiReaction: Codable, Sendable {
  public var id: Int64
  public var messageId: Int64
  public var userId: Int64
  public var chatId: Int64
  public var emoji: String
  public var date: Int
}

public struct Reaction: FetchableRecord, Identifiable, Codable, Hashable, PersistableRecord,
  TableRecord,
  Sendable, Equatable
{
  public var id: Int64?
  public var messageId: Int64
  public var userId: Int64
  public var chatId: Int64
  public var emoji: String
  public var date: Date

  public enum Columns {
    static let id = Column(CodingKeys.id)
    static let messageId = Column(CodingKeys.messageId)
    static let userId = Column(CodingKeys.userId)
    static let chatId = Column(CodingKeys.chatId)
    static let emoji = Column(CodingKeys.emoji)
    static let date = Column(CodingKeys.date)
  }

  public static let message = belongsTo(
    Message.self,
    using: ForeignKey(["chatId", "messageId"], to: ["chatId", "messageId"])
  )

  public var message: QueryInterfaceRequest<Message> {
    request(for: Reaction.message)
  }

  public static let user = belongsTo(User.self, using: ForeignKey(["userId"], to: ["id"]))
  public var user: QueryInterfaceRequest<User> {
    request(for: Reaction.user)
  }

  enum CodingKeys: String, CodingKey {
    case id
    case messageId
    case userId
    case emoji
    case date
    case chatId
  }

  public init(
    id: Int64 = Int64.random(in: 1 ... 50_000),
    messageId: Int64,
    userId: Int64,
    emoji: String,
    date: Date,
    chatId: Int64
  ) {
    self.id = id
    self.messageId = messageId
    self.userId = userId
    self.emoji = emoji
    self.date = date
    self.chatId = chatId
  }
}

public extension Reaction {
  init(from: ApiReaction) {
    id = from.id
    messageId = from.messageId
    userId = from.userId
    chatId = from.chatId
    emoji = from.emoji
    date = Self.fromTimestamp(from: from.date)
  }
}

public extension Reaction {
  static func fromTimestamp(from: Int) -> Date {
    Date(timeIntervalSince1970: Double(from) / 1_000)
  }
}

public extension Reaction {
  init(from: InlineProtocol.Reaction) {
    messageId = from.messageID
    userId = from.userID
    chatId = from.chatID
    emoji = from.emoji
    // Handle both milliseconds (old format) and seconds (new format)
    // If the timestamp is large (> 10^12), it's likely in milliseconds
    date = from.date > 1_000_000_000_000
      ? Date(timeIntervalSince1970: TimeInterval(from.date) / 1_000)
      : Date(timeIntervalSince1970: TimeInterval(from.date))
  }

  @discardableResult
  static func save(
    _ db: Database,
    protocolMessage: InlineProtocol.Reaction
//    publishChanges: Bool = false,

  ) throws -> Bool {
    let reaction = Reaction(from: protocolMessage)
    return try save(db, reaction: reaction)
  }

  @discardableResult
  static func save(_ db: Database, reaction: Reaction) throws -> Bool {
    guard try canSave(db, reaction: reaction) else { return false }

    let existingReaction = try? Reaction
      .filter(Column("messageId") == reaction.messageId)
      .filter(Column("chatId") == reaction.chatId)
      .filter(Column("userId") == reaction.userId)
      .filter(Column("emoji") == reaction.emoji)
      .fetchOne(db)

    if existingReaction == nil {
      // The database gives the row its ID. One made up here could belong to a
      // reaction on another message, which this one would replace.
      var reaction = reaction
      reaction.id = nil
      try reaction.insert(db, onConflict: .replace)
      return true
    }

    return false
  }

  private static func canSave(_ db: Database, reaction: Reaction) throws -> Bool {
    let hasMessage = try Message
      .filter(Column("messageId") == reaction.messageId)
      .filter(Column("chatId") == reaction.chatId)
      .fetchCount(db) > 0

    guard hasMessage else { return false }

    return try User
      .filter(Column("id") == reaction.userId)
      .fetchCount(db) > 0
  }
}

public struct GroupedReaction: Hashable, Sendable, Identifiable, Codable, Equatable {
  public var id: String {
    emoji
  }

  public var emoji: String
  public var reactions: [FullReaction]
  public var maxDate: Date
  /// When the emoji was first used on the message: its chip's place among the others.
  public var firstDate: Date

  public init(emoji: String, reactions: [FullReaction]) {
    self.emoji = emoji
    self.reactions = reactions

    let dates = reactions.map(\.reaction.date)
    maxDate = dates.max() ?? Date()
    firstDate = dates.min() ?? Date()
  }
}
