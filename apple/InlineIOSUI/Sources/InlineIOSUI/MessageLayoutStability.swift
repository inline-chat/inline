import CoreGraphics

public enum MessageBubbleWidthMode: Equatable, Sendable {
  case contentSizedUpToMaximum
  case fixedMaximum
}

public enum MessageBubbleWidthPolicy {
  public static let maximumWidthFraction: CGFloat = 0.9
  /// Absolute cap on bubble width. Phones never reach it (0.9 × 440pt ≈ 396pt); on iPad and
  /// other wide columns it keeps lines at a readable length instead of spanning the column.
  public static let maximumWidth: CGFloat = 600

  public static func maximumWidth(forAvailableWidth availableWidth: CGFloat) -> CGFloat {
    min(max(0, availableWidth) * maximumWidthFraction, maximumWidth)
  }

  public static func mode(hasLargeURLPreview: Bool) -> MessageBubbleWidthMode {
    hasLargeURLPreview ? .fixedMaximum : .contentSizedUpToMaximum
  }
}

public enum MessageTextLayoutMode: Equatable, Sendable {
  case inline
  case metadataBelowSingleLine
  case multiline
}

public enum MessageTextLayoutPolicy {
  public static func mode(
    textWidth: CGFloat,
    metadataWidth: CGFloat,
    maximumBubbleContentWidth: CGFloat,
    horizontalPadding: CGFloat,
    spacing: CGFloat
  ) -> MessageTextLayoutMode {
    guard textWidth.isFinite,
          metadataWidth.isFinite,
          maximumBubbleContentWidth.isFinite,
          maximumBubbleContentWidth > 0
    else { return .multiline }

    let availableWidth = max(0, maximumBubbleContentWidth - horizontalPadding * 2)
    guard textWidth <= availableWidth else { return .multiline }
    return textWidth + spacing + metadataWidth > availableWidth
      ? .metadataBelowSingleLine
      : .inline
  }
}
