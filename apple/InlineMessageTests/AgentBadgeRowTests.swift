@testable import InlineIOS
@testable import InlineKit
@testable import InlineUI
import Foundation
import InlineProtocol
import Testing
import UIKit

/// Messages an agent sent for someone, in the real message view.
@Suite("Agent badge rows", .serialized)
@MainActor
struct AgentBadgeRowTests {
  private static func message(_ id: Int64, _ text: String, via source: InlineProtocol.MessageVia.OneOf_Source?) -> FullMessage {
    var message = NextMessageViewDeviceTests.message(id, text, outgoing: false, reactions: 0)
    guard let source else { return message }
    var via = MessageVia()
    via.source = source
    var payload = Client_MessageContentPayload()
    payload.via = via
    message.message.contentPayload = payload
    return message
  }

  private static func hosted(in view: UIView) -> [String] {
    let name = String(describing: type(of: view))
    return (name.contains("Hosting") ? [name] : []) + view.subviews.flatMap { hosted(in: $0) }
  }

  private static func badge(in view: UIView) -> MessageViaBadgeView? {
    if let badge = view as? MessageViaBadgeView { return badge }
    return view.subviews.lazy.compactMap { badge(in: $0) }.first
  }

  @Test("An agent's message shows its badge in the avatar's corner, without SwiftUI", arguments: [
    UIUserInterfaceStyle.light, .dark,
  ])
  func badges(style: UIUserInterfaceStyle) async throws {
    let stage = try NextMessageViewDeviceTests.Stage(style: style)
    defer { stage.close() }
    let width = stage.window.bounds.width
    stage.root.backgroundColor = style == .dark ? .black : .white
    let rows: [(FullMessage, Bool)] = [
      (Self.message(7_301, "Sent with Claude Code", via: .app("claude-code")), true),
      (Self.message(7_302, "Sent with Codex", via: .app("codex")), true),
      (Self.message(7_303, "Sent with ChatGPT", via: .app("chatgpt")), true),
      (Self.message(7_304, "Sent with OpenCode", via: .app("opencode")), true),
      (Self.message(7_305, "Sent with an agent that has no icon", via: .app("future-cli")), false),
      (Self.message(7_306, "Typed by hand", via: nil), false),
    ]
    let view = MessageView(frame: .zero)
    stage.root.addSubview(view)
    var images: [UIImage] = []
    // One view for every row, as the list reuses them.
    for (message, showsBadge) in rows {
      let layout = stage.apply(message, to: view, width: width, motion: .immediate, showsName: true, avatar: .visible)
      // At the top of the screen, where a safe area would move a hosted badge.
      view.frame = CGRect(x: 0, y: 0, width: width, height: layout.size.height)
      view.layoutIfNeeded()
      try await Task.sleep(for: .milliseconds(60))
      let avatar = try #require(view.avatarView)
      let badge = Self.badge(in: avatar)
      #expect((badge != nil) == showsBadge)
      if let badge {
        #expect(badge.frame == MessageViaBadge.frame(inAvatar: avatar.bounds.width))
        let icon = try #require(badge.layer.sublayers?.first)
        #expect(icon.contents != nil)
        #expect(icon.frame == badge.bounds)
      }
      #expect(Self.hosted(in: view).isEmpty)
      images.append(UIGraphicsImageRenderer(bounds: view.bounds).image { _ in
        view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
      })
    }
    let height = images.reduce(16) { $0 + $1.size.height + 8 }
    let sheet = UIGraphicsImageRenderer(size: CGSize(width: width, height: height)).image { context in
      (style == .dark ? UIColor.black : UIColor.white).setFill()
      context.fill(CGRect(x: 0, y: 0, width: width, height: height))
      var y: CGFloat = 8
      for image in images { image.draw(at: CGPoint(x: 0, y: y)); y += image.size.height + 8 }
    }
    let name = style == .dark ? "dark" : "light"
    let data = try #require(sheet.pngData())
    Attachment.record(Array(data), named: "agent-badge-rows-\(name).png")
    if let directory = ProcessInfo.processInfo.environment["VOICE_ROWS_SNAPSHOT_DIR"] {
      try data.write(to: URL(fileURLWithPath: directory).appendingPathComponent("ios-agent-badge-rows-\(name).png"))
    }
  }
}
