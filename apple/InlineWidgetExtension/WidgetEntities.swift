import AppIntents
import InlineSharedSnapshot
import InlineWidgetUI

/// Widget configuration reads the same snapshot the widgets draw, never the app's database.
enum WidgetSnapshotSource {
  static func read() -> WidgetContent {
    guard let store = SharedSnapshotStore.appGroup() else { return .openApp }
    return switch store.read(WidgetChatsSnapshot.self) {
    case let .current(snapshot), let .unverified(snapshot):
      .snapshot(snapshot.payload)
    case .signedOut:
      .signedOut
    case .missing, .otherOwner, .incompatible:
      .openApp
    }
  }

  static var snapshot: WidgetChatsSnapshot? {
    if case let .snapshot(snapshot) = read() { snapshot } else { nil }
  }

  /// Tells the app which chats and people placed widgets show, so its next snapshot keeps them
  /// even after they fall out of the recent ones.
  static func recordPicks(chatKeys: [String] = [], userIDs: [Int64] = []) {
    guard !chatKeys.isEmpty || !userIDs.isEmpty else { return }
    _ = try? SharedSnapshotStore.appGroup()?.recordWidgetPicks(chatKeys: chatKeys, userIDs: userIDs)
  }
}

// MARK: - Inbox filter

enum InboxFilterOption: String, AppEnum {
  case recent
  case unread
  case pinned
  case directMessages
  case space

  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Show"
  static let caseDisplayRepresentations: [InboxFilterOption: DisplayRepresentation] = [
    .recent: DisplayRepresentation(title: "Recent", image: .init(systemName: "clock")),
    .unread: DisplayRepresentation(title: "Unread", image: .init(systemName: "circle.inset.filled")),
    .pinned: DisplayRepresentation(title: "Pinned", image: .init(systemName: "pin")),
    .directMessages: DisplayRepresentation(title: "Direct Messages", image: .init(systemName: "person.2")),
    .space: DisplayRepresentation(title: "One Space", image: .init(systemName: "square.stack.3d.up")),
  ]
}

struct WidgetSpaceEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Space"
  static let defaultQuery = WidgetSpaceQuery()

  let id: Int
  let name: String

  init(_ space: WidgetSpace) {
    id = Int(space.id)
    name = space.name
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(name)")
  }
}

struct WidgetSpaceQuery: EntityQuery {
  func entities(for identifiers: [Int]) async throws -> [WidgetSpaceEntity] {
    let spaces = WidgetSnapshotSource.snapshot?.spaces ?? []
    return identifiers.compactMap { id in spaces.first { Int($0.id) == id }.map(WidgetSpaceEntity.init) }
  }

  func suggestedEntities() async throws -> [WidgetSpaceEntity] {
    (WidgetSnapshotSource.snapshot?.spaces ?? []).map(WidgetSpaceEntity.init)
  }
}

struct InboxWidgetIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Inbox"
  static let description = IntentDescription("Choose which chats the widget lists.")

  @Parameter(title: "Show", default: .recent)
  var filter: InboxFilterOption

  @Parameter(title: "Space")
  var space: WidgetSpaceEntity?

  static var parameterSummary: some ParameterSummary {
    When(\.$filter, .equalTo, .space) {
      Summary("Show \(\.$filter): \(\.$space)")
    } otherwise: {
      Summary("Show \(\.$filter)")
    }
  }

  init() {}

  init(filter: InboxFilterOption) {
    self.filter = filter
  }

  var resolvedFilter: WidgetInboxFilter {
    switch filter {
    case .recent: .recent
    case .unread: .unread
    case .pinned: .pinned
    case .directMessages: .directMessages
    case .space: space.map { .space(id: Int64($0.id), name: $0.name) } ?? .recent
    }
  }
}

// MARK: - One chat

struct WidgetChatEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Chat"
  static let defaultQuery = WidgetChatQuery()

  /// `WidgetChat.key`: the same for a chat whether the app or a notification wrote it.
  let id: String
  let title: String
  let subtitle: String?
  let isPerson: Bool

  init(_ chat: WidgetChat) {
    id = chat.key
    title = chat.title
    subtitle = chat.context
    isPerson = chat.kind == .user
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(
      title: "\(title)",
      subtitle: subtitle.map { "\($0)" },
      image: .init(systemName: isPerson ? "person.crop.circle" : "number")
    )
  }
}

struct WidgetChatQuery: EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [WidgetChatEntity] {
    guard let snapshot = WidgetSnapshotSource.snapshot else { return [] }
    return identifiers.compactMap { snapshot.chat(key: $0).map(WidgetChatEntity.init) }
  }

  func entities(matching string: String) async throws -> [WidgetChatEntity] {
    let query = string.trimmingCharacters(in: .whitespacesAndNewlines)
    let chats = WidgetSnapshotSource.snapshot?.chats ?? []
    guard !query.isEmpty else { return chats.map(WidgetChatEntity.init) }
    return chats
      .filter { $0.title.localizedCaseInsensitiveContains(query) || ($0.context?.localizedCaseInsensitiveContains(query) ?? false) }
      .map(WidgetChatEntity.init)
  }

  func suggestedEntities() async throws -> [WidgetChatEntity] {
    (WidgetSnapshotSource.snapshot?.chats ?? []).map(WidgetChatEntity.init)
  }
}

struct ChatWidgetIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Chat"
  static let description = IntentDescription("Choose a chat to keep on your Home Screen.")

  @Parameter(title: "Chat")
  var chat: WidgetChatEntity?

  init() {}
}

// MARK: - People

struct WidgetPersonEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Person or Agent"
  static let defaultQuery = WidgetPersonQuery()

  let id: Int
  let name: String
  let isBot: Bool
  let isOwnBot: Bool

  init(_ person: WidgetPerson) {
    id = Int(person.userID)
    name = person.name
    isBot = person.isBot
    isOwnBot = person.isOwnBot
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(
      title: "\(name)",
      subtitle: isOwnBot ? "Your agent" : isBot ? "Agent" : nil,
      image: .init(systemName: isBot ? "sparkle" : "person.crop.circle")
    )
  }
}

struct WidgetPersonQuery: EntityStringQuery {
  func entities(for identifiers: [Int]) async throws -> [WidgetPersonEntity] {
    let people = WidgetSnapshotSource.snapshot?.people ?? []
    return identifiers.compactMap { id in people.first { Int($0.userID) == id }.map(WidgetPersonEntity.init) }
  }

  func entities(matching string: String) async throws -> [WidgetPersonEntity] {
    let query = string.trimmingCharacters(in: .whitespacesAndNewlines)
    let people = WidgetSnapshotSource.snapshot?.people ?? []
    guard !query.isEmpty else { return people.map(WidgetPersonEntity.init) }
    return people.filter { $0.name.localizedCaseInsensitiveContains(query) }.map(WidgetPersonEntity.init)
  }

  func suggestedEntities() async throws -> [WidgetPersonEntity] {
    (WidgetSnapshotSource.snapshot?.people ?? []).map(WidgetPersonEntity.init)
  }
}

enum PersonActionOption: String, AppEnum {
  case newThread
  case directMessage

  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Tap to"
  static let caseDisplayRepresentations: [PersonActionOption: DisplayRepresentation] = [
    .newThread: DisplayRepresentation(title: "Start a New Thread", image: .init(systemName: "square.and.pencil")),
    .directMessage: DisplayRepresentation(title: "Open Direct Message", image: .init(systemName: "bubble.left")),
  ]

  var action: WidgetPersonAction {
    switch self {
    case .newThread: .newThread
    case .directMessage: .directMessage
    }
  }
}

struct PeopleWidgetIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "People"
  static let description = IntentDescription("Start threads with your agents and the people you work with.")

  @Parameter(title: "People and Agents", size: [
    .systemSmall: 1, .systemMedium: 4,
    .accessoryCircular: 1, .accessoryRectangular: 1, .accessoryInline: 1,
  ])
  var people: [WidgetPersonEntity]?

  @Parameter(title: "Tap to", default: .newThread)
  var action: PersonActionOption

  static var parameterSummary: some ParameterSummary {
    Summary("\(\.$action) with \(\.$people)")
  }

  init() {}
}
