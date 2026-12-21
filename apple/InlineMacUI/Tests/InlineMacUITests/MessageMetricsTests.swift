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

  @Test("the room around one line of minimal text follows the text size", arguments: ["10", "11", "13", "17", "20", "32"])
  func minimalText(size: String) {
    let typography = typography(size)
    let room = Theme.messageMinimalTextMinHeight(for: typography) - typography.singleLineHeight
    #expect(abs(room - 6 * typography.pointSize / ChatTypography.defaultPointSize) <= 0.5)
  }

  @Test("a bubble keeps its padding and width at the default size, and both follow the text", arguments: ChatTypography.sizeSteps)
  func bubbleBox(size: CGFloat) {
    let typography = typography(ChatTypography.format(size))
    if size == ChatTypography.defaultPointSize {
      #expect(typography.bubbleHorizontalInset == 11)
      #expect(typography.bubbleVerticalInset == 6)
      #expect(typography.bubbleMaxWidth == 420)
    }
    let scale = size / ChatTypography.defaultPointSize
    #expect(abs(typography.bubbleHorizontalInset - 11 * scale) <= 0.5)
    #expect(abs(typography.bubbleVerticalInset - 6 * scale) <= 0.5)
    #expect(abs(typography.bubbleMaxWidth - 420 * scale) <= 0.5)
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
