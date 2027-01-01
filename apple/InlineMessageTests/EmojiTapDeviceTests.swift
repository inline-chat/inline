@testable import InlineIOS
@testable import InlineKit
import InlineMessageLayout
import InlineUI
import Testing
import UIKit

/// Taps on an emoji in a message's text, played through the real row.
@Suite("Emoji tap", .serialized)
@MainActor
struct EmojiTapDeviceTests {
  private static let me: Int64 = 77

  /// A row showing one message, with the server and the signed-in user stood in for.
  @MainActor private final class Row {
    let stage: NextMessageViewDeviceTests.Stage
    let view = MessageView()
    var message: FullMessage
    private(set) var sent: [String] = []
    private let previousMutation = MessageViewActions.debugReactionMutation
    private let previousUser = MessageViewContent.debugCurrentUserId
    private let usage = UserDefaults.standard.object(forKey: Row.usageKey)
    private static let usageKey = "chat.inline.reactionPicker.emojiUsageCounts.v1"

    init(_ text: String, outgoing: Bool) throws {
      stage = try NextMessageViewDeviceTests.Stage()
      message = NextMessageViewDeviceTests.message(outgoing ? 7_301 : 7_300, text, outgoing: outgoing, reactions: 0)
      MessageViewContent.debugCurrentUserId = EmojiTapDeviceTests.me
      stage.root.addSubview(view)
      MessageViewActions.debugReactionMutation = { [weak self] adds, emoji, _, _ in self?.sent.append((adds ? "+" : "-") + emoji) }
      show(motion: .immediate)
    }

    func close() {
      stage.close()
      MessageViewActions.debugReactionMutation = previousMutation
      MessageViewContent.debugCurrentUserId = previousUser
      if let usage { UserDefaults.standard.set(usage, forKey: Self.usageKey) } else { UserDefaults.standard.removeObject(forKey: Self.usageKey) }
    }

    func show(motion: MessageMotion) {
      stage.apply(message, to: view, width: stage.window.bounds.width, motion: motion)
      view.layoutIfNeeded()
    }

    func react(_ emoji: String, by user: Int64) {
      message.reactions.append(FullReaction(
        reaction: Reaction(
          messageId: message.message.messageId, userId: user, emoji: emoji, date: message.message.date,
          chatId: message.message.chatId
        ),
        userInfo: nil
      ))
    }

    func point(of emoji: String) throws -> CGPoint {
      for y in stride(from: 0, to: view.bounds.height, by: 4) {
        for x in stride(from: 0, to: view.bounds.width, by: 4) {
          let point = CGPoint(x: x, y: y)
          if let target = view.emojiTarget(at: point), target.emoji == emoji {
            let rect = target.view.viewRect(forTextRect: target.rect)
            return target.view.convert(CGPoint(x: rect.midX, y: rect.midY), to: view)
          }
        }
      }
      Issue.record("\(emoji) is not in the text")
      throw CancellationError()
    }

    func tap(_ point: CGPoint) {
      #expect(view.emojiTap.begin(at: point))
      view.emojiTap.tap()
    }

    /// Copies in the air and cut-outs over the text.
    var copies: [CALayer] { layers("emoji.flight", in: view.layer) }
    var cutouts: [CALayer] { layers("emoji.press", in: view.layer) }

    private func layers(_ key: String, in layer: CALayer) -> [CALayer] {
      (layer.animation(forKey: key) != nil ? [layer] : []) + (layer.sublayers ?? []).flatMap { layers(key, in: $0) }
    }

    /// Where a copy's way ends.
    func end(of copy: CALayer) -> CGPoint? {
      let group = copy.animation(forKey: "emoji.flight") as? CAAnimationGroup
      let move = group?.animations?.lazy.compactMap { $0 as? CAKeyframeAnimation }.first { $0.keyPath == "position" }
      return (move?.values?.last as? NSValue)?.cgPointValue
    }

    /// Nothing of a tap is left on the message.
    func expectAtRest(_ label: String) {
      #expect(copies.isEmpty, "\(label): copies left")
      #expect(cutouts.isEmpty, "\(label): cut-outs left")
      #expect(view.textView.layer.mask == nil, "\(label): a hole left in the text")
    }
  }

  @Test("A tapped emoji is sent at once and flies to its pill; more taps only fly again", arguments: [true, false])
  func tapAndTapAgain(outgoing: Bool) async throws {
    let row = try Row("Shipped it 🎉 today", outgoing: outgoing)
    defer { row.close() }
    let point = try row.point(of: "🎉")

    #expect(row.view.emojiTap.begin(at: point))
    #expect(row.cutouts.count == 1)
    #expect(row.view.textView.layer.mask != nil)
    #expect(row.sent == [])
    row.view.emojiTap.tap()
    #expect(row.sent == ["+🎉"])
    #expect(row.copies.count == 1)
    // Again before the message has its pill.
    row.tap(point)
    #expect(row.sent == ["+🎉"])
    #expect(row.copies.count == 2)

    row.react("🎉", by: Self.me)
    row.show(motion: .standard)
    let pill = try #require(row.view.reactionViews["🎉"])
    let goal = pill.convert(pill.emojiCenter, to: row.view)
    for copy in row.copies {
      let end = try #require(row.end(of: copy))
      #expect(hypot(end.x - goal.x, end.y - goal.y) < 0.5, "a copy ends at \(end), its pill is at \(goal)")
    }
    try await Task.sleep(for: .milliseconds(1_300))
    row.expectAtRest("after two taps")

    // The reaction can make the bubble wider, which moves the text.
    row.tap(try row.point(of: "🎉"))
    #expect(row.copies.count == 1)
    #expect(row.sent == ["+🎉"])
    try await Task.sleep(for: .milliseconds(1_300))
    row.expectAtRest("after a tap on one already yours")
    #expect(row.view.reactionViews["🎉"] === pill)
  }

  @Test("A tap joins someone else's reaction without hiding its emoji")
  func tapJoins() async throws {
    let row = try Row("Shipped it 🎉 today", outgoing: false)
    defer { row.close() }
    row.react("🎉", by: 5)
    row.show(motion: .immediate)
    let point = try row.point(of: "🎉")
    row.tap(point)
    #expect(row.copies.count == 1)
    #expect(row.copies.first.flatMap(row.end) != nil)
    // Again before the pill says it is yours.
    row.tap(point)
    #expect(row.copies.count == 2)
    row.react("🎉", by: Self.me)
    row.show(motion: .standard)
    #expect(row.sent == ["+🎉"])
    #expect(row.view.reactionViews.count == 1)
    try await Task.sleep(for: .milliseconds(1_300))
    row.expectAtRest("after joining")
  }

  @Test("A picture taken while an emoji is pressed shows the text at rest")
  func pressedPicture() throws {
    let row = try Row("Shipped it 🎉 today", outgoing: false)
    defer { row.close() }
    func picture() -> Data? {
      let format = UIGraphicsImageRendererFormat()
      // The screen's own, which the cut-out is drawn at.
      format.scale = row.view.traitCollection.displayScale
      return UIGraphicsImageRenderer(bounds: row.view.bounds, format: format).image { row.view.layer.render(in: $0.cgContext) }.pngData()
    }
    let before = picture()
    #expect(row.view.emojiTap.begin(at: try row.point(of: "🎉")))
    #expect(picture() == before)
  }

  @Test("A tap whose reaction never comes, and a row that moves on to another message, leave nothing behind")
  func leavesNothing() async throws {
    let row = try Row("Shipped it 🎉 today", outgoing: false)
    defer { row.close() }
    let point = try row.point(of: "🎉")
    row.tap(point)
    try await Task.sleep(for: .milliseconds(2_200))
    row.expectAtRest("after a tap that did not take")

    row.tap(point)
    row.message = NextMessageViewDeviceTests.message(7_302, "Another 🎉 message", outgoing: false, reactions: 0)
    row.show(motion: .immediate)
    row.expectAtRest("on another message")
  }
}
