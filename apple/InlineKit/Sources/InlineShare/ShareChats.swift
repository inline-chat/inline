import Foundation
import InlineSharedSnapshot

/// The chats a share can go to, in the order the picker shows them.
public struct ShareChats: Sendable {
  public let all: [SharedChat]
  private let users: [Int64: SharedUser]
  private let searchTexts: [Int64: String]
  private let firstNames: [Int64: String]
  private let locale: Locale

  public init(_ data: ShareExtensionData, suggestedConversation: String? = nil, locale: Locale = .current) {
    let users = Dictionary(data.users.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    self.users = users
    self.locale = locale
    let suggested = suggestedConversation.flatMap { identifier in data.chats.first { $0.isConversation(identifier) }?.id }
    all = data.chats
      .filter { $0.peerUserId != nil || $0.peerThreadId != nil }
      .sorted { Self.isBefore($0, $1, suggested: suggested) }
    searchTexts = Dictionary(data.chats.map { chat in
      (chat.id, Self.normalized(chat.searchText ?? Self.searchText(chat, user: chat.peerUserId.flatMap { users[$0] }), locale))
    }, uniquingKeysWith: { first, _ in first })
    firstNames = Self.firstNames(all, users: users, locale: locale)
  }

  public func user(of chat: SharedChat) -> SharedUser? { chat.peerUserId.flatMap { users[$0] } }

  public func title(of chat: SharedChat) -> String { chat.shareTitle(user: user(of: chat)) }

  /// What a chosen chat is called beside the message: a person's first name, or the whole title when
  /// someone else in the list has that first name too.
  public func shortTitle(of chat: SharedChat) -> String { firstNames[chat.id] ?? title(of: chat) }

  /// The chats with these ids, in that order.
  public func chats(_ ids: [Int64]) -> [SharedChat] { ids.compactMap { id in all.first { $0.id == id } } }

  /// The chat a share suggestion stands for.
  public func chat(forConversation identifier: String) -> SharedChat? { all.first { $0.isConversation(identifier) } }

  /// Archived chats stay out of the list until searched for; a chosen one stays visible. Chats
  /// `found` by searching come first, the latest on top, so what was just chosen is in view.
  public func matching(_ query: String, selected: Set<Int64>, found: [Int64] = []) -> [SharedChat] {
    let words = Self.normalized(query, locale).split(whereSeparator: \.isWhitespace)
    guard !words.isEmpty else {
      let listed = all.filter { $0.archived != true || selected.contains($0.id) }
      guard !found.isEmpty else { return listed }
      let first = found.reversed().compactMap { id in listed.first { $0.id == id } }
      return first + listed.filter { !found.contains($0.id) }
    }
    return all.filter { chat in
      guard let text = searchTexts[chat.id] else { return false }
      return words.allSatisfy { text.contains($0) }
    }
  }

  private static func isBefore(_ lhs: SharedChat, _ rhs: SharedChat, suggested: Int64?) -> Bool {
    if let suggested, lhs.id == suggested || rhs.id == suggested { return lhs.id == suggested && rhs.id != suggested }
    if (lhs.archived ?? false) != (rhs.archived ?? false) { return rhs.archived ?? false }
    if (lhs.pinned ?? false) != (rhs.pinned ?? false) { return lhs.pinned ?? false }
    if lhs.pinned == true { return lhs.id > rhs.id }
    let (left, right) = (lhs.lastMessageDate ?? .distantPast, rhs.lastMessageDate ?? .distantPast)
    return left == right ? lhs.id > rhs.id : left > right
  }

  /// By chat, the first names nobody else in the list has.
  private static func firstNames(_ chats: [SharedChat], users: [Int64: SharedUser], locale: Locale) -> [Int64: String] {
    let people = chats.compactMap { chat -> (chat: Int64, name: String)? in
      guard let user = chat.peerUserId.flatMap({ users[$0] }), let name = user.firstName.nonBlank,
            chat.shareTitle(user: user).hasPrefix(name)
      else { return nil }
      return (chat.id, name)
    }
    let alone = Dictionary(grouping: people) { normalized($0.name, locale) }.values.filter { $0.count == 1 }
    return Dictionary(alone.map { ($0[0].chat, $0[0].name) }, uniquingKeysWith: { first, _ in first })
  }

  private static func normalized(_ text: String, _ locale: Locale) -> String {
    text.trimmingCharacters(in: .whitespacesAndNewlines)
      .folding(options: [.caseInsensitive, .diacriticInsensitive], locale: locale)
      .lowercased()
  }

  private static func searchText(_ chat: SharedChat, user: SharedUser?) -> String {
    [chat.shareTitle(user: user), chat.parentTitle, chat.preview, chat.spaceName, user?.shareTitle]
      .compactMap(\.self)
      .joined(separator: " ")
  }
}

public extension SharedChat {
  /// Matches the conversation identifiers `InlineIntents` donates.
  func isConversation(_ identifier: String) -> Bool {
    if let peerUserId, identifier == "inline:user:\(peerUserId)" { return true }
    if let peerThreadId, identifier == "inline:thread:\(peerThreadId)" { return true }
    return identifier == "inline:chat:\(id)"
  }

  func shareTitle(user: SharedUser?) -> String {
    title.nonBlank ?? user?.shareTitle ?? String(localized: "Chat")
  }
}

public extension SharedUser {
  var shareTitle: String {
    displayName?.nonBlank
      ?? [firstName, lastName].compactMap(\.nonBlank).joined(separator: " ").nonBlank
      ?? username?.nonBlank
      ?? email?.nonBlank
      ?? String(localized: "User")
  }
}

private extension String {
  var nonBlank: String? {
    let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
}
