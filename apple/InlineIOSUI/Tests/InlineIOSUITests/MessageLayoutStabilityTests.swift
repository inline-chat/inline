import Testing

@testable import InlineIOSUI

@Suite("Message layout stability")
struct MessageLayoutStabilityTests {
  @Test("large URL previews use a fixed maximum bubble width")
  func largeURLPreviewsUseFixedMaximumBubbleWidth() {
    #expect(MessageBubbleWidthPolicy.mode(hasLargeURLPreview: true) == .fixedMaximum)
    #expect(MessageBubbleWidthPolicy.maximumWidthFraction == 0.9)
  }

  @Test("ordinary messages retain content-sized bubbles")
  func ordinaryMessagesRetainContentSizedBubbles() {
    #expect(MessageBubbleWidthPolicy.mode(hasLargeURLPreview: false) == .contentSizedUpToMaximum)
  }

  @Test("phone widths keep the fraction while wide columns stop at the absolute cap")
  func wideColumnsStopAtAbsoluteCap() {
    #expect(MessageBubbleWidthPolicy.maximumWidth(forAvailableWidth: 400) == 360)
    #expect(MessageBubbleWidthPolicy.maximumWidth(forAvailableWidth: 440) == 396)
    #expect(MessageBubbleWidthPolicy.maximumWidth(forAvailableWidth: 900) == MessageBubbleWidthPolicy.maximumWidth)
    #expect(MessageBubbleWidthPolicy.maximumWidth(forAvailableWidth: -10) == 0)
  }

  @Test("one rendered line keeps metadata beside the text")
  func oneRenderedLineKeepsInlineMetadata() {
    let mode = MessageTextLayoutPolicy.mode(
      textWidth: 220,
      metadataWidth: 40,
      maximumBubbleContentWidth: 300,
      horizontalPadding: 12,
      spacing: 6
    )

    #expect(mode == .inline)
  }

  @Test("metadata moves below text only when the combined row does not fit")
  func overflowingInlineMetadataUsesMultilineLayout() {
    let mode = MessageTextLayoutPolicy.mode(
      textWidth: 240,
      metadataWidth: 40,
      maximumBubbleContentWidth: 300,
      horizontalPadding: 12,
      spacing: 6
    )

    #expect(mode == .metadataBelowSingleLine)
  }

  @Test("metadata-below mode requires text itself to fit on one line")
  func metadataBelowModeRequiresSingleLineText() {
    #expect(MessageTextLayoutPolicy.mode(
      textWidth: 240,
      metadataWidth: 40,
      maximumBubbleContentWidth: 300,
      horizontalPadding: 12,
      spacing: 6
    ) == .metadataBelowSingleLine)

    #expect(MessageTextLayoutPolicy.mode(
      textWidth: 300,
      metadataWidth: 40,
      maximumBubbleContentWidth: 300,
      horizontalPadding: 12,
      spacing: 6
    ) == .multiline)
  }

  @Test("unknown width safely uses multiline layout")
  func unknownWidthUsesMultilineLayout() {
    #expect(MessageTextLayoutPolicy.mode(
      textWidth: 100,
      metadataWidth: 40,
      maximumBubbleContentWidth: 0,
      horizontalPadding: 12,
      spacing: 6
    ) == .multiline)
  }
}
