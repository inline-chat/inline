@testable import InlineIOS
@testable import InlineKit
import Auth
import InlineIOSUI
import InlineProtocol
import InlineTheme
import Testing
import UIKit

@Suite("Custom Hold message actions", .serialized)
@MainActor
struct MessageHoldActionsTests {
  @Test("Custom Hold keeps a separate full menu without invoking a quick action")
  func fullMenu() async throws {
    // Preview contexts draw the same rows but must keep their normal appearance.
    let preview = try await Fixture(holdAction: .reply, isPreview: true)
    let previewRow = try preview.cell()
    #expect(!previewRow.subviews.contains { $0.accessibilityIdentifier == "messageActions" && !$0.isHidden })
    preview.close()

    let fixture = try await Fixture(holdAction: .reply)
    defer { fixture.close() }
    let row = try fixture.cell()
    let beforeReply = ChatState.shared.getState(peer: fixture.peer).replyingMessageId
    row.layoutIfNeeded()
    let button = try #require(row.subviews.first { $0.accessibilityIdentifier == "messageActions" } as? UIButton)
    #expect(!button.isHidden)
    #expect(button.showsMenuAsPrimaryAction)
    #expect(button.menu != nil)
    #expect(button.accessibilityLabel == "Message actions")
    guard case let .menu(menu)? = row.messageActions else {
      Issue.record("the row's actions button does not open UIKit's menu")
      return
    }
    let titles = actionTitles(menu())
    for title in ["Copy", "Reply", "Edit", "Forward", "Delete", "Reactions"] {
      #expect(titles.contains(title))
    }
    #expect(ChatState.shared.getState(peer: fixture.peer).replyingMessageId == beforeReply)
    #expect(row.message?.reactions == fixture.message.reactions)

    let center = button.convert(CGPoint(x: button.bounds.midX, y: button.bounds.midY), to: fixture.list.list)
    // A long press on the explicit menu control must not also execute custom Hold.
    #expect(fixture.list.menuConfiguration(row, at: center) == nil)
    #expect(ChatState.shared.getState(peer: fixture.peer).replyingMessageId == beforeReply)

    // The hold action changing back to the menu takes the button away from the rows on screen.
    TimelineMessageMenu.debugHoldAction = .reactionsMenu
    NotificationCenter.default.post(name: UIAccessibility.voiceOverStatusDidChangeNotification, object: nil)
    row.layoutIfNeeded()
    #expect(button.isHidden)
    row.prepareForReuse()
    #expect(row.messageActions == nil)
  }

  @Test("Failed, sending and service messages keep their native hold menu",
        arguments: ["failed", "sending", "service"])
  func recoveryMenu(kind: String) async throws {
    let fixture = try await Fixture(kind: kind, holdAction: .reply)
    defer { fixture.close() }
    let row = try fixture.cell()
    let message = try #require(row.message)
    #expect(TimelineMessageMenu.customHoldAction(for: message) == nil)
    // No actions button: the hold itself opens the menu.
    #expect(row.messageActions == nil)
    let point = row.convert(CGPoint(x: row.bounds.midX, y: row.bounds.midY), to: fixture.list.list)
    let configuration = fixture.list.menuConfiguration(row, at: point)
    #expect(configuration != nil)
    if let configuration { fixture.list.endMenu(configuration, animator: nil) }
    if kind != "service" {
      let id = try #require(fixture.list.id(of: row))
      let titles = actionTitles(try #require(fixture.list.menu).pullDownMenu(id))
      #expect(titles.contains(kind == "failed" ? "Resend" : "Cancel"))
      if kind == "failed" { #expect(titles.contains("Delete")) }
    }
  }

  @Test("Actions target stays inside the free gutter", arguments: [false, true])
  func gutter(outgoing: Bool) async throws {
    let fixture = try await Fixture(outgoing: outgoing, width: 320, holdAction: .toggleHeart)
    defer { fixture.close() }
    let row = try fixture.cell()
    row.layoutIfNeeded()
    let button = try #require(row.subviews.first { $0.accessibilityIdentifier == "messageActions" } as? UIButton)
    let view = try #require(row.shownMessageView)
    let bubble = view.bubbleContentView.convert(view.bubbleContentView.bounds, to: row)
    #expect(button.bounds.width >= 32)
    #expect(button.bounds.height >= 32)
    #expect(row.bounds.contains(button.frame))
    #expect(outgoing ? button.frame.maxX <= bubble.minX : button.frame.minX >= bubble.maxX)
    let center = button.convert(CGPoint(x: button.bounds.midX, y: button.bounds.midY), to: row)
    let hit = try #require(row.hitTest(center, with: nil))
    #expect(hit === button || hit.isDescendant(of: button))
  }

  private func actionTitles(_ menu: UIMenu) -> [String] {
    menu.children.flatMap { child -> [String] in
      if let menu = child as? UIMenu { return actionTitles(menu) }
      return [child.title]
    }
  }

  /// One message in the production timeline list. A real chat (not the chat list's preview) shows the rows'
  /// actions button when the hold action is something other than the menu.
  @MainActor private final class Fixture {
    let list: TimelineTestList
    let message: FullMessage
    let peer = Peer.user(id: 9_190_917)

    init(
      outgoing: Bool = true,
      width: CGFloat = 390,
      kind: String = "sent",
      holdAction: MessageGestureAction,
      isPreview: Bool = false
    ) async throws {
      var row = MessageTestFixtures.compactText()
      row.message.globalId = 9_190_917
      row.message.messageId = 10
      row.message.chatId = 9_190_917
      row.message.peerThreadId = nil
      row.message.peerUserId = 9_190_917
      row.message.fromId = Auth.shared.getCurrentUserId() ?? 0
      row.message.out = outgoing
      row.message.text = String(repeating: "Message actions remain available. ", count: 3)
      row.message.status = kind == "failed" ? .failed : kind == "sending" ? .sending : .sent
      if kind == "service" {
        row.message.contentPayload = .with {
          $0.serviceMessage = .with { $0.pinnedMessage = .with { $0.messageID = 1 } }
        }
      }
      message = row
      list = try await TimelineTestList(
        peer: peer, chatId: row.message.chatId, rows: [row], width: width, isPreview: isPreview,
        holdAction: holdAction
      )
    }

    func cell() throws -> TimelineRowView {
      try #require(list.visibleCells.first)
    }

    func close() {
      list.close()
    }
  }
}
