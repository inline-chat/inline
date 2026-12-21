import Foundation

enum SettingsCategory: String, CaseIterable, Identifiable {
  case account
  case billing
  case activeSessions
  case audioAndVideo
  case bots
  case connectors
  case dataStorage
  case general
  case hotkeys
#if SPARKLE
  case updates
#endif
  case appearance
  case notifications
  case privacy
  case experimental
  case debug

  var id: String { rawValue }

  /// Sidebar groups, in order. Search uses the same categories so hidden pages never match.
  /// Debug only shows with Developer Mode on.
  static func sidebarGroups(isLoggedIn: Bool, developerMode: Bool, showsBilling: Bool) -> [[SettingsCategory]] {
    var updates: [SettingsCategory] = []
#if SPARKLE
    updates.append(.updates)
#endif
    let groups: [[SettingsCategory]] = [
      isLoggedIn ? [.account] + (showsBilling ? [.billing] : []) : [],
      [.general, .appearance, .notifications, .audioAndVideo],
      isLoggedIn ? [.privacy, .dataStorage, .activeSessions] : [.dataStorage],
      isLoggedIn ? [.connectors, .bots, .hotkeys] : [.hotkeys],
      updates + [.experimental] + (developerMode ? [.debug] : []),
    ]
    return groups.filter { !$0.isEmpty }
  }

  static func available(isLoggedIn: Bool, developerMode: Bool, showsBilling: Bool) -> [SettingsCategory] {
    sidebarGroups(isLoggedIn: isLoggedIn, developerMode: developerMode, showsBilling: showsBilling).flatMap(\.self)
  }

  var title: String {
    switch self {
    case .general:
      return String(localized: "General")
    case .audioAndVideo:
      return String(localized: "Audio and Video")
    case .dataStorage:
      return String(localized: "Data & Storage")
    case .connectors:
      return String(localized: "Connectors")
    case .hotkeys:
      return String(localized: "Hotkeys")
    case .appearance:
      return String(localized: "Appearance")
    case .account:
      return String(localized: "Account")
    case .billing:
      return String(localized: "Plan")
    case .activeSessions:
      return String(localized: "Active Sessions")
    case .bots:
      return String(localized: "Bots")
#if SPARKLE
    case .updates:
      return String(localized: "Updates")
#endif
    case .notifications:
      return String(localized: "Notifications")
    case .privacy:
      return String(localized: "Privacy")
    case .experimental:
      return String(localized: "Experimental")
    case .debug:
      return String(localized: "Debug")
    }
  }

  /// Image asset shown in the sidebar and search results.
  var iconImageName: String {
    switch self {
    case .general:
      return "SettingsIconGeneral"
    case .audioAndVideo:
      return "SettingsIconAudioAndVideo"
    case .dataStorage:
      return "SettingsIconDataStorage"
    case .connectors:
      return "SettingsIconConnectors"
    case .hotkeys:
      return "SettingsIconHotkeys"
    case .appearance:
      return "SettingsIconAppearance"
    case .account:
      return "SettingsIconAccount"
    case .billing:
      return "SettingsIconBilling"
    case .activeSessions:
      return "SettingsIconActiveSessions"
    case .bots:
      return "SettingsIconBots"
#if SPARKLE
    case .updates:
      return "SettingsIconUpdates"
#endif
    case .notifications:
      return "SettingsIconNotifications"
    case .privacy:
      return "SettingsIconPrivacy"
    case .experimental:
      return "SettingsIconExperimental"
    case .debug:
      return "SettingsIconDebug"
    }
  }
}
