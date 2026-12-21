import AppKit
import Auth
import InlineKit
import Translation

/// Semantic commands exposed by the macOS main menu and other app surfaces.
/// Keep these independent from `NSMenuItem` so App Intents can reuse them later.
enum ChatMenuCommand: Int {
  case showInfo
  case copyLink
  case openNewTab
  case openNewWindow
  case rename
  case toggleRead
  case toggleFollow
  case openInSidebar
  case togglePin
  case toggleArchive

  var identifier: NSUserInterfaceItemIdentifier {
    NSUserInterfaceItemIdentifier("chat.\(String(describing: self))")
  }
}

struct ChatMenuContext {
  let peer: Peer
  let isUnread: Bool
  let isFollowing: Bool
  let isOpenInSidebar: Bool
  let isPinned: Bool
  let canPin: Bool
  let isArchived: Bool
  let canRename: Bool
  let perform: @MainActor (ChatMenuCommand) -> Void

  static func placeholderTitle(for command: ChatMenuCommand) -> String {
    switch command {
    case .showInfo: String(localized: "Show Chat Info")
    case .copyLink: String(localized: "Copy Link")
    case .openNewTab: String(localized: "Open Chat in New Tab")
    case .openNewWindow: String(localized: "Open Chat in New Window")
    case .rename: String(localized: "Rename Thread…")
    case .toggleRead: String(localized: "Mark as Unread")
    case .toggleFollow: String(localized: "Follow")
    case .openInSidebar: String(localized: "Open in Sidebar")
    case .togglePin: String(localized: "Pin")
    case .toggleArchive: String(localized: "Archive")
    }
  }

  func title(for command: ChatMenuCommand) -> String {
    switch command {
    case .showInfo: String(localized: "Show Chat Info")
    case .copyLink: String(localized: "Copy Link")
    case .openNewTab: String(localized: "Open Chat in New Tab")
    case .openNewWindow: String(localized: "Open Chat in New Window")
    case .rename: String(localized: "Rename Thread…")
    case .toggleRead: isUnread ? String(localized: "Mark as Read") : String(localized: "Mark as Unread")
    case .toggleFollow: isFollowing ? String(localized: "Unfollow") : String(localized: "Follow")
    case .openInSidebar: String(localized: "Open in Sidebar")
    case .togglePin: isPinned ? String(localized: "Unpin") : String(localized: "Pin")
    case .toggleArchive: isArchived ? String(localized: "Unarchive") : String(localized: "Archive")
    }
  }

  func isEnabled(_ command: ChatMenuCommand) -> Bool {
    switch command {
    case .rename:
      canRename
    case .toggleFollow:
      peer.isThread
    case .openInSidebar:
      !isOpenInSidebar
    case .togglePin:
      canPin
    default:
      true
    }
  }
}

struct SpaceMenuContext {
  struct Item: Equatable {
    let id: Int64
    let name: String
  }

  let selectedSpaceID: Int64?
  let spaces: [Item]
  let selectHome: @MainActor () -> Void
  let selectSpace: @MainActor (Int64) -> Void
  let createSpace: @MainActor () -> Void
  let showSettings: @MainActor (Int64) -> Void
  let showMembers: @MainActor (Int64) -> Void
  let showIntegrations: @MainActor (Int64) -> Void
  let showGrid: @MainActor (Int64) -> Void
  let invitePeople: @MainActor (Int64?) -> Void
}

@MainActor
enum ChatMenuActions {
  static func copyLink(for peer: Peer) {
    let url: URL? = switch peer {
    case let .user(id): InlineDeepLink.user(id: id).url
    case let .thread(id): InlineDeepLink.chat(id: id).webURL
    }

    guard let url else {
      ToastCenter.shared.showError(String(localized: "Failed to copy link"))
      return
    }

    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    guard pasteboard.setString(url.absoluteString, forType: .string) else {
      ToastCenter.shared.showError(String(localized: "Failed to copy link"))
      return
    }
    ToastCenter.shared.showSuccess(String(localized: "Copied link"))
  }

  static func copyMessageLink(chatId: Int64, messageId: Int64) {
    guard let url = InlineDeepLink.message(chatId: chatId, messageId: messageId).url else {
      ToastCenter.shared.showError(String(localized: "Failed to copy message link"))
      return
    }

    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    guard pasteboard.setString(url.absoluteString, forType: .string) else {
      ToastCenter.shared.showError(String(localized: "Failed to copy message link"))
      return
    }
    ToastCenter.shared.showSuccess(String(localized: "Copied message link"))
  }

  static func openInSidebar(peer: Peer) {
    Task(priority: .userInitiated) {
      do {
        try await InboxMembershipService.shared.open(peer: peer)
        await MainActor.run { ToastCenter.shared.showSuccess(String(localized: "Kept in sidebar")) }
      } catch {
        await MainActor.run { ToastCenter.shared.showError(String(localized: "Failed to open chat in sidebar")) }
      }
    }
  }

  static func togglePin(peer: Peer, isPinned: Bool, spaceID: Int64?) {
    Task(priority: .userInitiated) {
      do {
        try await DataManager.shared.updateDialog(
          peerId: peer,
          pinned: !isPinned,
          spaceId: spaceID
        )
      } catch {
        await MainActor.run { ToastCenter.shared.showError(String(localized: "Failed to update pin")) }
      }
    }
  }

  static func toggleArchive(
    peer: Peer,
    isArchived: Bool,
    spaceID: Int64?,
    dependencies: AppDependencies
  ) {
    Task(priority: .userInitiated) {
      do {
        if isArchived {
          try await DataManager.shared.updateDialog(
            peerId: peer,
            archived: false,
            spaceId: spaceID
          )
        } else {
          try await dependencies.appUndo.archiveChat(peer: peer, spaceID: spaceID, using: dependencies)
        }
      } catch {
        await MainActor.run { ToastCenter.shared.showError(String(localized: "Failed to update archive")) }
      }
    }
  }
}

@MainActor
enum AppRecoveryActions {
  static func clearCache(confirming: Bool) {
    guard Auth.shared.getHasPendingAccountTransition() == false else {
      ToastCenter.shared.showError(String(localized: "Finish signing out before resetting local data"))
      return
    }
    if confirming {
      let alert = NSAlert()
      alert.messageText = String(localized: "Reset Local Data")
      alert.informativeText =
        "This is a last-resort recovery before reinstalling Inline. It clears this Mac’s database, sync state, pending actions, and downloads, then reloads your account from the server."
      alert.addButton(withTitle: String(localized: "Cancel"))
      alert.alertStyle = .warning
      let clearButton = alert.addButton(withTitle: String(localized: "Reset Local Data"))
      clearButton.hasDestructiveAction = true
      guard alert.runModal() == .alertSecondButtonReturn else { return }
    }

    Task { @MainActor in
      guard Auth.shared.getHasPendingAccountTransition() == false else {
        ToastCenter.shared.showError(String(localized: "Finish signing out before resetting local data"))
        return
      }
      guard let appDelegate = NSApp.delegate as? AppDelegate else {
        ToastCenter.shared.showError(String(localized: "Failed to reset local data"))
        return
      }
      do {
        try await appDelegate.resetLocalDataAndReload()
        ToastCenter.shared.showSuccess(String(localized: "Local data reset"))
      } catch {
        ToastCenter.shared.showError(String(localized: "Failed to reset local data"))
      }
    }
  }

  static func clearMediaCache() {
    Task {
      do {
        try await FileCache.shared.clearCache()
        await MainActor.run { ToastCenter.shared.showSuccess(String(localized: "Media cache cleared")) }
      } catch {
        await MainActor.run { ToastCenter.shared.showError(String(localized: "Failed to clear media cache")) }
      }
    }
  }

  static func resetDismissedPopovers() {
    TranslationAlertDismiss.shared.resetAllDismissStates()
    ToastCenter.shared.showSuccess(String(localized: "Dismissed popovers reset"))
  }
}
