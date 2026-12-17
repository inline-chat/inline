import Foundation

enum SidebarMode: String, CaseIterable, Identifiable {
  case inbox
  case allChats

  var id: String { rawValue }

  var title: String {
    switch self {
    case .allChats:
      String(localized: "All Chats")
    case .inbox:
      String(localized: "Open")
    }
  }

  var detail: String {
    switch self {
    case .allChats:
      String(localized: "Every chat, ordered by recent activity")
    case .inbox:
      String(localized: "Chats you keep open in the sidebar")
    }
  }
}
