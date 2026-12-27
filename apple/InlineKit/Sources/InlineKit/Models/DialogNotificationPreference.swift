import InlineProtocol

public extension Dialog {
  var notificationSelection: DialogNotificationSettingSelection {
    guard let notificationSettings else {
      return .global
    }

    switch notificationSettings.mode {
      case .all:
        return .all
      case .mentions:
        return .mentions
      case .none:
        return .none
      case .unspecified, .UNRECOGNIZED:
        return .global
    }
  }
}

public extension DialogNotificationSettingSelection {
  func resolveEffectiveMode(globalMode: NotificationMode) -> NotificationMode {
    switch self {
      case .global:
        return NotificationSettingsCompat.mode(from: globalMode, disableDmNotifications: globalMode == .onlyMentions)
      case .all:
        return .all
      case .mentions:
        return .mentions
      case .none:
        return .none
    }
  }

  /// Whether any message in a DM counts as one to you. The global "Any message to you" says so.
  /// "Mentions" chosen for one DM means what its menu says: mentions and replies.
  var dmMessagesCountAsMentions: Bool {
    self != .mentions
  }

  var title: String {
    switch self {
      case .global:
        String(localized: "Default")
      case .all:
        String(localized: "All")
      case .mentions:
        String(localized: "Mentions")
      case .none:
        String(localized: "None")
    }
  }

  var iconName: String {
    switch self {
      case .global:
        "bell"
      case .all:
        "bell.fill"
      case .mentions:
        "at"
      case .none:
        "bell.slash"
    }
  }

  var menuDescription: String {
    switch self {
      case .global:
        String(localized: "Use the parent chat’s notification settings, or your global settings for a top-level chat.")
      case .all:
        String(localized: "Notify for every message in this chat.")
      case .mentions:
        String(localized: "Notify when you are mentioned or replied to.")
      case .none:
        String(localized: "Mute notifications for this chat.")
    }
  }
}
