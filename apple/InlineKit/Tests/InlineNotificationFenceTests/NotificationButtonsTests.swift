import Foundation
import InlineNotificationFence
import Testing
@preconcurrency import UserNotifications

@Suite("Notification buttons")
struct NotificationButtonsTests {
  private let allowDeny = [
    NotificationButton(id: "deny", title: "Deny", style: .destructive),
    NotificationButton(id: "allow", title: "Allow", style: .primary),
  ]

  @Test("reads the server's actions list, skipping bad entries and capping at three")
  func parsesPayload() {
    let buttons = NotificationButtons.buttons(jsonObject: [
      ["id": "deny", "title": "Deny", "style": "destructive"],
      ["id": "allow", "title": " Allow ", "style": "primary"],
      ["id": "", "title": "No id"],
      ["id": "allow", "title": "Duplicate"],
      ["title": "Missing id"],
      ["id": "later", "title": "Later", "style": "unknown"],
      ["id": "fourth", "title": "Fourth"],
    ])
    #expect(buttons == [
      NotificationButton(id: "deny", title: "Deny", style: .destructive),
      NotificationButton(id: "allow", title: "Allow", style: .primary),
      NotificationButton(id: "later", title: "Later", style: .standard),
    ])
    #expect(NotificationButtons.buttons(jsonObject: nil).isEmpty)
    #expect(NotificationButtons.buttons(jsonObject: "nope").isEmpty)
  }

  @Test("round-trips through userInfo for the tap handler")
  func roundTripsUserInfo() {
    let userInfo: [AnyHashable: Any] = [NotificationButtons.userInfoKey: NotificationButtons.userInfoValue(allowDeny)]
    #expect(NotificationButtons.buttons(userInfo: userInfo) == allowDeny)
  }

  @Test("names categories by their buttons, stably and distinctly")
  func categoryIdentifiers() {
    #expect(NotificationButtons.categoryIdentifier(for: []) == NotificationButtons.messageCategoryIdentifier)
    let id = NotificationButtons.categoryIdentifier(for: allowDeny)
    #expect(id.hasPrefix("inline.buttons."))
    // Fixed across processes: the extension registers it, the app answers it.
    #expect(id == NotificationButtons.categoryIdentifier(for: allowDeny))
    #expect(id != NotificationButtons.categoryIdentifier(for: allowDeny.reversed()))
    let renamed = [allowDeny[0], NotificationButton(id: "allow", title: "Approve", style: .primary)]
    #expect(id != NotificationButtons.categoryIdentifier(for: renamed))
  }

  @Test("bot buttons need an unlocked device, come before Reply, and map back to their IDs")
  func categoryActions() {
    let category = NotificationButtons.category(for: allowDeny)
    #expect(category.actions.map(\.identifier) == ["inline.button:deny", "inline.button:allow", "inline.reply"])
    #expect(category.actions.map(\.title) == ["Deny", "Allow", "Reply"])
    #expect(category.actions[0].options.contains(.destructive))
    #expect(category.actions[0].options.contains(.authenticationRequired))
    #expect(category.actions[1].options.contains(.authenticationRequired))
    #expect(NotificationButtons.buttonID(fromActionIdentifier: "inline.button:allow") == "allow")
    #expect(NotificationButtons.buttonID(fromActionIdentifier: "inline.button:") == nil)
    #expect(NotificationButtons.buttonID(fromActionIdentifier: NotificationButtons.replyActionIdentifier) == nil)
    #expect(NotificationButtons.buttonID(fromActionIdentifier: UNNotificationDefaultActionIdentifier) == nil)
  }

  @Test("plain messages get Reply only")
  func replyOnly() {
    let category = NotificationButtons.category(for: [])
    #expect(category.identifier == NotificationButtons.messageCategoryIdentifier)
    #expect(category.actions.map(\.identifier) == [NotificationButtons.replyActionIdentifier])
  }

  @Test("Reply is a text field on macOS and opens the chat on iOS")
  func replyAction() throws {
    let reply = try #require(NotificationButtons.category(for: []).actions.first)
    #if os(macOS)
    let field = try #require(reply as? UNTextInputNotificationAction)
    #expect(field.textInputButtonTitle == "Send")
    #expect(field.textInputPlaceholder == "Message")
    #expect(!field.options.contains(.foreground), "sending must not bring the app forward")
    #expect(field.options.contains(.authenticationRequired), "not from the lock screen")
    #else
    #expect(!(reply is UNTextInputNotificationAction))
    #expect(reply.options.contains(.foreground))
    #endif
  }

  @Test("a category an earlier version registered under the same name counts as different")
  func staleCategoryIsReplaced() {
    let stale = UNNotificationCategory(
      identifier: NotificationButtons.messageCategoryIdentifier,
      actions: [UNNotificationAction(identifier: NotificationButtons.replyActionIdentifier, title: "Old", options: [])],
      intentIdentifiers: [],
      options: []
    )
    #expect(!Set([stale]).contains(NotificationButtons.category(for: [])))
    #expect(Set([NotificationButtons.category(for: allowDeny)]).contains(NotificationButtons.category(for: allowDeny)))
  }
}
