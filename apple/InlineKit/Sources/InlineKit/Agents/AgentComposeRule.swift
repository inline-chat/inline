import Foundation
import InlineProtocol

/// The names in a draft that say who it is for.
public struct AgentComposeNames: Equatable, Sendable {
  /// It starts with names, a person's, an agent's or a group's: the message is for them alone.
  public var startsWithNames = false
  /// The people and agents it starts with.
  public var leading: [Int64] = []
  /// Every one of them, the leading ones included.
  public var all: [Int64] = []

  public init(leading: [Int64] = [], all: [Int64] = [], startsWithNames: Bool? = nil) {
    self.leading = leading
    self.all = all
    self.startsWithNames = startsWithNames ?? !leading.isEmpty
  }

  /// Nil for a group.
  private typealias Mention = (userID: Int64?, range: NSRange)

  /// The names in a draft.
  public init(_ text: NSAttributedString, key: NSAttributedString.Key = .mentionUserId) {
    var mentions: [Mention] = []
    let whole = NSRange(location: 0, length: text.length)
    text.enumerateAttribute(key, in: whole) { value, range, _ in
      if let userID = Self.userID(from: value) { mentions.append((userID, range)) }
    }
    text.enumerateAttribute(.mentionGroupId, in: whole) { value, range, _ in
      if value != nil { mentions.append((nil, range)) }
    }
    self.init(text.string, mentions: mentions)
  }

  /// The names in a message.
  public init(text: String, entities: MessageEntities?) {
    let length = (text as NSString).length
    let mentions: [Mention] = (entities?.entities ?? []).compactMap { entity in
      guard entity.offset >= 0, entity.length > 0,
            entity.offset <= Int64(length), entity.length <= Int64(length) - entity.offset
      else { return nil }
      let range = NSRange(location: Int(entity.offset), length: Int(entity.length))
      switch entity.entity {
      case let .mention(mention)?: return (mention.userID, range)
      case .groupMention?: return (nil, range)
      default: return nil
      }
    }
    self.init(text, mentions: mentions)
  }

  /// Spaces and `, : ; &` may stand between the leading ones, as in the bridge.
  private init(_ text: String, mentions: [Mention]) {
    let string = text as NSString
    var isLeading = true
    var end = 0
    for (userID, range) in mentions.sorted(by: { $0.range.location < $1.range.location }) {
      if isLeading {
        let between = string.substring(with: NSRange(location: end, length: max(0, range.location - end)))
        isLeading = between.unicodeScalars.allSatisfy(Self.separators.contains)
        end = NSMaxRange(range)
      }
      if isLeading { startsWithNames = true }
      guard let userID else { continue }
      if isLeading, !leading.contains(userID) { leading.append(userID) }
      if !all.contains(userID) { all.append(userID) }
    }
  }

  private static let separators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ",:;&"))

  private static func userID(from value: Any?) -> Int64? {
    switch value {
    case let value as Int64: value
    case let value as Int: Int64(value)
    case let value as NSNumber: value.int64Value
    case let value as String: Int64(value)
    default: nil
    }
  }
}

/// Which agents answer a message, and what Compose's row shows for it. The same rule as the bridge's
/// (`cli/src/bridge/v2/intake.rs`), which has the last word.
public enum AgentComposeRule {
  /// The bots a message is for:
  /// 1. the ones it starts with, and nobody else;
  /// 2. else, when it replies to someone else, that one;
  /// 3. else the ones that take every message in this chat.
  /// A bot named later in the text gets it too, except under 1.
  public static func addressedBotUserIDs(
    names: AgentComposeNames,
    replyToUserID: Int64?,
    followingBotUserIDs: [Int64],
    isBot: (Int64) -> Bool
  ) -> [Int64] {
    guard !names.startsWithNames else { return names.leading.filter(isBot) }
    let first = replyToUserID.map { [$0].filter(isBot) } ?? followingBotUserIDs
    return first + names.all.filter { isBot($0) && !first.contains($0) }
  }

  /// The row under the message box.
  public enum Row: Equatable, Sendable {
    /// These answer, in this order.
    case answers([Int64])
    /// Agents follow this thread and none of them gets this message.
    case quiet([Int64])
    /// Agents follow this thread, and this person may not ask them.
    case noAccess([Int64])
  }

  /// Nil when the message and the chat have nothing to do with an agent that has a row.
  /// - Parameters:
  ///   - canAsk: false only when the server said this person may not.
  ///   - hasRow: whether the agent has settings to show in this chat.
  public static func row(
    addressed: [Int64],
    following: [Int64],
    canAsk: (Int64) -> Bool,
    hasRow: (Int64) -> Bool
  ) -> Row? {
    let answering = addressed.filter { canAsk($0) && hasRow($0) }
    guard answering.isEmpty else { return .answers(answering) }
    let quiet = following.filter { canAsk($0) && hasRow($0) && !addressed.contains($0) }
    guard quiet.isEmpty else { return .quiet(quiet) }
    let closed = following.filter { !canAsk($0) }
    // Someone they can ask follows too, and has no row: it may well answer.
    guard !closed.isEmpty, closed.count == following.count else { return nil }
    return .noAccess(closed)
  }
}
