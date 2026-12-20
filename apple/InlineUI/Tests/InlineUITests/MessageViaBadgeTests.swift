#if os(macOS)
import AppKit
import InlineKit
import Testing

@testable import InlineUI

/// The agent badge on the native avatar, drawn to pixels. No window is shown.
@Suite("Agent badge")
@MainActor
struct MessageViaBadgeTests {
  private static let size: CGFloat = 28

  private static let person = UserInfo(user: User(id: 42, email: nil, firstName: "Jared"))
  private static let bot = UserInfo(user: User(id: 43, email: nil, firstName: "Robo"))

  private static func hosted(in view: NSView) -> [String] {
    let name = String(describing: type(of: view))
    return (name.contains("Hosting") ? [name] : []) + view.subviews.flatMap { hosted(in: $0) }
  }

  private static func badge(in avatar: UserAvatarLayerView) -> MessageViaBadgeView? {
    avatar.subviews.lazy.compactMap { $0 as? MessageViaBadgeView }.first
  }

  @Test("every agent icon fills its disc and nothing outside it", arguments: ["claude", "codex", "chatgpt", "opencode"])
  func icons(agent: String) throws {
    let image = try #require(MessageViaAgentIcon.image(for: agent, size: 12, scale: 2))
    #expect(image.width == 24 && image.height == 24)
    let bitmap = NSBitmapImageRep(cgImage: image)
    func alpha(_ x: Int, _ y: Int) -> CGFloat { bitmap.colorAt(x: x, y: y)?.alphaComponent ?? -1 }
    #expect(alpha(0, 0) == 0 && alpha(23, 0) == 0 && alpha(0, 23) == 0 && alpha(23, 23) == 0)
    #expect(alpha(12, 1) > 0.9 && alpha(12, 22) > 0.9 && alpha(1, 12) > 0.9 && alpha(22, 12) > 0.9)
    // The logo reads against its disc.
    var tones = Set<Int>()
    for y in 6 ..< 18 {
      for x in 6 ..< 18 {
        let color = bitmap.colorAt(x: x, y: y)
        tones.insert(Int(((color?.redComponent ?? 0) + (color?.greenComponent ?? 0)) * 4))
      }
    }
    #expect(tones.count >= 3)
  }

  @Test("an agent without an icon has no badge")
  func unknown() {
    #expect(MessageViaAgentIcon.image(for: "future-cli", size: 12, scale: 2) == nil)
    let avatar = UserAvatarLayerView()
    avatar.configure(with: Self.person, size: Self.size, viaMark: .agent("future-cli"))
    #expect(avatar.subviews.isEmpty)
  }

  @Test("a reused avatar takes the next message's badge, and drops it")
  func reuse() throws {
    let avatar = UserAvatarLayerView(frame: NSRect(x: 0, y: 0, width: Self.size, height: Self.size))
    avatar.configure(with: Self.person, size: Self.size, viaMark: .agent("codex"))
    avatar.layoutSubtreeIfNeeded()
    let badge = try #require(Self.badge(in: avatar))
    #expect(badge.frame == MessageViaBadge.frame(inAvatar: Self.size))
    #expect(badge.subviews.isEmpty)

    avatar.configure(with: Self.person, size: Self.size, viaMark: .bot(Self.bot))
    avatar.layoutSubtreeIfNeeded()
    #expect(Self.badge(in: avatar) === badge)
    #expect((badge.subviews.first as? UserAvatarLayerView)?.frame == badge.bounds)

    avatar.configure(with: Self.person, size: Self.size, viaMark: .agent("claude"))
    #expect(badge.subviews.isEmpty)

    avatar.configure(with: Self.person, size: Self.size, viaMark: nil)
    #expect(avatar.subviews.isEmpty)
    #expect(avatar.layer?.sublayers?.allSatisfy { $0.mask == nil } == true)
  }

  @Test("a badge under the window's title bar stays in its corner", arguments: ["agent", "bot"])
  func titleBar(kind: String) throws {
    let mark: MessageViaPresentation.Mark = kind == "bot" ? .bot(Self.bot) : .agent("codex")
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 200, height: 200), styleMask: [.titled, .fullSizeContentView],
      backing: .buffered, defer: true
    )
    window.isReleasedWhenClosed = false
    defer { window.close() }
    let content = try #require(window.contentView)
    #expect(content.safeAreaInsets.top > 0)
    let avatar = UserAvatarLayerView()
    content.addSubview(avatar)
    avatar.configure(with: Self.person, size: Self.size, viaMark: mark)
    let expected = MessageViaBadge.frame(inAvatar: Self.size)
    for top in [60.0, 12, 4, -8] {
      avatar.frame = NSRect(x: 20, y: content.bounds.height - top - Self.size, width: Self.size, height: Self.size)
      content.layoutSubtreeIfNeeded()
      let badge = try #require(Self.badge(in: avatar))
      #expect(badge.frame == expected)
      #expect(badge.layer?.sublayers?.allSatisfy { $0.frame == badge.bounds } == true)
    }
    if kind == "agent" {
      // Drawn for the window's screen, or it blurs.
      let icon = try #require(Self.badge(in: avatar)?.layer?.sublayers?.first?.contents)
      #expect(CGFloat((icon as! CGImage).width) == (expected.width * window.backingScaleFactor).rounded(.up))
    }
    #expect(Self.hosted(in: avatar).isEmpty)
  }
}
#endif
