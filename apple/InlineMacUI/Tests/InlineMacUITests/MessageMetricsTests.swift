import AppKit
import MacTheme
import Testing

@Suite("Message metrics", .serialized)
struct MessageMetricsTests {
  private func typography(_ size: String = "", lineHeight: String = "") -> ChatTypography {
    ChatTypography.resolve(source: .init(fontSize: size, lineHeight: lineHeight))
  }

  @Test("the default text size gives a 15 pt radius, a 28 pt one-line bubble and 22 pt minimal text")
  func defaults() {
    #expect(Theme.messageBubbleCornerRadius(for: typography()) == 15)
    #expect(Theme.messageSingleLineBubbleHeight(for: typography()) == 28)
    #expect(Theme.messageMinimalTextMinHeight(for: typography()) == 22)
    #expect(Theme.messageBubbleGap == 3)
    #expect(Theme.messageBubbleOuterTopPadding + Theme.messageOuterVerticalPadding == Theme.messageBubbleGap)
  }

  @Test(
    "a one-line bubble is a pill, and only just, at every text size and line height",
    arguments: ["10", "11", "13", "15", "17", "20", "24", "32"], ["1.2", "1.28", "1.55"]
  )
  func pill(size: String, lineHeight: String) {
    let typography = typography(size, lineHeight: lineHeight)
    let height = Theme.messageSingleLineBubbleHeight(for: typography)
    let radius = Theme.messageBubbleCornerRadius(for: typography)
    #expect(radius >= height / 2)
    #expect(radius <= height / 2 + 1)
    #expect(radius == radius.rounded())
  }

  @Test("minimal text keeps the same room around one line at every size", arguments: ["10", "11", "13", "17", "20", "32"])
  func minimalText(size: String) {
    let typography = typography(size)
    #expect(Theme.messageMinimalTextMinHeight(for: typography) - typography.singleLineHeight == 6)
  }

  /// Heights message rows measure at, which font metrics alone miss at 11, 17 and for Geeza Pro.
  @Test("one line is as tall as rows measure it", arguments: [
    ("", "11", 14.0), ("", "13", 16.0), ("", "17", 20.0), ("", "20", 24.0), ("Geeza Pro", "17", 23.0),
  ])
  func singleLine(family: String, size: String, height: CGFloat) {
    let typography = ChatTypography.resolve(source: .init(fontFamilies: family, fontSize: size))
    #expect(typography.singleLineHeight == height)
  }

  @Test("the live radius follows the current text size")
  @MainActor
  func liveRadius() {
    let original = ChatTypography.current.source
    defer { ChatTypography.apply(original) }
    ChatTypography.apply(.init())
    #expect(Theme.messageBubbleCornerRadius == 15)
    ChatTypography.apply(.init(fontSize: "20"))
    #expect(Theme.messageBubbleCornerRadius == Theme.messageBubbleCornerRadius(for: typography("20")))
    #expect(Theme.messageBubbleCornerRadius > 15)
  }
}
