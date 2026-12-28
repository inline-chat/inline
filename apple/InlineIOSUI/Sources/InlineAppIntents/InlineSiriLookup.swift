#if compiler(>=6.4)
import AppIntents
import Auth
import Foundation
import InlineKit
import InlineProtocol
import InlineSiriEntities
import RealtimeV2

/// Works on a locked phone too, so Siri can find whom to send to. It gets no message text then, and no
/// list of chats and people nobody asked for by name.
@available(iOS 27.0, macOS 27.0, *)
struct InlineSiriLookup: InlineSiriEntityLookup {
  package func people(identifiers: [String]) async throws -> [InlineSiriPersonEntity] {
    guard identifiers.count <= 50 else { throw InlineIntentError.tooManyMessages }
    let account = try await InlineIntentService.account(allowsLocked: true)
    return try await InlineIntentMessaging.connected(account: account) { realtime in
      let inbox = try await InlineIntentMessaging.inbox(on: realtime, account: account)
      let missing = Array(Set(identifiers.compactMap {
        InlineSiriPersonQuery.currentUserID(fromEntityIdentifier: $0, accountID: account.userID)
      }.filter { InlineSiriPersonQuery.person(for: $0, in: inbox) == nil }))
      let users = try await InlineIntentMessaging.users(ids: missing, on: realtime, account: account)
      return InlineSiriPersonQuery.rehydratedPeople(identifiers, in: inbox, fetchedUsers: users)
    }
  }

  package func people(matching string: String) async throws -> [InlineSiriPersonEntity] {
    if string.isEmpty, await InlineIntentService.isLocked { return [] }
    let account = try await InlineIntentService.account(allowsLocked: true)
    return try await InlineIntentMessaging.connected(account: account) { realtime in
      let inbox = try await InlineIntentMessaging.inbox(on: realtime, account: account)
      var values = InlineSiriPersonQuery.people(in: inbox, matching: string)
      let remoteUsers = try await InlineIntentMessaging.searchUsers(
        matching: string,
        on: realtime,
        account: account
      )
      values += remoteUsers.map {
        InlineSiriPersonEntity(
          userID: $0.id,
          accountID: account.userID,
          name: InlineIntentInbox.name($0),
          username: $0.username
        )
      }
      var seen = Set<String>()
      return Array(values.filter { seen.insert($0.id).inserted }.prefix(InlineIntentMessaging.batchLimit))
    }
  }

  package func people(for input: [IntentPerson]) async throws -> [InlineSiriPersonEntity] {
    guard input.count <= 20 else { throw InlineIntentError.tooManyMessages }
    let identifiers = input.map(InlineSiriPersonQuery.applicationIdentifiers)
    guard identifiers.reduce(0, { $0 + $1.count }) <= 50 else { throw InlineIntentError.tooManyMessages }
    let account = try await InlineIntentService.account(allowsLocked: true)
    // Share one catalog snapshot across the batch and cache repeated name searches.
    return try await InlineIntentMessaging.connected(account: account) { realtime in
      let inbox = try await InlineIntentMessaging.inbox(on: realtime, account: account)
      var values: [InlineSiriPersonEntity] = []
      let currentUser = input.contains(where: \.isMe)
        ? try await InlineIntentMessaging.currentUser(on: realtime, account: account) : nil
      var nameMatches: [String: [InlineSiriPersonEntity]] = [:]
      for (person, personIdentifiers) in zip(input, identifiers) {
        if person.isMe {
          if let currentUser {
            values.append(InlineSiriPersonEntity(userID: currentUser.id, accountID: account.userID,
                                                 name: InlineIntentInbox.name(currentUser), username: currentUser.username))
          }
          continue
        }
        for identifier in personIdentifiers {
          if let value = try await InlineSiriPersonQuery.resolveApplicationIdentifier(identifier, in: inbox, on: realtime, account: account) {
            values.append(value)
          }
        }
        // An explicit Inline identity must never fall back to a different account/name.
        guard personIdentifiers.isEmpty, let name = InlineSiriPersonQuery.name(of: person) else { continue }
        let key = name.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
        if let matches = nameMatches[key] {
          values += matches
          continue
        }
        var matches = InlineSiriPersonQuery.people(matchingPersonName: name, in: inbox)
        let remote = try await InlineIntentMessaging.searchUsers(matching: name, on: realtime, account: account)
        matches += remote.map {
          InlineSiriPersonEntity(userID: $0.id, accountID: account.userID,
                                name: InlineIntentInbox.name($0), username: $0.username)
        }
        nameMatches[key] = matches
        values += matches
      }
      var seen = Set<String>()
      let candidates = Array(values.filter { seen.insert($0.id).inserted }.prefix(50))
      let missing = candidates.compactMap { $0.userID(for: account.userID) }.filter {
        InlineSiriPersonQuery.person(for: $0, in: inbox) == nil
      }
      let users = try await InlineIntentMessaging.users(ids: missing, on: realtime, account: account)
      return InlineSiriPersonQuery.rehydratedPeople(candidates.map(\.id), in: inbox, fetchedUsers: users + [currentUser].compactMap { $0 })
    }
  }

  package func conversations(identifiers: [String]) async throws -> [InlineSiriConversationEntity] {
    try await InlineIntentMessaging.conversations(identifiers: identifiers, allowsLocked: true)
      .map(InlineSiriConversationEntity.init)
  }

  package func conversations(matching string: String) async throws -> [InlineSiriConversationEntity] {
    if string.isEmpty, await InlineIntentService.isLocked { return [] }
    let account = try await InlineIntentService.account(allowsLocked: true)
    let values = try await InlineIntentMessaging.connected(account: account) { realtime in
      let inbox = try await InlineIntentMessaging.inbox(on: realtime, account: account)
      return InlineIntentChatStore.fetch(in: inbox, search: string).compactMap { try? inbox.conversation($0.id.rawValue) }
    }
    return InlineIntentMessaging.visible(values, isLocked: await InlineIntentService.isLocked)
      .map(InlineSiriConversationEntity.init)
  }

  package func messages(identifiers: [String]) async throws -> [InlineSiriMessageEntity] {
    try await InlineIntentMessaging.resolve(identifiers, allowsLocked: true).map(InlineSiriMessageEntity.init)
  }
}

@available(iOS 27.0, macOS 27.0, *)
extension InlineSiriPersonQuery {
  static func rehydratedPeople(
    _ identifiers: [String], in inbox: InlineIntentInbox, fetchedUsers: [InlineProtocol.User]
  ) -> [InlineSiriPersonEntity] {
    let fetched = Dictionary(fetchedUsers.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    var seen = Set<Int64>()
    return identifiers.compactMap { identifier in
      guard let userID = currentUserID(fromEntityIdentifier: identifier, accountID: inbox.accountID),
            seen.insert(userID).inserted else { return nil }
      if let person = person(for: userID, in: inbox) { return person }
      guard let user = fetched[userID] else { return nil }
      return InlineSiriPersonEntity(userID: user.id, accountID: inbox.accountID,
                                   name: InlineIntentInbox.name(user), username: user.username)
    }
  }

  static func name(of person: IntentPerson) -> String? {
    let value: String
    switch person.name {
    case let .displayName(name): value = name
    case let .components(components): value = PersonNameComponentsFormatter.localizedString(from: components, style: .default)
    case .unknown: return nil
    @unknown default: return nil
    }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  static func people(matchingPersonName name: String, in inbox: InlineIntentInbox) -> [InlineSiriPersonEntity] {
    guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
    // Return every candidate; a name match is not sufficient authority to pick a recipient.
    return inbox.users.values.filter {
      InlineIntentInbox.name($0).localizedStandardContains(name) || $0.username.localizedStandardContains(name)
    }.sorted { $0.id < $1.id }.map {
      InlineSiriPersonEntity(userID: $0.id, accountID: inbox.accountID,
                            name: InlineIntentInbox.name($0), username: $0.username)
    }
  }

  fileprivate static func isInlineIdentifier(_ value: String) -> Bool {
    value.hasPrefix("p1:") || value.hasPrefix("inline:user:") || value.hasPrefix("inline:username:")
  }

  /// Stable identities outrank mutable usernames, including when system transfer puts the
  /// stable ID in an alias. A missing or wrong-account ID must never retarget a renamed handle.
  static func applicationIdentifiers(of person: IntentPerson) -> [String] {
    var identifiers: [String] = []
    if case let .applicationDefined(id) = person.identifier, isInlineIdentifier(id) {
      if id.hasPrefix("p1:") || id.hasPrefix("inline:user:") { return [id] }
      identifiers.append(id)
    }
    for handle in [person.handle].compactMap({ $0 }) + person.aliases {
      if case let .applicationDefined(id) = handle.value, isInlineIdentifier(id) { identifiers.append(id) }
    }
    var seen = Set<String>()
    identifiers = identifiers.filter { seen.insert($0).inserted }
    let scoped = identifiers.filter { $0.hasPrefix("p1:") }
    if !scoped.isEmpty { return scoped }
    let stable = identifiers.filter { $0.hasPrefix("inline:user:") }
    return stable.isEmpty ? identifiers : stable
  }

  fileprivate static func resolveApplicationIdentifier(
    _ identifier: String, in inbox: InlineIntentInbox, on realtime: RealtimeV2,
    account: AuthAccountMutationToken
  ) async throws -> InlineSiriPersonEntity? {
    if let local = person(forApplicationIdentifier: identifier, in: inbox) { return local }
    guard identifier.hasPrefix("inline:username:") else { return nil }
    let username = String(identifier.dropFirst("inline:username:".count))
    let matches = try await InlineIntentMessaging.searchUsers(matching: username, on: realtime, account: account)
      .filter { $0.username.caseInsensitiveCompare(username) == .orderedSame }
    guard matches.count == 1, let user = matches.first else { return nil }
    return InlineSiriPersonEntity(userID: user.id, accountID: account.userID,
                                 name: InlineIntentInbox.name(user), username: user.username)
  }
  fileprivate static func people(in inbox: InlineIntentInbox, matching search: String) -> [InlineSiriPersonEntity] {
    InlineIntentChatStore.fetch(in: inbox, search: search, directMessagesOnly: true).compactMap { chat in
      guard let id = chat.peer.asUserId() else { return nil }
      return InlineSiriPersonEntity(
        userID: id, accountID: chat.id.accountID, name: chat.title, username: chat.username
      )
    }
  }

  fileprivate static func person(for userID: Int64, in inbox: InlineIntentInbox) -> InlineSiriPersonEntity? {
    if let user = inbox.users[userID] {
      return InlineSiriPersonEntity(userID: user.id, accountID: inbox.accountID,
                                   name: InlineIntentInbox.name(user), username: user.username)
    }
    guard let chat = inbox.conversations.first(where: { $0.chat.peer == .user(id: userID) })?.chat else {
      return nil
    }
    return InlineSiriPersonEntity(
      userID: userID, accountID: inbox.accountID, name: chat.title, username: chat.username
    )
  }

  static func person(
    forApplicationIdentifier identifier: String,
    in inbox: InlineIntentInbox
  ) -> InlineSiriPersonEntity? {
    if identifier.hasPrefix("p1:"),
       let userID = currentUserID(fromEntityIdentifier: identifier, accountID: inbox.accountID) {
      return person(for: userID, in: inbox) ?? InlineSiriPersonEntity(
        userID: userID,
        accountID: inbox.accountID,
        name: String(localized: "Inline User")
      )
    }
    if identifier.hasPrefix("inline:user:"),
       let userID = Int64(identifier.dropFirst("inline:user:".count)), userID > 0 {
      return person(for: userID, in: inbox) ?? InlineSiriPersonEntity(
        userID: userID,
        accountID: inbox.accountID,
        name: String(localized: "Inline User")
      )
    }
    if identifier.hasPrefix("inline:username:") {
      let username = identifier.dropFirst("inline:username:".count)
      if !username.isEmpty,
         let user = inbox.users.values.first(where: { $0.username.caseInsensitiveCompare(String(username)) == .orderedSame }) {
        return InlineSiriPersonEntity(userID: user.id, accountID: inbox.accountID,
                                     name: InlineIntentInbox.name(user), username: user.username)
      }
      guard !username.isEmpty,
            let chat = inbox.conversations.first(where: {
              $0.chat.peer.asUserId() != nil && $0.chat.username?.caseInsensitiveCompare(String(username)) == .orderedSame
            })?.chat,
            let userID = chat.peer.asUserId()
      else { return nil }
      return InlineSiriPersonEntity(
        userID: userID, accountID: inbox.accountID, name: chat.title, username: chat.username
      )
    }
    return nil
  }

  fileprivate static func currentUserID(fromEntityIdentifier value: String, accountID: Int64) -> Int64? {
    let parts = value.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[0] == "p1", Int64(parts[1]) == accountID,
          let userID = Int64(parts[2]), userID > 0 else { return nil }
    return userID
  }
}

@available(iOS 27.0, macOS 27.0, *)
extension InlineSiriConversationEntity {
  init(_ value: InlineIntentConversation) {
    self.init(
      id: value.chat.id,
      recipients: value.chat.peer.asUserId().map {
        [InlineSiriPersonEntity(
          userID: $0,
          accountID: value.chat.id.accountID,
          name: value.chat.title,
          username: value.chat.username
        )]
      } ?? [],
      name: value.chat.title,
      context: value.chat.subtitle,
      previewText: value.previewText,
      unreadCount: Int(value.dialog.unreadCount),
      isRead: !value.isUnread,
      isPinned: value.dialog.pinned,
      dateLastActive: Date(timeIntervalSince1970: TimeInterval(value.lastActivityDate))
    )
  }
}

@available(iOS 27.0, macOS 27.0, *)
extension InlineSiriMessageEntity {
  init(_ message: InlineIntentMessage) {
    #if os(iOS)
    let notificationIdentifier = message.source.out ? nil : message.id.pushNotificationIdentifier
    #else
    let notificationIdentifier: String? = nil
    #endif
    self.init(
      id: message.id,
      author: InlineSiriPersonEntity(
        userID: message.source.fromID,
        accountID: message.id.chat.accountID,
        name: message.author,
        username: message.authorUsername
      ),
      isRead: message.isRead,
      conversation: InlineSiriConversationEntity(message.conversation),
      date: Date(timeIntervalSince1970: TimeInterval(message.source.date)),
      text: message.text,
      notificationIdentifier: notificationIdentifier
    )
  }
}
#endif
