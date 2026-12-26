extension WhatsNewAnnouncement {
  /// Shown once after updating to a build that carries it. Set to nil for releases
  /// that don't need one, and give each new announcement a new id.
  public static let current: WhatsNewAnnouncement? = WhatsNewAnnouncement(
    id: "2026-12-25-highlights",
    items: [
      WhatsNewItem(
        systemImage: "list.bullet.rectangle",
        title: String(localized: "A New Message List"),
        detail: String(localized: "Chats scroll more smoothly and open faster, and agent replies grow line by line."),
        platforms: .macOS
      ),
      WhatsNewItem(
        systemImage: "checkmark.circle",
        title: String(localized: "Acks on Each Message"),
        detail: String(localized: "Every message has its own Ack now, and you can take yours back.")
      ),
      WhatsNewItem(
        systemImage: "bell.badge",
        title: String(localized: "Reply From a Notification"),
        detail: String(localized: "Type your answer or press a bot's button right in the notification."),
        platforms: .macOS
      ),
      WhatsNewItem(
        systemImage: "face.smiling",
        title: String(localized: "A New Message Menu"),
        detail: String(localized: "Right-click a message for quick reactions above the menu."),
        platforms: .macOS
      ),
      WhatsNewItem(
        systemImage: "magnifyingglass",
        title: String(localized: "Search and Select Messages"),
        detail: String(localized: "Search inside a chat from Chat Info, and select several messages to copy, forward or delete them together."),
        platforms: .iOS
      ),
      WhatsNewItem(
        systemImage: "square.and.arrow.up",
        title: String(localized: "A Better Share Sheet"),
        detail: String(localized: "Share up to 30 photos, videos and files at once, with a preview before you send."),
        platforms: .iOS
      ),
      WhatsNewItem(
        systemImage: "square.grid.2x2",
        title: String(localized: "Widgets"),
        detail: String(localized: "Add Inbox, New Thread or Chat to your Home Screen."),
        platforms: .iOS
      ),
      WhatsNewItem(
        systemImage: "terminal",
        title: String(localized: "Open Your Claude and Codex Sessions"),
        detail: String(localized: "Send /sessions in your chat with Claude or Codex to continue a session from your computer in its own thread.")
      ),
      WhatsNewItem(
        systemImage: "globe",
        title: String(localized: "Inline in Your Language"),
        detail: String(localized: "Now in Chinese, Japanese, Korean, Spanish, French, German, Portuguese, Arabic and Persian.")
      ),
      WhatsNewItem(
        systemImage: "translate",
        title: String(localized: "Translation That Knows What You Read"),
        detail: String(localized: "Choose the languages you read, and the translate button appears in chats that are mostly in another one.")
      ),
      WhatsNewItem(
        systemImage: "play.rectangle",
        title: String(localized: "Videos and Audio Play in the Chat"),
        detail: String(localized: "Videos play silently in the message list, and long ones remember where you left off.")
      ),
    ]
  )
}
