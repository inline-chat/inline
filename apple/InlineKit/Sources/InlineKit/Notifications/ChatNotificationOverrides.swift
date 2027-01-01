import Combine
import Foundation
import GRDB
import Logger

/// A chat whose notification setting was chosen for it instead of following the default.
public struct ChatNotificationOverride: Identifiable, Equatable, Sendable {
  public let peer: Peer
  public let title: String
  public let selection: DialogNotificationSettingSelection
  /// For the picture: the person of a direct chat, or the thread.
  public let user: UserInfo?
  public let chat: Chat?

  public var id: Peer { peer }
}

public extension DialogNotificationSettingSelection {
  /// How a chat's own setting is named in a list of them. "Every message" and not "Always": Zen and quiet
  /// hours silence these chats too.
  var overrideTitle: String {
    switch self {
    case .global: String(localized: "Default")
    case .all: String(localized: "Every message")
    case .mentions: String(localized: "Mentions")
    case .none: String(localized: "Muted", comment: "A chat that never notifies")
    }
  }

  var overrideSystemImage: String {
    switch self {
    case .global: "bell"
    case .all: "bell.fill"
    case .mentions: "at"
    case .none: "bell.slash.fill"
    }
  }
}

/// Chats with the same own setting, in the order the menus show them.
public struct ChatNotificationOverrideGroup: Identifiable, Equatable, Sendable {
  public let selection: DialogNotificationSettingSelection
  public let chats: [ChatNotificationOverride]

  public var id: DialogNotificationSettingSelection { selection }

  /// Groups what really differs: a chat set to the same thing as the default is no exception.
  public static func groups(
    _ chats: [ChatNotificationOverride],
    defaultMode: NotificationMode
  ) -> [Self] {
    [DialogNotificationSettingSelection.all, .mentions, .none].compactMap { selection in
      guard selection.resolveEffectiveMode(globalMode: defaultMode)
        != DialogNotificationSettingSelection.global.resolveEffectiveMode(globalMode: defaultMode)
      else { return nil }
      let chats = chats.filter { $0.selection == selection }
      return chats.isEmpty ? nil : Self(selection: selection, chats: chats)
    }
  }
}

/// The chats with their own notification setting, by name. Create it with the menu that shows them: it follows changes while it lives.
@MainActor
public final class ChatNotificationOverridesModel: ObservableObject {
  @Published public private(set) var chats: [ChatNotificationOverride] = []

  private let log = Log.scoped("ChatNotificationOverrides")
  private var observation: AnyDatabaseCancellable?

  public init() {}

  public func start(database: AppDatabase = .shared) {
    guard observation == nil else { return }
    observation = ValueObservation
      .tracking(regions: Self.observedRegion) { db in try Self.fetch(db) }
      .removeDuplicates()
      .start(
        in: database.reader,
        scheduling: .immediate,
        onError: { [log] error in log.error("Could not follow chats with their own setting", error: error) },
        onChange: { [weak self] chats in
          MainActor.assumeIsolated { self?.chats = chats }
        }
      )
  }

  /// Saves a chat's own setting; `.global` puts it back to the default.
  public func set(_ selection: DialogNotificationSettingSelection, for peer: Peer) async throws {
    _ = try await Api.realtime.send(.updateDialogNotificationSettings(peerId: peer, selection: selection))
  }

  nonisolated static let observedRegion: [any DatabaseRegionConvertible] = [
    Dialog.select(Column("notificationSettings"), Column("chatId"), Column("peerUserId"), Column("peerThreadId")),
    Chat.select(Column("title"), Column("emoji")),
    User.select(Column("firstName"), Column("lastName"), Column("username")),
  ]

  nonisolated static func fetch(_ db: Database) throws -> [ChatNotificationOverride] {
    try Dialog
      .filter(Column("notificationSettings") != nil)
      .filter(sql: Dialog.catalogActiveSQL)
      .fetchAll(db)
      .compactMap { dialog in
        let selection = dialog.notificationSelection
        guard selection != .global else { return nil }
        let peer = dialog.peerId
        if let userID = dialog.peerUserId {
          guard let user = try User.userInfoQuery().filter(key: userID).fetchOne(db) else { return nil }
          return ChatNotificationOverride(
            peer: peer, title: user.user.displayName, selection: selection, user: user, chat: nil
          )
        }
        guard let chat = try Chat.getByPeerId(db: db, peerId: peer) else { return nil }
        return ChatNotificationOverride(
          peer: peer,
          title: chat.humanReadableTitle ?? String(localized: "Chat"),
          selection: selection,
          user: nil,
          chat: chat
        )
      }
      .sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
  }
}
