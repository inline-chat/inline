import AppKit
import Foundation
import InlineKit
import InlineProtocol
import InlineUI
import Logger
import TextProcessing
import Translation

// Known issues:
// 1. trailing and leading new lines are not calculated properly

class MessageSizeCalculator {
  static let shared = MessageSizeCalculator()

  private enum RenderStyle {
    case bubble
    case minimal
  }

  private let textHeightCache = NSCache<NSString, NSValue>()
  private let minTextWidthForSingleLine = NSCache<NSString, NSValue>()
  /// cache of last view height for row by id
  private let lastHeightForRow = NSCache<NSString, NSValue>()

  /// Using "" empty string gives a zero height which messes up our layout when somehow an empty text-only message gets
  /// in due to a bug
  private let emptyFallback = " "

  private let log = Log.scoped("MessageSizeCalculator", enableTracing: false)
  private var messageTextMeasurer = MessageSizeCalculator.makeTextMeasurer(ChatTypography.current)
  private var heightForSingleLine: CGFloat?
  /// Typography every cached size was measured with; see `syncTypography()`.
  private var measuredTypographyRevision = ChatTypography.current.revision

  static let safeAreaWidth: CGFloat = Theme.messageRowSafeAreaInset
  static let extraSafeWidth = 0.0

  static var maxMessageWidth: CGFloat { Theme.messageMaxWidth }
  static let minimalMaxMessageWidth: CGFloat = 600
  static let bubbleAvatarLeadingInset = ChatLayoutMetrics.avatarLeadingInset(size: Theme.messageAvatarSize)
  static let minimalAvatarSize: CGFloat = 30
  static let minimalMediaMaxWidth: CGFloat = 350
  static let minimalMediaMaxHeight: CGFloat = 300
  /// The longest side of a sticker from a pack, and of the older stickers that are only a small photo.
  static func stickerMaxSide(_ message: InlineKit.Message) -> CGFloat { message.sticker == nil ? 120 : 180 }
  static let minimalDocumentMaxWidth: CGFloat = 420
  static let minimalAttachmentsMaxWidth: CGFloat = 350
  static var minimalGroupSpacing: CGFloat { Theme.messageMinimalGroupSpacing(for: .current) }
  static let minimalAfterDaySeparatorGroupSpacing: CGFloat = 2
  static let minimalHoverSideInset: CGFloat = minimalContentLeadingInset - minimalHoverContentInset
  static let minimalHoverContentInset: CGFloat = 6
  static let minimalInlineTimeSpacing: CGFloat = 6
  /// Room outgoing minimal text leaves for the send status (`MinimalSendStatusView.side` plus a gap), where its lines
  /// end: at the right, or at the left for right-to-left text.
  static let minimalSendStatusReserve: CGFloat = 18
  static let isInterfaceRightToLeft = NSApplication.shared.userInterfaceLayoutDirection == .rightToLeft
  static let minimalFollowUpTimeTopOffset: CGFloat = 1
  static let minimalInlineTimeVerticalOffset: CGFloat = 1
  static var minimalTextFontSize: Double { Double(ChatTypography.current.pointSize) }
  static let minimalMinTextWidth: CGFloat = 36
  static let minimalMediaVerticalInset: CGFloat = 4
  static let minimalNameMediaSpacing: CGFloat = 4
  static let minimalReactionTopSpacing: CGFloat = 3
  static let minimalReactionBottomSpacing: CGFloat = 4
  static let minimalReactionSpacing: CGFloat = 6
  static let minimalNameAvatarOffset: CGFloat = 2
  static let acknowledgementFooterSpacing: CGFloat = 5
  /// Gaps between the time or the Ack pill and the bubble's edges. They grow with the corner radius, so the corner
  /// never cuts into them.
  static var acknowledgementTrailingInset: CGFloat { ChatTypography.current.scaled(6) }
  static var timeBottomSpacing: CGFloat { ChatTypography.current.scaled(5) }
  static let acknowledgementStandaloneFooterHeight: CGFloat = 20
  /// Room kept between a minimal row's last line and the Ack pill at its trailing edge.
  static let minimalAcknowledgementLineGap: CGFloat = 8
  /// Gap between the time and the bubble's edge when they share the text's only line.
  static var singleLineTimeTrailingSpacing: CGFloat { ChatTypography.current.scaled(9) }

  /// Minimal rows close an agent's run with a "Sent via …" footer line.
  static func showsMinimalViaFooter(for message: FullMessage, props: MessageViewInputProps) -> Bool {
    props.lastInGroup && props.interactionMode != .threadAnchor && message.message.via != nil
  }
  static var minimalContentLeadingInset: CGFloat {
    ChatLayoutMetrics.avatarLeadingInset(size: minimalAvatarSize)
  }
  static var minimalNameHeight: CGFloat {
    max(15, Theme.messageNameLabelHeight - 2)
  }
  static let messageActionsMinWidth: CGFloat = 180
  static let messageActionButtonMinWidth: CGFloat = 110
  static let messageActionRowSpacing: CGFloat = 4
  static let bubbleMessageActionRowHeight: CGFloat = 28
  static let minimalMessageActionRowHeight: CGFloat = 24
  static let replyThreadSummaryHeight: CGFloat = ReplyThreadSummaryView.height(hasTitle: false)
  /// The band of the bubble's color around photos, videos and albums in bubbles.
  static let mediaFrameInset: CGFloat = 1
  /// A single photo or video with a caption is never narrower than this, so its caption has room.
  static let captionedMediaMinWidth: CGFloat = 170
  /// How far a picture may fall short of its frame and still fill it (cropping that much) rather than sit fitted
  /// over its blurred thumbnail.
  static let mediaFillLeeway: CGFloat = 4

  /// A message's photo's own size in pixels, for `mediaContentRect`.
  static func naturalPhotoSize(_ message: FullMessage) -> CGSize? {
    guard let size = message.photoInfo?.bestPhotoSize(), let width = size.width, let height = size.height,
          width > 0, height > 0
    else { return nil }
    return CGSize(width: width, height: height)
  }

  /// A message's video's own size in pixels (else its thumbnail's), for `mediaContentRect`.
  static func naturalVideoSize(_ message: FullMessage) -> CGSize? {
    if let video = message.videoInfo?.video, let width = video.width, let height = video.height, width > 0,
       height > 0
    {
      return CGSize(width: width, height: height)
    }
    guard let size = message.videoInfo?.thumbnail?.bestPhotoSize(), let width = size.width,
          let height = size.height, width > 0, height > 0
    else { return nil }
    return CGSize(width: width, height: height)
  }

  /// The size a single photo or video's picture is drawn (and so loaded) at in a frame of `frameSize`.
  static func mediaContentSize(naturalSize: CGSize?, frameSize: CGSize?) -> CGSize? {
    frameSize.map { mediaContentRect(naturalSize: naturalSize, in: NSRect(origin: .zero, size: $0)).size }
  }

  /// Where a picture of `naturalSize` draws in a media frame `rect`. A caption or link preview can widen a single
  /// photo or video's frame past its aspect; the picture is then fitted and centered over its blurred thumbnail.
  /// Otherwise (and with no size known) it fills the frame.
  static func mediaContentRect(naturalSize: CGSize?, in rect: NSRect) -> NSRect {
    guard let naturalSize, naturalSize.width > 0, naturalSize.height > 0, rect.width > 0, rect.height > 0 else {
      return rect
    }
    let scale = min(rect.width / naturalSize.width, rect.height / naturalSize.height)
    let fitted = CGSize(width: ceil(naturalSize.width * scale), height: ceil(naturalSize.height * scale))
    if fitted.width >= rect.width - mediaFillLeeway, fitted.height >= rect.height - mediaFillLeeway {
      return rect
    }
    return NSRect(
      x: rect.minX + floor((rect.width - fitted.width) / 2),
      y: rect.minY + floor((rect.height - fitted.height) / 2),
      width: fitted.width,
      height: fitted.height
    )
  }

  private func hasBubbleColor(
    style: RenderStyle,
    emojiMessage: Bool,
    isSticker: Bool,
    isTransparentPhotoWithoutCaption: Bool = false
  ) -> Bool {
    switch style {
    case .bubble:
      return !emojiMessage && !isSticker && !isTransparentPhotoWithoutCaption
    case .minimal:
      return false
    }
  }

  private func hasNonEmptyCaption(_ message: FullMessage) -> Bool {
    guard let text = message.displayText else { return false }
    return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
  }

  /// A photo that shows without a bubble, so its see-through parts aren't filled with the bubble's
  /// color. A PNG the server hasn't checked is taken to be transparent.
  private func isTransparentPhotoMessage(_ message: FullMessage) -> Bool {
    if let transparent = message.photoInfo?.photo.transparent {
      return transparent
    }
    if message.photoInfo?.photo.format == .png {
      return true
    }

    guard let file = message.file, file.fileType == .photo else { return false }
    if file.mimeType?.lowercased().contains("png") == true {
      return true
    }
    if file.fileName?.lowercased().hasSuffix(".png") == true {
      return true
    }
    return false
  }

  private func primaryColor(for style: RenderStyle, usesOutgoingBubbleStyle: Bool) -> NSColor {
    switch style {
    case .bubble:
      return MessageViewAppKit.textColor(usesOutgoingBubbleStyle: usesOutgoingBubbleStyle)
    case .minimal:
      return MinimalMessageViewAppKit.textColor(outgoing: false)
    }
  }

  private func linkColor(for style: RenderStyle, usesOutgoingBubbleStyle: Bool) -> NSColor {
    switch style {
    case .bubble:
      return MessageViewAppKit.linkColor(usesOutgoingBubbleStyle: usesOutgoingBubbleStyle)
    case .minimal:
      return MinimalMessageViewAppKit.linkColor(outgoing: false)
    }
  }

  private func secondaryColor(for style: RenderStyle, usesOutgoingBubbleStyle: Bool) -> NSColor {
    switch style {
    case .bubble:
      return MessageViewAppKit.secondaryColor(usesOutgoingBubbleStyle: usesOutgoingBubbleStyle)
    case .minimal:
      return .secondaryLabelColor
    }
  }

  private func richTextPalette(
    for style: RenderStyle,
    usesOutgoingBubbleStyle: Bool
  ) -> ProcessEntities.Configuration.Palette {
    .init(
      primaryColor: primaryColor(for: style, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle),
      linkColor: linkColor(for: style, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle),
      secondaryColor: secondaryColor(for: style, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle)
    )
  }

  private func richTextStyleKey(for style: RenderStyle, usesOutgoingBubbleStyle: Bool) -> String {
    switch style {
    case .bubble:
      return usesOutgoingBubbleStyle ? "bubble-outgoing" : "bubble-default"
    case .minimal:
      return "minimal-default"
    }
  }

  static func minimalTextFontSize(for emojiInfo: (count: Int, isAllEmojis: Bool)) -> Double {
    Double(MessageTextTypography.fontSize(emojiInfo: emojiInfo))
  }

  private static func makeTextMeasurer(_ typography: ChatTypography) -> TextMeasurer {
    TextMeasurer(
      font: typography.font,
      extraWidth: MessageSizeCalculator.extraSafeWidth,
      extraHeight: 1
    )
  }

  /// Drops every size measured with an earlier typography. Each public entry point
  /// calls this, so sizes stay correct even before the change notification lands.
  private func syncTypography() {
    let typography = ChatTypography.current
    guard typography.revision != measuredTypographyRevision else { return }
    measuredTypographyRevision = typography.revision
    messageTextMeasurer = Self.makeTextMeasurer(typography)
    invalidateCache()
  }

  private func horizontalBubbleInset(for style: RenderStyle) -> CGFloat {
    switch style {
    case .bubble:
      return Theme.messageBubbleContentHorizontalInset
    case .minimal:
      return 0
    }
  }

  private func attachmentGroupWidth(parentAvailableWidth: CGFloat, style: RenderStyle) -> CGFloat {
    let maxWidth = switch style {
    case .bubble:
      Theme.attachmentViewWidth
    case .minimal:
      Self.minimalAttachmentsMaxWidth
    }
    return min(parentAvailableWidth, maxWidth)
  }

  init() {
    // TODO: Use message id or a fast hash for the keys instead of text
    textHeightCache.countLimit = 10_000
    minTextWidthForSingleLine.countLimit = 5_000
    lastHeightForRow.countLimit = 1_000

    prepareForUse()
  }

  // Call when new chat view is initialized
  public func prepareForUse() {
    // Re-call to pick up fresh time format
    MessageTimeAndState.precalculateTimeWidth()
  }

  func getAvailableWidth(tableWidth width: CGFloat) -> CGFloat {
    getAvailableWidth(tableWidth: width, style: .bubble)
  }

  func getAvailableWidth(tableWidth width: CGFloat, renderStyle: MessageRenderStyle) -> CGFloat {
    switch renderStyle {
    case .bubble:
      return getAvailableWidth(tableWidth: width, style: .bubble)
    case .minimal:
      return getAvailableWidth(tableWidth: width, style: .minimal)
    }
  }

  private func getAvailableWidth(tableWidth width: CGFloat, style: RenderStyle) -> CGFloat {
    let availableWidth = uncappedAvailableWidth(tableWidth: width, style: style)
    switch style {
    case .bubble:
      return min(availableWidth, Self.maxMessageWidth)
    case .minimal:
      return AppSettings.shared.centeredChats ? availableWidth : min(availableWidth, Self.minimalMaxMessageWidth)
    }
  }

  /// The row's width less its leading and trailing safe areas, before any width cap.
  private func uncappedAvailableWidth(tableWidth width: CGFloat, style: RenderStyle) -> CGFloat {
    let ceiledWidth = ceil(width)
    let avatarWidth: CGFloat = switch style {
    case .bubble:
      Theme.messageAvatarSize
    case .minimal:
      Self.minimalAvatarSize
    }
    let leadingSafeWidth: CGFloat = switch style {
    case .bubble:
      Self.bubbleAvatarLeadingInset + Theme.messageHorizontalStackSpacing + avatarWidth
    case .minimal:
      Self.minimalContentLeadingInset + Theme.messageHorizontalStackSpacing + avatarWidth
    }
    let trailingSafeWidth: CGFloat = switch style {
    case .bubble:
      Theme.messageSidePadding
    case .minimal:
      Self.minimalHoverSideInset + Self.minimalHoverContentInset
    }
    // Bubbles keep their width cap in both layouts (the centered column alone let them grow to ~680 pt). Minimal
    // messages in a centered chat use the column as their outer limit; full width keeps their cap.
    let reservedWidth = leadingSafeWidth + trailingSafeWidth + Self.extraSafeWidth
    return max(0, ceiledWidth - reservedWidth)
  }

  func getTextWidthIfSingleLine(_ fullMessage: FullMessage, availableWidth: CGFloat) -> CGFloat? {
    syncTypography()
    // Bypass single line cache for media messages (unless when we have a max width and available width > maxWidth so we
    // know we don't need to recalc. since this function is used in message list to bypass unneccessary calcs.
    guard !fullMessage.hasMedia else { return nil }

    // let text = fullMessage.message.text ?? emptyFallback
    let text = fullMessage.displayText ?? emptyFallback
    let cacheKey = singleLineTextCacheKey(for: fullMessage, text: text)
    let minTextSize = minTextWidthForSingleLine.object(forKey: cacheKey) as? CGSize

    // This is just text size, we need to take bubble paddings into account as well
    // we can probably refactor this to be more maintainable
    if let minTextSize, minTextSize.width < availableWidth {
      return minTextSize.width
    }
    return nil
  }

  private func singleLineTextCacheKey(for message: FullMessage, text: String) -> NSString {
    let entities = message.translationEntities ?? message.message.entities
    return NSString(string: "\(text.count)_\(text.hashValue)_\(entities?.hashValue ?? 0)")
  }

  func isSingleLine(_ fullMessage: FullMessage, availableWidth: CGFloat) -> Bool {
    getTextWidthIfSingleLine(fullMessage, availableWidth: availableWidth) != nil
  }

  struct LayoutPlan: Equatable, Codable, Hashable {
    var size: NSSize
    var urlPreview: URLPreviewAttachmentLayout.Plan? = nil

    /// outer spacings
    var spacing: NSEdgeInsets
  }

  struct LayoutPlans: Equatable, Codable, Hashable {
    /// the outer wrapper of bubble, avatar, and name, currently doesn't define width
    var wrapper: LayoutPlan

    /// name can be present or not, and it's always above bubble
    var name: LayoutPlan?

    /// avatar can be present or not, and it's to the left of the bubble
    var avatar: LayoutPlan?

    /// bubble wraps all the content elements, but it can be hidden for certain messages like stickers or emojis
    var bubble: LayoutPlan

    /// text
    var text: LayoutPlan?
    var richBlockContent: RichBlockLayoutPlan?

    /// photo is always above text
    var photo: LayoutPlan?
    /// For an album laid out as one photo: the width its grid was laid out at.
    var albumAvailableWidth: CGFloat?

    /// video is always above text, mutually exclusive with other media types
    var video: LayoutPlan?

    /// document is always above text, and it's mutually exclusive with other media types
    var document: LayoutPlan?

    /// attachments are below text
    var attachmentItems: [LayoutPlan]
    var attachments: LayoutPlan?

    /// forward header is above reply/text
    var forwardHeader: LayoutPlan?

    /// reply is always above text
    var reply: LayoutPlan?

    /// reply thread summary is rendered near the bottom of the bubble.
    var replyThreadSummary: LayoutPlan?

    /// reactions
    var reactions: LayoutPlan?

    var actionsRows: LayoutPlan?

    /// layout for each reaction
    var reactionItems: [String: LayoutPlan]

    /// reactions placement
    var reactionsOutsideBubble: Bool
    var reactionsOutsideBubbleTopInset: CGFloat
    var timeInContentFlow: Bool
    var hasAcknowledgement: Bool
    /// Minimal rows: how far the Ack pill's bottom sits above the bubble's when it shares the last line. Nil when
    /// it doesn't: the pill is then on the reactions' row or on a row of its own.
    var acknowledgementLineInset: CGFloat?
    /// Bubbles: the room between the Ack pill and the bubble's edge.
    var acknowledgementInset = MessageSizeCalculator.acknowledgementTrailingInset
    /// Minimal rows: the Ack pill is at the content's left edge, where right-to-left lines end.
    var acknowledgementAtLeft = false
    /// Minimal rows: the send status is at the content's leading edge, before right-to-left text.
    var sendStatusAtLeading = false

    /// time can be beside text or below it. it doesn't define vertical spacing.
    var time: LayoutPlan?

    /// used for determining if the message is single line for time view positioning
    var singleLine: Bool
    var emojiMessage: Bool
    var fontSize: CGFloat
    var hasBubbleColor: Bool

    // computed
    var totalHeight: CGFloat {
      var height = wrapper.size.height
      height += wrapper.spacing.verticalTotal
      return height
    }

    var totalWidth: CGFloat {
      var width = wrapper.size.width
      width += wrapper.spacing.horizontalTotal
      return width
    }

    var hasText: Bool { text != nil }
    var hasPhoto: Bool { photo != nil }
    var hasVideo: Bool { video != nil }
    var hasAvatar: Bool { avatar != nil }
    var hasName: Bool { name != nil }
    var hasReply: Bool { reply != nil }
    var hasReplyThreadSummary: Bool { replyThreadSummary != nil }
    var hasForwardHeader: Bool { forwardHeader != nil }
    var hasDocument: Bool { document != nil }
    var hasReactions: Bool { reactions != nil }
    var hasAttachments: Bool { attachments != nil }
    var hasActionsRows: Bool { actionsRows != nil }
    var hasTime: Bool { time != nil }
    var bubbleTopOffset: CGFloat {
      guard let name else { return wrapper.spacing.top }
      return wrapper.spacing.top + name.spacing.top + name.size.height + name.spacing.bottom
    }
    var placesTimeAboveReactions: Bool {
      timeInContentFlow && emojiMessage && hasReactions && !reactionsOutsideBubble
    }

    private var attachmentConstraintTopology: [(URLPreviewAttachmentLayout.Mode?, UrlPreviewLargeStyle?)] {
      attachmentItems.map { item in
        (item.urlPreview?.mode, item.urlPreview?.largeStyle)
      }
    }

    func hasSameRichBlockTopology(as other: LayoutPlans) -> Bool {
      switch (richBlockContent, other.richBlockContent) {
      case (nil, nil):
        true
      case let (lhs?, rhs?):
        lhs.nodes.count == rhs.nodes.count
          && zip(lhs.nodes, rhs.nodes).allSatisfy { left, right in
            left.path == right.path && left.reuseKind == right.reuseKind
          }
      case (.some, nil), (nil, .some):
        false
      }
    }

    func hasSameConstraintTopology(as other: LayoutPlans) -> Bool {
      hasText == other.hasText &&
        hasPhoto == other.hasPhoto &&
        hasVideo == other.hasVideo &&
        hasAvatar == other.hasAvatar &&
        hasName == other.hasName &&
        hasReply == other.hasReply &&
        hasReplyThreadSummary == other.hasReplyThreadSummary &&
        hasForwardHeader == other.hasForwardHeader &&
        hasDocument == other.hasDocument &&
        hasReactions == other.hasReactions &&
        hasAttachments == other.hasAttachments &&
        attachmentConstraintTopology.elementsEqual(other.attachmentConstraintTopology) { lhs, rhs in
          lhs.0 == rhs.0 && lhs.1 == rhs.1
        } &&
        hasActionsRows == other.hasActionsRows &&
        hasTime == other.hasTime &&
        timeInContentFlow == other.timeInContentFlow &&
        hasAcknowledgement == other.hasAcknowledgement &&
        reactionsOutsideBubble == other.reactionsOutsideBubble &&
        placesTimeAboveReactions == other.placesTimeAboveReactions
    }

    func hasSameConstraintShape(as other: LayoutPlans) -> Bool {
      hasSameConstraintTopology(as: other) &&
        attachmentItems.map { $0.size.height } == other.attachmentItems.map { $0.size.height }
    }

    // used as edge inset for content view stack
    var topMostContentTopSpacing: CGFloat {
      if let forwardHeader {
        forwardHeader.spacing.top
      } else if let reply {
        reply.spacing.top
      } else if let video {
        video.spacing.top
      } else if let photo {
        photo.spacing.top
      } else if let document {
        document.spacing.top
      } else if let text {
        text.spacing.top
      } else {
        0
      }
    }

    // used as edge inset for content view stack
    var bottomMostContentBottomSpacing: CGFloat {
      if let reactions {
        reactions.spacing.bottom
      } else if let text {
        text.spacing.bottom
      } else if let video {
        video.spacing.bottom
      } else if let photo {
        photo.spacing.bottom
      } else if let document {
        document.spacing.bottom
      } else if let replyThreadSummary {
        replyThreadSummary.spacing.bottom
      } else {
        0.0
      }
    }

    var replyContentTop: CGFloat {
      var top: CGFloat = reply?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      return top
    }

    var photoContentViewTop: CGFloat {
      var top: CGFloat = photo?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      if let reply {
        top += reply.spacing.top + reply.size.height + reply.spacing.bottom
      }
      return top
    }

    var videoContentViewTop: CGFloat {
      var top: CGFloat = video?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      if let reply {
        top += reply.spacing.top + reply.size.height + reply.spacing.bottom
      }
      return top
    }

    var documentContentViewTop: CGFloat {
      var top: CGFloat = document?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      if let reply {
        top += reply.spacing.top + reply.size.height + reply.spacing.bottom
      }
      // An album's files sit under its grid.
      if let video {
        top += video.spacing.top + video.size.height + video.spacing.bottom
      }
      if let photo {
        top += photo.spacing.top + photo.size.height + photo.spacing.bottom
      }
      return top
    }

    var textContentViewTop: CGFloat {
      var top: CGFloat = text?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      if let reply {
        top += reply.spacing.top + reply.size.height + reply.spacing.bottom
      }
      if let video {
        top += video.spacing.top + video.size.height + video.spacing.bottom
      }
      if let photo {
        top += photo.spacing.top + photo.size.height + photo.spacing.bottom
      }
      if let document {
        top += document.spacing.top + document.size.height + document.spacing.bottom
      }
      return top
    }

    var replyThreadSummaryContentViewTop: CGFloat {
      var top: CGFloat = replyThreadSummary?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      if let reply {
        top += reply.spacing.top + reply.size.height + reply.spacing.bottom
      }
      if let video {
        top += video.spacing.top + video.size.height + video.spacing.bottom
      }
      if let photo {
        top += photo.spacing.top + photo.size.height + photo.spacing.bottom
      }
      if let document {
        top += document.spacing.top + document.size.height + document.spacing.bottom
      }
      if let text {
        top += text.spacing.top + text.size.height + text.spacing.bottom
      }
      if let attachments {
        top += attachments.spacing.top + attachments.size.height + attachments.spacing.bottom
      }
      return top
    }

    var timeViewTop: CGFloat {
      var top: CGFloat = time?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      if let reply {
        top += reply.spacing.top + reply.size.height + reply.spacing.bottom
      }
      if let video {
        top += video.spacing.top + video.size.height + video.spacing.bottom
      }
      if let photo {
        top += photo.spacing.top + photo.size.height + photo.spacing.bottom
      }
      if let document {
        top += document.spacing.top + document.size.height + document.spacing.bottom
      }
      if let text {
        top += text.spacing.top + text.size.height + text.spacing.bottom
      }
      if let attachments {
        top += attachments.spacing.top + attachments.size.height + attachments.spacing.bottom
      }
      if let replyThreadSummary {
        top += replyThreadSummary.spacing.top + replyThreadSummary.size.height + replyThreadSummary.spacing.bottom
      }
      return top
    }

    var reactionsViewTop: CGFloat {
      if reactionsOutsideBubble {
        return reactionsOutsideBubbleTopInset
      }
      var top: CGFloat = reactions?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      if let reply {
        top += reply.spacing.top + reply.size.height + reply.spacing.bottom
      }
      if let video {
        top += video.spacing.top + video.size.height + video.spacing.bottom
      }
      if let photo {
        top += photo.spacing.top + photo.size.height + photo.spacing.bottom
      }
      if let document {
        top += document.spacing.top + document.size.height + document.spacing.bottom
      }
      if let text {
        top += text.spacing.top + text.size.height + text.spacing.bottom
      }
      if let attachments {
        top += attachments.spacing.top + attachments.size.height + attachments.spacing.bottom
      }
      if let replyThreadSummary {
        top += replyThreadSummary.spacing.top + replyThreadSummary.size.height + replyThreadSummary.spacing.bottom
      }
      if placesTimeAboveReactions, let time {
        top += time.spacing.top + time.size.height + time.spacing.bottom
      }
      return top
    }

    var attachmentsContentViewTop: CGFloat {
      var top: CGFloat = attachments?.spacing.top ?? 0
      if let forwardHeader {
        top += forwardHeader.spacing.top + forwardHeader.size.height + forwardHeader.spacing.bottom
      }
      if let reply {
        top += reply.spacing.top + reply.size.height + reply.spacing.bottom
      }
      if let video {
        top += video.spacing.top + video.size.height + video.spacing.bottom
      }
      if let photo {
        top += photo.spacing.top + photo.size.height + photo.spacing.bottom
      }
      if let document {
        top += document.spacing.top + document.size.height + document.spacing.bottom
      }
      if let text {
        top += text.spacing.top + text.size.height + text.spacing.bottom
      }
      return top
    }

    var nameAndBubbleLeading: CGFloat {
      Theme.messageAvatarSize + Theme.messageHorizontalStackSpacing + MessageSizeCalculator.bubbleAvatarLeadingInset
    }
  }

  // Use a more efficient cache key
  private func actionRows(for message: FullMessage) -> [InlineProtocol.MessageActionRow] {
    // Before rich layout: every action. `claimRows` drops the ones the plan drew inside blocks.
    BlockInlineActions.renderableRows(for: message.message, drawnInside: [])
  }

  private func actionRowsSignature(for rows: [InlineProtocol.MessageActionRow]) -> String {
    guard !rows.isEmpty else { return "0" }
    return rows.map { "\($0.actions.count)\($0.hasSubtitle ? "s" : "")" }.joined(separator: ",")
  }

  private func minimumActionRowsWidth(
    for rows: [InlineProtocol.MessageActionRow],
    parentAvailableWidth: CGFloat
  ) -> CGFloat {
    let maxButtonsInRow = rows.map { $0.actions.count }.max() ?? 1
    let rowBasedMinimum = CGFloat(maxButtonsInRow) * Self.messageActionButtonMinWidth
      + CGFloat(max(maxButtonsInRow - 1, 0)) * Self.messageActionRowSpacing
    let proposed = max(Self.messageActionsMinWidth, rowBasedMinimum)
    return min(parentAvailableWidth, proposed)
  }

  private func replyThreadSummaryHeight(for props: MessageViewInputProps) -> CGFloat {
    ReplyThreadSummaryView.height(hasTitle: props.replyThreadTitle?.isEmpty == false)
  }

  private func cacheKey(
    for message: FullMessage,
    width: CGFloat,
    props: MessageViewInputProps,
    actionRows: [InlineProtocol.MessageActionRow]
  ) -> NSString {
    let entities = message.translationEntities ?? message.message.entities
    // Hash-based approach is faster than string concatenation
    let hashValue =
      "\(message.id)_\(message.displayText?.hashValue ?? 0)_\(Int(width))_\(props.toString())_\(entities?.hashValue ?? 0)_\(actionRowsSignature(for: actionRows))_\(message.viaPresentation?.label.hashValue ?? 0)"
    return NSString(string: "\(hashValue)")
  }

  private var singleLineDiff = 4.0

  // MARK: - Bubble Sizing

  func calculateBubbleSize(
    for message: FullMessage,
    with props: MessageViewInputProps,
    tableWidth width: CGFloat
  ) -> (NSSize, NSSize, NSSize?, LayoutPlans) {
    calculateBubbleSizeInternal(
      for: message,
      with: props,
      tableWidth: width
    )
  }

  // MARK: - Minimal Sizing

  func calculateMinimalSize(
    for message: FullMessage,
    with props: MessageViewInputProps,
    tableWidth width: CGFloat
  ) -> (NSSize, NSSize, NSSize?, LayoutPlans) {
    calculateMinimalSizeInternal(
      for: message,
      with: props,
      tableWidth: width
    )
  }

  // Backward-compatible entrypoint for existing call sites.
  func calculateSize(
    for message: FullMessage,
    with props: MessageViewInputProps,
    tableWidth width: CGFloat
  ) -> (NSSize, NSSize, NSSize?, LayoutPlans) {
    switch props.renderStyle {
    case .bubble:
      return calculateBubbleSize(
        for: message,
        with: props,
        tableWidth: width
      )
    case .minimal:
      return calculateMinimalSize(
        for: message,
        with: props,
        tableWidth: width
      )
    }
  }

  func calculateServiceSize(
    for message: FullMessage,
    with _: MessageViewInputProps,
    tableWidth width: CGFloat
  ) -> (NSSize, NSSize, NSSize?, LayoutPlans) {
    syncTypography()
    let (size, textSize, plan) = ServiceMessageRowLayout.calculateSize(
      for: message,
      tableWidth: width
    )
    lastHeightForRow.setObject(NSValue(size: size), forKey: NSString(string: "\(message.id)"))
    return (size, textSize, nil, plan)
  }

  private func calculateBubbleSizeInternal(
    for message: FullMessage,
    with props: MessageViewInputProps,
    tableWidth width: CGFloat
  ) -> (NSSize, NSSize, NSSize?, LayoutPlans) {
    syncTypography()
    #if DEBUG
    let start = CFAbsoluteTimeGetCurrent()
    #endif

    let hasText = message.message.hasText
    let text = message.displayText ?? emptyFallback
    let entities = message.translationEntities ?? message.message.entities
    // An album (`props.album`) is laid out as one photo the size of its grid, and its files as
    // one document the height of their rows.
    let hasMedia = message.hasMedia || props.album?.hasMedia == true
    var albumAvailableWidth: CGFloat?
    let hasVoice = message.message.hasVoice
    let albumFiles = props.album?.fileItems ?? []
    let hasDocument = message.documentInfo != nil || hasVoice || !albumFiles.isEmpty
    let hasReply = message.message.repliedToMessageId != nil
    let hasForwardHeader = message.message.hasForwardHeader
    let hasReactions = message.reactions.count > 0
    let renderableAttachments = message.attachments.filter(\.isRenderableAttachment)
    let hasAttachments = !renderableAttachments.isEmpty
    let hasURLPreviewAttachment = renderableAttachments.contains { $0.urlPreview != nil }
    let hasReplyThreadSummary = props.interactionMode != .threadAnchor && message.message.hasReplyThreadSummary
    var renderableActionRows = actionRows(for: message)
    var hasActionRows = !renderableActionRows.isEmpty
    let hasAcknowledgement = props.interactionMode != .threadAnchor
      && !message.acknowledgementActors.isEmpty
      && !message.message.isServiceMessage
    let isOutgoing = message.message.out == true
    let acknowledgementWidth = hasAcknowledgement ? message.acknowledgementPillWidth : 0
    // The last message of an agent's run carries "Sent via …" before the time.
    let timeViaPrefixWidth = props.lastInGroup
      ? MessageTimeAndState.viaPrefixWidth(message.viaPresentation.map(MessageTimeAndState.viaPrefix(for:)))
      : 0
    var timeWidth = (isOutgoing
      ? MessageTimeAndState.timeWidth + MessageTimeAndState.symbolWidth
      : MessageTimeAndState.timeWidth) + timeViaPrefixWidth
    var isSingleLine = false
    var isSticker = message.message.isSticker == true
    var textSize: CGSize?
    var richBlockPlan: RichBlockLayoutPlan?
    var photoSize: CGSize?
    var videoSize: CGSize?
    let isTextOnly: Bool = hasText && !hasMedia && !hasDocument && !hasAttachments && !hasReplyThreadSummary
    let emojiInfo: (count: Int, isAllEmojis: Bool) = isTextOnly && text.isAllEmojis ? text.emojiInfo : (0, false)
    // A reply stands over large emoji, on the chat itself.
    let emojiMessage =
      !hasForwardHeader && !hasReplyThreadSummary && isTextOnly &&
      emojiInfo.isAllEmojis && emojiInfo.count > 0
    if emojiMessage {
      timeWidth = MessageTimeAndState.chatPillWidth(for: message, showsVia: props.lastInGroup)
    }
    let isTransparentPhotoWithoutCaption = isTransparentPhotoMessage(message) && !hasNonEmptyCaption(message)
    let hasBubbleColor = hasBubbleColor(
      style: .bubble,
      emojiMessage: emojiMessage,
      isSticker: isSticker,
      isTransparentPhotoWithoutCaption: isTransparentPhotoWithoutCaption
    )
    let usesOutgoingBubbleStyle = isOutgoing && hasBubbleColor
    // The gap to the Ack pill counts from where the time ends, or from its backdrop over media and bare emoji.
    let timeHasBackdrop = emojiMessage || (!hasText && !hasDocument)
    let acknowledgementTimeSpacing = Self.acknowledgementFooterSpacing
      - (timeHasBackdrop ? 0 : MessageTimeAndState.trailingSlack(for: message.message.date))
    // Media sit inside a thin band of the bubble's color (as on iOS), when the bubble has one,
    // so they are sized for the width less that band.
    let mediaInset: CGFloat = hasBubbleColor ? Self.mediaFrameInset : 0
    let richTextStyleKey = richTextStyleKey(for: .bubble, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle)
    let bubbleContentHorizontalInset = horizontalBubbleInset(for: .bubble)
    // Right-to-left text starts at the bubble's right, where the time goes, so the time takes the next line and ends at
    // the text's edge.
    let timeUnderRightToLeftText = props.isRtl && hasText && !Self.isInterfaceRightToLeft
    var acknowledgementInset = timeUnderRightToLeftText
      ? bubbleContentHorizontalInset : Self.acknowledgementTrailingInset

    // Font size
    let fontSize = Double(MessageTextTypography.fontSize(emojiInfo: emojiInfo))

    // Attributed String
    let attributedString: NSAttributedString
    if let cached = CacheAttrs.shared.get(message: message, renderStyle: .bubble, styleKey: richTextStyleKey) {
      attributedString = cached
    } else {
      let processed = MessageTextTypography.attributedText(
        text: text,
        entities: entities,
        fontSize: fontSize,
        palette: richTextPalette(for: .bubble, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle)
      )
      // cache processed string
      CacheAttrs.shared.set(message: message, renderStyle: .bubble, styleKey: richTextStyleKey, value: processed)
      attributedString = processed
    }

    // If text is empty, height is always 1 line
    // Ref: https://inessential.com/2015/02/05/a_performance_enhancement_for_variable-h.html
    if hasText, text.isEmpty {
      textSize = CGSize(width: 1, height: heightForSingleLineText())
      isSingleLine = true
    }

    // Total available before taking into account photo/video size constraints as they can impact it for the text view.
    // Eg. with a narrow image with 200 width, even if window gives us 500, we should cap at 200.
    let parentAvailableWidth: CGFloat = getAvailableWidth(tableWidth: width)
    let maxMediaSide: CGFloat = 320.0

    // Add file/photo/video sizes
    if hasMedia {
      var width: CGFloat = 0
      var height: CGFloat = 0

      if let sticker = message.message.sticker {
        width = CGFloat(sticker.w)
        height = CGFloat(sticker.h)
      } else if let file = message.file {
        width = ceil(CGFloat(file.width ?? 0))
        height = ceil(CGFloat(file.height ?? 0))
      } else if let photoInfo = message.photoInfo {
        let photo = photoInfo.bestPhotoSize()
        width = ceil(CGFloat(photo?.width ?? 0))
        height = ceil(CGFloat(photo?.height ?? 0))
      } else if let videoInfo = message.videoInfo {
        width = ceil(CGFloat(videoInfo.video.width ?? 0))
        height = ceil(CGFloat(videoInfo.video.height ?? 0))

        // Fallback to thumbnail size if intrinsic video dimensions are missing
        if (width == 0 || height == 0), let thumb = videoInfo.thumbnail?.bestPhotoSize() {
          width = ceil(CGFloat(thumb.width ?? 0))
          height = ceil(CGFloat(thumb.height ?? 0))
        }
      }

      if let album = props.album {
        albumAvailableWidth = min(parentAvailableWidth - 2 * mediaInset, maxMediaSide)
        photoSize = MessageAlbumGridView.mosaic(for: album, availableWidth: albumAvailableWidth!).size
      } else if message.message.isSticker == true {
        photoSize = calculatePhotoSize(
          width: width,
          height: height,
          parentAvailableWidth: parentAvailableWidth - 2 * mediaInset,
          hasCaption: hasText,
          maxSide: Self.stickerMaxSide(message.message)
        )
      } else if message.file?.fileType == .photo || message.photoInfo != nil {
        photoSize = calculatePhotoSize(
          width: width,
          height: height,
          parentAvailableWidth: parentAvailableWidth - 2 * mediaInset,
          hasCaption: hasText,
          maxSide: maxMediaSide
        )
      } else if message.videoInfo != nil {
        videoSize = calculatePhotoSize(
          width: width,
          height: height,
          parentAvailableWidth: parentAvailableWidth - 2 * mediaInset,
          hasCaption: hasText,
          maxSide: maxMediaSide
        )
      }
    }

    // A single photo or video in a bubble follows Telegram: its caption and link preview wrap at the media's max
    // width rather than its fitted width, and its frame then widens to the bubble they make (`widenedMediaPlan`),
    // the picture fitted over its blurred thumbnail. One with a caption, a reply or a "Forwarded" line is at least
    // `captionedMediaMinWidth` wide, so there is room to read them.
    let singleMediaMaxWidth: CGFloat? = hasBubbleColor && props.album == nil && !isSticker
      && (photoSize != nil || videoSize != nil)
      ? max(1, min(maxMediaSide, parentAvailableWidth - 2 * mediaInset))
      : nil
    let singleMediaAspect: CGFloat? = (photoSize ?? videoSize).flatMap { size in
      size.width > 0 && size.height > 0 ? size.width / size.height : nil
    }
    if let singleMediaMaxWidth, hasText || hasReply || hasForwardHeader {
      let minWidth = min(Self.captionedMediaMinWidth, singleMediaMaxWidth)
      if let size = photoSize, size.width < minWidth { photoSize = CGSize(width: minWidth, height: size.height) }
      if let size = videoSize, size.width < minWidth { videoSize = CGSize(width: minWidth, height: size.height) }
    }

    // Calculate document width first if we have a document
    var documentWidth: CGFloat?
    // In a narrow list the bubble's insets around the files must still fit the row.
    let maxDocumentWidth = min(
      parentAvailableWidth,
      max(1, uncappedAvailableWidth(tableWidth: width, style: .bubble) - bubbleContentHorizontalInset * 2)
    )
    if hasDocument {
      // Documents have minimum width but can expand up to parent available width
      // Start with the minimum document width, but don't exceed parent available width
      let baseWidth = if hasVoice {
        VoiceMessageView.preferredWidth(duration: message.message.voiceContent?.duration ?? 0)
      } else if !albumFiles.isEmpty {
        MessageAlbumFilesView.preferredWidth(for: albumFiles)
      } else if let documentInfo = message.documentInfo {
        DocumentPresentationPlan.preferredWidth(for: documentInfo)
      } else {
        Theme.documentViewWidth
      }
      var documentAvailableWidth = hasVoice
        ? max(1, parentAvailableWidth - (bubbleContentHorizontalInset * 2))
        : maxDocumentWidth
      // An album's files sit inside the bubble its grid sizes.
      if !albumFiles.isEmpty, let photoSize {
        documentAvailableWidth = max(1, photoSize.width + 2 * mediaInset - bubbleContentHorizontalInset * 2)
      }
      documentWidth = min(documentAvailableWidth, baseWidth)
    }

    // Calculate attachments width first if we have attachments
    var attachmentsWidth: CGFloat?
    if hasAttachments {
      var attachmentAvailableWidth = hasURLPreviewAttachment
        ? max(1, parentAvailableWidth - (bubbleContentHorizontalInset * 2))
        : parentAvailableWidth
      // Under a single photo or video they stay within the media's max width.
      if let singleMediaMaxWidth {
        attachmentAvailableWidth = min(
          attachmentAvailableWidth,
          max(1, singleMediaMaxWidth + 2 * mediaInset - bubbleContentHorizontalInset * 2)
        )
      }
      attachmentsWidth = attachmentGroupWidth(
        parentAvailableWidth: attachmentAvailableWidth,
        style: .bubble
      )
    }

    // What's the available width for the text
    var availableWidth = min(parentAvailableWidth, photoSize?.width ?? videoSize?.width ?? parentAvailableWidth)

    if let photoSize {
      // if we have photo, min available width is the photo width
      availableWidth = max(availableWidth, photoSize.width)
    } else if let videoSize {
      availableWidth = max(availableWidth, videoSize.width)
    }

    // When we have media that constrains the width, we need to account for bubble padding
    // to ensure text doesn't overflow the bubble bounds
    if hasMedia, let photoSize {
      // Media constrain the caption: to their max width when single, else to their own width.
      availableWidth = max(photoSize.width, singleMediaMaxWidth ?? 0) + 2 * mediaInset
        - (bubbleContentHorizontalInset * 2)
    } else if hasMedia, let videoSize {
      availableWidth = max(videoSize.width, singleMediaMaxWidth ?? 0) + 2 * mediaInset
        - (bubbleContentHorizontalInset * 2)
    } else if hasDocument {
      // Documents don't restrict text width like photos - text can use full parent width
      availableWidth = parentAvailableWidth - (bubbleContentHorizontalInset * 2)
    } else if hasBubbleColor {
      // The available width is the whole bubble, including its internal padding.
      availableWidth = max(1, parentAvailableWidth - (bubbleContentHorizontalInset * 2))
    }

    #if DEBUG
    log.trace("availableWidth \(availableWidth) for text \(text)")
    #endif

    if message.translationText == nil,
       text.utf8.elementsEqual((message.message.text ?? "").utf8),
       let blockContentPayload = message.message.blockContentPayload
    {
      let richContentInset = hasBubbleColor ? bubbleContentHorizontalInset : 0
      let richViewportWidth = max(1, availableWidth + richContentInset * 2)
      richBlockPlan = RichBlockLayoutPlanner.shared.plan(
        content: blockContentPayload.content,
        contentCacheSignature: blockContentPayload.cacheSignature,
        contentByteCount: blockContentPayload.byteCount,
        attributedText: attributedString,
        availableWidth: richViewportWidth,
        contentHorizontalInset: richContentInset,
        baseFontSize: fontSize,
        primaryColor: primaryColor(for: .bubble, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle),
        secondaryColor: secondaryColor(for: .bubble, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle),
        inlineMathAttachmentsEnabled: AppSettings.shared.richTextInlineMathEnabled,
        disclosureOverrides: RichBlockLocalStateStore.shared.disclosureOverrides(for: message.message),
        widgetLayout: MessageWidgetHeights.shared.layout(for: message.message),
        actions: message.message.actions
      )
      // streaming: a streaming rich body is planned at what it has revealed, a line or a block at a time.
      if let plan = richBlockPlan, let revealed = MessageStreamPacer.shared.plannedLength(for: message.id) {
        richBlockPlan = plan.revealing(revealed, attributedText: attributedString, baseFontSize: fontSize) ?? plan
      }
      if let richBlockPlan {
        if !richBlockPlan.claimedActionIDs.isEmpty {
          renderableActionRows = BlockInlineActions.renderableRows(
            for: message.message,
            drawnInside: richBlockPlan.claimedActionIDs
          )
          hasActionRows = !renderableActionRows.isEmpty
        }
        textSize = richBlockPlan.size
        isSingleLine = false
      }
    }

    let cacheKey_ = cacheKey(
      for: message,
      width: availableWidth,
      props: props,
      actionRows: renderableActionRows
    )
    if richBlockPlan == nil, let cachedTextSize = textHeightCache.object(forKey: cacheKey_)?.sizeValue {
      textSize = cachedTextSize
      #if DEBUG
      log.trace("text size cache hit \(message.message.messageId)")
      #endif

      if hasText, abs(cachedTextSize.height - heightForSingleLineText()) < singleLineDiff {
        isSingleLine = true
      }
    } else {
      #if DEBUG
      log.trace("text size cache miss \(message.id)")
      #endif
    }

    // MARK: Calculate text size if caches are missed

    // Shared logic
    if richBlockPlan == nil,
       hasText,
       textSize == nil,
       !emojiMessage,
       let minTextWidth = getTextWidthIfSingleLine(message, availableWidth: availableWidth)
    {
      #if DEBUG
      log.trace("single line cache hit \(message.id)")
      #endif
      isSingleLine = true
      textSize = CGSize(width: minTextWidth, height: heightForSingleLineText())
    } else {
      // remove from single line cache. possibly logic can be improved
      // FIXME: Optimize this line, it's hit too often with the whole text
      minTextWidthForSingleLine.removeObject(forKey: singleLineTextCacheKey(for: message, text: text))
    }

    if hasText, textSize == nil {
      let textSize_ = calculateSizeForAttributedString(attributedString, width: availableWidth, isRtl: props.isRtl, message: message)
      textSize = textSize_

      // Cache as single line if height is equal to single line height
      if hasText, abs(textSize_.height - heightForSingleLineText()) < singleLineDiff {
        isSingleLine = true
        minTextWidthForSingleLine.setObject(
          NSValue(size: textSize_),
          forKey: singleLineTextCacheKey(for: message, text: text)
        )
      }
    }

    // streaming: a streaming message is planned at its revealed lines (the text cache keeps the whole text's size).
    let uncappedTextSize = textSize
    if richBlockPlan == nil, hasText {
      textSize = revealedTextSize(textSize, attributedString, width: availableWidth, isRtl: props.isRtl, message: message)
    }
    let textHeight = textSize?.height ?? 0.0
    let textWidth = textSize?.width ?? 0.0

    // Update document width based on content (if we have a document with text)
    if hasDocument, !hasVoice, hasText, let currentDocumentWidth = documentWidth {
      // Document can expand to fit text content, but has minimum and maximum bounds
      let textWidthWithPadding = textWidth + (bubbleContentHorizontalInset * 2)
      documentWidth = max(currentDocumentWidth, min(maxDocumentWidth, textWidthWithPadding))
    }

    // The Ack pill follows the time on the text's only line, and widens the bubble by this much.
    let acknowledgementInlineWidth = hasAcknowledgement
      ? acknowledgementWidth + acknowledgementTimeSpacing + acknowledgementInset
        - Self.singleLineTimeTrailingSpacing
      : 0

    // Re-evaluate if we are single line based on space left after the text width
    if isSingleLine,
       textWidth > availableWidth - MessageTimeAndState.timeWidth - timeViaPrefixWidth - acknowledgementInlineWidth
    {
      isSingleLine = false
    }

    let textWasSingleLine = isSingleLine
    if timeUnderRightToLeftText {
      isSingleLine = false
    }
    if isSingleLine, hasActionRows {
      isSingleLine = false
    }

    let canShareReactionRowWithTime = hasAcknowledgement && hasReactions && !emojiMessage
      || (textWasSingleLine
        && hasReactions
        && isTextOnly
        && !hasReply
        && !hasForwardHeader
        && !hasActionRows
        && !emojiMessage)

    // Reaction messages use the multiline content flow. A later measured-layout pass can still
    // reclaim the time row when the final reaction line leaves enough trailing space.
    if isSingleLine, hasReactions {
      isSingleLine = false
    }

    // Force multiline mode for documents without caption text
    if isSingleLine, hasDocument, !hasText {
      isSingleLine = false
    }

    if isSingleLine, hasAttachments {
      isSingleLine = false
    }

    if isSingleLine, hasReplyThreadSummary {
      isSingleLine = false
    }

    // MARK: - Layout Plans

    // we prepare our plans and after done with calculations we will use them to calculate the final size
    // some rules:
    // - spacing means outer spacing, so it's additive to the size of the element (it's different from insets)
    // - for content views we add just bottom spacing to all elements, except for the first element in the group which
    // has top as well.
    // - we add left edge spacing to elements stacked together, except for the last element which needs right spacing as
    // well.
    // - we don't set width for most elements, only photo and text that can affact the width of the bubble

    var wrapperPlan = LayoutPlan(size: .zero, spacing: .zero)
    var bubblePlan = LayoutPlan(size: .zero, spacing: .zero)
    var namePlan: LayoutPlan?
    var avatarPlan: LayoutPlan?
    var textPlan: LayoutPlan?
    var photoPlan: LayoutPlan?
    var videoPlan: LayoutPlan?
    var documentPlan: LayoutPlan?
    var forwardHeaderPlan: LayoutPlan?
    var replyPlan: LayoutPlan?
    var replyThreadSummaryPlan: LayoutPlan?
    var reactionsPlan: LayoutPlan?
    var reactionsLastLineWidth: CGFloat = 0
    var actionsRowsPlan: LayoutPlan?
    var reactionItemsPlan: [String: LayoutPlan] = [:]
    var reactionsOutsideBubble = false
    let reactionsOutsideBubbleTopInset: CGFloat = 3.0
    var timePlan: LayoutPlan?
    var attachmentsPlan: LayoutPlan?
    var attachmentItemsPlans: [LayoutPlan] = []

    // MARK: - Name

    if props.firstInGroup, !isOutgoing, !props.isDM {
      let nameHeight = Theme.messageNameLabelHeight
      namePlan = LayoutPlan(
        size: CGSize(width: 0, height: nameHeight),
        spacing: .init(top: 0, left: 5.0, bottom: 0, right: 0)
      )
    }

    // MARK: - Avatar

    if props.lastInGroup, !isOutgoing, !props.isDM {
      avatarPlan = LayoutPlan(
        size: .init(width: Theme.messageAvatarSize, height: Theme.messageAvatarSize),
        spacing: .init(
          top: 0,
          left: Self.bubbleAvatarLeadingInset,
          bottom: 0,
          right: Theme.messageHorizontalStackSpacing
        )
      )
    }

    // MARK: - Text

    if hasText {
      let textHeight = max(textHeight, heightForSingleLineText())
      var textTopSpacing: CGFloat = 0
      var textBottomSpacing: CGFloat = 0
      let textSidePadding = richBlockPlan == nil && hasBubbleColor ? bubbleContentHorizontalInset : 0

      // If just text (an album's files count as above it too)
      if !hasMedia, !hasDocument, !hasReply, !hasForwardHeader {
        textTopSpacing += Theme.messageTextOnlyVerticalInsets
      }

      if isSingleLine {
        textBottomSpacing += Theme.messageTextOnlyVerticalInsets
      } else {
        textBottomSpacing += Theme.messageTextAndTimeSpacing
      }
      if richBlockPlan?.trailingTextLine != nil, hasBubbleColor {
        textBottomSpacing += 3
      }

      // Offset added height to keep bubble height unchanged
      textBottomSpacing -= additionalTextHeight

      textPlan = LayoutPlan(
        size: NSSize(width: ceil(textWidth), height: ceil(textHeight)),
        spacing: NSEdgeInsets(
          top: textTopSpacing,
          left: textSidePadding,
          bottom: textBottomSpacing,
          right: textSidePadding
        )
      )
    }

    // MARK: - Forward Header

    if hasForwardHeader {
      forwardHeaderPlan = LayoutPlan(size: .zero, spacing: .zero)
      forwardHeaderPlan!.size.height = Theme.messageNameLabelHeight
      forwardHeaderPlan!.size.width = 0
      forwardHeaderPlan!.spacing = .init(
        top: ChatTypography.current.scaled(4),
        left: bubbleContentHorizontalInset,
        bottom: 2.0,
        right: bubbleContentHorizontalInset
      )
    }

    // MARK: - Reply

    if hasReply {
      replyPlan = LayoutPlan(size: .zero, spacing: .zero)
      replyPlan!.size.height = Theme.messageReplyHeight
      replyPlan!.size.width = 200
      replyPlan!.spacing = .init(
        top: Theme.messageTextOnlyVerticalInsets,
        left: emojiMessage ? 0 : bubbleContentHorizontalInset,
        bottom: ChatTypography.current.scaled(3),
        right: emojiMessage ? 0 : bubbleContentHorizontalInset
      )
    }

    // MARK: - Photo

    func framedMediaSpacing() -> NSEdgeInsets {
      .init(
        top: forwardHeaderPlan == nil && replyPlan == nil ? mediaInset : 0,
        left: mediaInset,
        bottom: hasText ? Theme.messageTextAndPhotoSpacing : mediaInset,
        right: mediaInset
      )
    }

    if let photoSize {
      photoPlan = LayoutPlan(size: .zero, spacing: .zero)
      photoPlan!.size = photoSize
      photoPlan!.spacing = framedMediaSpacing()
    }

    // MARK: - Video

    if let videoSize {
      videoPlan = LayoutPlan(size: .zero, spacing: .zero)
      videoPlan!.size = videoSize
      videoPlan!.spacing = framedMediaSpacing()
    }

    // MARK: - Document

    if hasDocument, let documentWidth {
      documentPlan = LayoutPlan(size: .zero, spacing: .zero)
      // Use the shared document width calculated above
      let documentHeight = if hasVoice {
        VoiceMessageView.rowHeight
      } else if !albumFiles.isEmpty {
        MessageAlbumFilesView.height(for: albumFiles)
      } else if let documentInfo = message.documentInfo {
        DocumentPresentationPlan.preferredHeight(for: documentInfo)
      } else {
        Theme.documentViewHeight
      }
      documentPlan!.size = CGSize(width: documentWidth, height: documentHeight)

      if hasText {
        // documentPlan!.spacing = .bottom(Theme.messageTextAndPhotoSpacing)
        documentPlan!.spacing = NSEdgeInsets(
          top: 8,
          left: bubbleContentHorizontalInset,
          bottom: hasVoice ? 0 : Theme.messageTextAndPhotoSpacing,
          right: bubbleContentHorizontalInset
        )
      } else {
        documentPlan!.spacing = NSEdgeInsets(
          top: 8,
          left: bubbleContentHorizontalInset,
          bottom: 8,
          right: bubbleContentHorizontalInset
        )
      }
    }

    // MARK: - Attachments

    if hasAttachments, let attachmentsWidth {
      attachmentsPlan = LayoutPlan(size: .zero, spacing: .zero)
      attachmentsPlan!.size = NSSize(width: attachmentsWidth, height: 0)
      attachmentsPlan!.spacing = NSEdgeInsets(
        top: hasURLPreviewAttachment ? Theme.urlPreviewGroupSpacing : Theme.messageTextAndPhotoSpacing,
        left: bubbleContentHorizontalInset,
        bottom: hasURLPreviewAttachment ? Theme.urlPreviewGroupBottomSpacing : 4,
        right: bubbleContentHorizontalInset
      )
    }

    // MARK: - Reply Thread Summary

    if hasReplyThreadSummary {
      let summaryWidth = max(200, min(parentAvailableWidth, 260))
      replyThreadSummaryPlan = LayoutPlan(size: .zero, spacing: .zero)
      replyThreadSummaryPlan!.size.height = replyThreadSummaryHeight(for: props)
      replyThreadSummaryPlan!.size.width = summaryWidth
      replyThreadSummaryPlan!.spacing = .init(
        top: 6.0,
        left: bubbleContentHorizontalInset,
        bottom: 3.0,
        right: bubbleContentHorizontalInset
      )
    }

    // MARK: - Reactions

    if hasReactions {
      reactionsOutsideBubble = !hasText && (photoPlan != nil || videoPlan != nil)
      let defaultReactionHorizontalInset: CGFloat = 8.0
      let reactionLeadingInset = richBlockPlan == nil
        ? (textPlan?.spacing.left ?? defaultReactionHorizontalInset)
        : bubbleContentHorizontalInset
      let reactionTrailingInset = richBlockPlan == nil
        ? (textPlan?.spacing.right ?? defaultReactionHorizontalInset)
        : bubbleContentHorizontalInset
      let reactionsInsets: NSEdgeInsets = if reactionsOutsideBubble {
        .zero
      } else if emojiMessage {
        NSEdgeInsets(
          top: 2.0,
          left: reactionLeadingInset,
          bottom: 6.0,
          right: reactionTrailingInset
        )
      } else {
        NSEdgeInsets(
          top: 5.0,
          left: reactionLeadingInset,
          bottom: 0.0,
          right: reactionTrailingInset
        )
      }
      reactionsPlan = LayoutPlan(
        size: .zero,
        spacing: reactionsInsets
      )

      let reactionsSpacing = 6.0
      let sharesRowWithAcknowledgement = hasAcknowledgement && !emojiMessage
      let acknowledgementClusterWidth = sharesRowWithAcknowledgement
        ? timeWidth + acknowledgementTimeSpacing + acknowledgementWidth
          + acknowledgementInset
        : 0
      let reactionLineWidth = max(
        1,
        availableWidth - acknowledgementClusterWidth - (sharesRowWithAcknowledgement ? reactionsSpacing : 0)
      )
      let reactionSpacing = NSEdgeInsets(
        top: reactionsSpacing,
        left: 0,
        bottom: reactionsSpacing,
        right: reactionsSpacing
      )

      // line index of reactions row
      var reactionsCurrentLine = 0
      var currentLineWidth: CGFloat = 0

      let sortedReactions = ReactionChipOrdering.sortForLayout(message.groupedReactions)

      // layout each reaction item
      for reaction in sortedReactions {
        let emoji = reaction.emoji
        let reactionSize = ReactionChipMetrics.size(group: reaction)

        // Check if we need to move to next line
        if currentLineWidth + reactionSize.width + reactionsSpacing > reactionLineWidth {
          // go to next line
          reactionsCurrentLine += 1
          currentLineWidth = 0
        }

        // Calculate absolute position in grid based on final line position
        let spacing = NSEdgeInsets(
          top: CGFloat(reactionsCurrentLine) * (reactionSize.height + reactionsSpacing), // Row offset
          left: currentLineWidth, // Column offset
          bottom: 0,
          right: 0
        )

        let reactionPlan = LayoutPlan(
          size: reactionSize,
          spacing: spacing
        )
        reactionItemsPlan[emoji] = reactionPlan

        // Add this reaction to current line
        currentLineWidth += reactionSize.width + reactionsSpacing

        // Update reactions container size
        let lineWidth = reactionsOutsideBubble || emojiMessage
          ? max(0, currentLineWidth - reactionsSpacing)
          : currentLineWidth
        reactionsPlan!.size.width = max(reactionsPlan!.size.width, lineWidth)
        reactionsPlan!.size.height = CGFloat(reactionsCurrentLine + 1) * (reactionSize.height + reactionsSpacing)
      }

      reactionsLastLineWidth = max(0, currentLineWidth - reactionsSpacing)
    }

    // MARK: - Time Size

    timePlan = LayoutPlan(size: .zero, spacing: .zero)
    timePlan!.size = CGSize(
      width: timeWidth,
      height: Theme.messageTimeHeight
    )

    if isSingleLine {
      timePlan!.spacing = .init(
        top: 0,
        left: 0,
        bottom: Self.timeBottomSpacing,
        right: Self.singleLineTimeTrailingSpacing
      )
    } else {
      timePlan!.spacing = .init(
        top: 1.0,
        left: 0.0,
        bottom: Self.timeBottomSpacing,
        right: ChatTypography.current.scaled(6)
      )
    }
    if timeUnderRightToLeftText {
      // The time is centered in its slot; what shows of it keeps the text's room on both sides.
      let room = bubbleContentHorizontalInset - MessageTimeAndState.trailingSlack(for: message.message.date)
      timePlan!.spacing.left = room
      timePlan!.spacing.right = room
    }
    if hasAcknowledgement {
      timePlan!.spacing.right = acknowledgementWidth
        + acknowledgementTimeSpacing
        + acknowledgementInset
    }
    if emojiMessage {
      // A pill of its own, as tall as the Ack's.
      timePlan!.size.height = MessageAcknowledgementView.height
      // More than three are small and fill their line; larger ones have room under them already.
      if emojiInfo.count > 3 { timePlan!.spacing.top = 4 }
      timePlan!.spacing.right = hasAcknowledgement ? acknowledgementWidth + acknowledgementTimeSpacing : 0
    }

    // A see-through photo keeps its own width; the reply or "Forwarded" line above it still gets room to read.
    if !hasBubbleColor, props.album == nil, hasReply || hasForwardHeader, let photo = photoPlan {
      let minWidth = min(Self.captionedMediaMinWidth, parentAvailableWidth)
      let spare = minWidth - photo.size.width - photo.spacing.horizontalTotal
      if spare > 0, isOutgoing {
        photoPlan!.spacing.left += spare
      } else if spare > 0 {
        photoPlan!.spacing.right += spare
        // The time stays on the photo.
        let timeEnd = timePlan!.size.width + timePlan!.spacing.horizontalTotal
        if !hasAcknowledgement { timePlan!.spacing.right += min(spare, max(0, minWidth - timeEnd)) }
      }
    }

    // modify isSingleLine to be false if we have media and text won't fit in a single line with time
    if isSingleLine, let textPlan, (photoPlan != nil || videoPlan != nil) {
      let textWidth = textPlan.size.width + textPlan.spacing.horizontalTotal
      let timeWidth = timePlan!.size.width + timePlan!.spacing.horizontalTotal
      let totalWidth = textWidth + timeWidth

      let mediaWidth = max(photoPlan?.size.width ?? videoPlan?.size.width ?? 0, singleMediaMaxWidth ?? 0)
        + 2 * mediaInset
      if totalWidth > mediaWidth {
        isSingleLine = false
      }
    }

    let reactionTimeSpacing: CGFloat = 6.0
    var sharedReactionTimeWidth: CGFloat?
    if
      canShareReactionRowWithTime,
      let reactionsPlan,
      let timePlan,
      !reactionsOutsideBubble {
      sharedReactionTimeWidth = reactionsPlan.spacing.left +
        reactionsLastLineWidth +
        reactionTimeSpacing +
        timePlan.size.width +
        timePlan.spacing.right
    }
    let maxBubbleWidth = richBlockPlan?.size.width
      ?? (availableWidth + (textPlan?.spacing.horizontalTotal ?? 0))
    let timeSharesReactionRow = hasAcknowledgement && hasReactions && !reactionsOutsideBubble && !emojiMessage
      ? true
      : (sharedReactionTimeWidth.map { $0 <= maxBubbleWidth } ?? false)
    let timeSharesRichFooter: Bool = if let trailing = richBlockPlan?.trailingTextLine,
      let timePlan,
      !trailing.isRTL,
      !hasReactions,
      !hasAttachments,
      !hasReplyThreadSummary
    {
      trailing.usedWidth + 6 + timePlan.size.width + timePlan.spacing.right
        <= (richBlockPlan?.size.width ?? availableWidth)
    } else {
      false
    }

    // MARK: - Bubble

    var bubbleWidth: CGFloat = 0
    var bubbleHeight: CGFloat = 0

    if let textPlan {
      bubbleHeight += textPlan.size.height
      bubbleHeight += textPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, textPlan.size.width + textPlan.spacing.horizontalTotal)

      // The "Forwarded" line asks for no width of its own, so it keeps the room it had with the time beside the text.
      if timeUnderRightToLeftText, textWasSingleLine, hasForwardHeader {
        bubbleWidth = max(bubbleWidth, textPlan.size.width + textPlan.spacing.horizontalTotal + timeWidth)
      }
      if isSingleLine, let timePlan {
        bubbleWidth = max(
          bubbleWidth,
          textPlan.size.width + textPlan.spacing.horizontalTotal + timePlan.size.width + acknowledgementInlineWidth
        )
      }
    }
    if let forwardHeaderPlan {
      bubbleHeight += forwardHeaderPlan.size.height
      bubbleHeight += forwardHeaderPlan.spacing.bottom
      bubbleWidth = max(
        bubbleWidth,
        forwardHeaderPlan.size.width + forwardHeaderPlan.spacing.horizontalTotal
      )
    }
    if let replyPlan {
      bubbleHeight += replyPlan.size.height
      bubbleHeight += replyPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, replyPlan.size.width + replyPlan.spacing.horizontalTotal)
    }
    if let photoPlan {
      bubbleHeight += photoPlan.spacing.top + photoPlan.size.height + photoPlan.spacing.bottom
      bubbleWidth = photoPlan.size.width + photoPlan.spacing.left + photoPlan.spacing.right
    }
    if let videoPlan {
      bubbleHeight += videoPlan.spacing.top + videoPlan.size.height + videoPlan.spacing.bottom
      bubbleWidth = videoPlan.size.width + videoPlan.spacing.left + videoPlan.spacing.right
    }
    // A single photo or video's caption may be wider than the media (`singleMediaMaxWidth`).
    if singleMediaMaxWidth != nil, let textPlan {
      bubbleWidth = max(bubbleWidth, textPlan.size.width + textPlan.spacing.horizontalTotal)
      if isSingleLine, let timePlan {
        bubbleWidth = max(
          bubbleWidth,
          textPlan.size.width + textPlan.spacing.horizontalTotal + timePlan.size.width + acknowledgementInlineWidth
        )
      }
    }
    if let documentPlan {
      bubbleHeight += documentPlan.size.height
      bubbleHeight += documentPlan.spacing.bottom
      // Under a reply, the "Forwarded" line or an album's grid, the gap above the files counts too.
      if replyPlan != nil || forwardHeaderPlan != nil || photoPlan != nil || videoPlan != nil {
        bubbleHeight += documentPlan.spacing.top
      }
      bubbleWidth = max(bubbleWidth, documentPlan.size.width + documentPlan.spacing.horizontalTotal)
    }
    if let replyThreadSummaryPlan {
      bubbleHeight += replyThreadSummaryPlan.spacing.top
      bubbleHeight += replyThreadSummaryPlan.size.height
      bubbleHeight += replyThreadSummaryPlan.spacing.bottom
      bubbleWidth = max(
        bubbleWidth,
        replyThreadSummaryPlan.size.width + replyThreadSummaryPlan.spacing.horizontalTotal
      )
    }
    if let reactionsPlan {
      if !reactionsOutsideBubble {
        bubbleHeight += reactionsPlan.spacing.top
        bubbleHeight += reactionsPlan.size.height
        bubbleHeight += reactionsPlan.spacing.bottom
        bubbleWidth = max(bubbleWidth, reactionsPlan.size.width + reactionsPlan.spacing.horizontalTotal)
      }
    }
    if let timePlan {
      if !isSingleLine, hasText, !timeSharesReactionRow, !timeSharesRichFooter {
        bubbleHeight += timePlan.size.height
        bubbleHeight += timePlan.spacing.verticalTotal // ??? probably too much
      }
      if !isSingleLine, hasDocument, !hasText {
        bubbleHeight += timePlan.size.height
      }
      // ensure we have enough width for the time when multiline
      bubbleWidth = max(bubbleWidth, timePlan.size.width + timePlan.spacing.horizontalTotal)
    }
    if timeSharesReactionRow, let sharedReactionTimeWidth {
      bubbleWidth = max(bubbleWidth, sharedReactionTimeWidth)
    }

    // URL previews and voice are flexible bubble content. Resolve every fixed width first,
    // then plan each flexible child once at the final inner width.
    if let attachmentsPlan, hasURLPreviewAttachment {
      bubbleWidth = max(
        bubbleWidth,
        attachmentsPlan.size.width + attachmentsPlan.spacing.horizontalTotal
      )
    }

    if hasVoice, var resolvedDocumentPlan = documentPlan {
      resolvedDocumentPlan.size.width = max(
        1,
        bubbleWidth - resolvedDocumentPlan.spacing.horizontalTotal
      )
      documentPlan = resolvedDocumentPlan
    }

    if var resolvedAttachmentsPlan = attachmentsPlan, let attachmentsWidth {
      let resolvedAttachmentsWidth = hasURLPreviewAttachment
        ? max(1, bubbleWidth - resolvedAttachmentsPlan.spacing.horizontalTotal)
        : attachmentsWidth
      resolvedAttachmentsPlan.size = NSSize(width: resolvedAttachmentsWidth, height: 0)

      attachmentItemsPlans = renderableAttachments.enumerated().map { index, attachment in
        var attachmentPlan = LayoutPlan(size: .zero, spacing: .zero)
        let isLastAttachment = index == renderableAttachments.count - 1

        if attachment.externalTask != nil {
          // TODO: Make external-task cards flexible only when their fixed-height presentation
          // contract is reviewed with its view; stretching them here would broaden this sizing fix.
          attachmentPlan.size = NSSize(width: attachmentsWidth, height: Theme.externalTaskViewHeight)
        } else if attachment.urlPreview != nil {
          let urlPreviewPlan = URLPreviewAttachmentLayout.plan(
            for: attachment,
            width: resolvedAttachmentsWidth
          )
          attachmentPlan.size = urlPreviewPlan.size
          attachmentPlan.urlPreview = urlPreviewPlan
        }

        attachmentPlan.spacing = .bottom(isLastAttachment ? 0 : Theme.messageAttachmentsSpacing)
        resolvedAttachmentsPlan.size.height += attachmentPlan.size.height + attachmentPlan.spacing.bottom
        return attachmentPlan
      }

      attachmentsPlan = resolvedAttachmentsPlan
      bubbleHeight += resolvedAttachmentsPlan.size.height
      bubbleHeight += resolvedAttachmentsPlan.spacing.top
      bubbleHeight += resolvedAttachmentsPlan.spacing.bottom
      bubbleWidth = max(
        bubbleWidth,
        resolvedAttachmentsPlan.size.width + resolvedAttachmentsPlan.spacing.horizontalTotal
      )
    }

    // The single photo or video spans the bubble its caption, link preview, reactions or thread summary made.
    if let singleMediaMaxWidth, let singleMediaAspect {
      func widenedMediaPlan(_ plan: LayoutPlan) -> LayoutPlan {
        let width = bubbleWidth - plan.spacing.left - plan.spacing.right
        guard width > plan.size.width else { return plan }
        let height = max(plan.size.height, min(singleMediaMaxWidth, ceil(width / singleMediaAspect)))
        bubbleHeight += height - plan.size.height
        var widened = plan
        widened.size = CGSize(width: width, height: height)
        return widened
      }
      if let plan = photoPlan {
        photoPlan = widenedMediaPlan(plan)
      } else if let plan = videoPlan {
        videoPlan = widenedMediaPlan(plan)
      }
    }

    // Large emoji, their reactions, their time and a reply over them each stand on the message's side.
    if emojiMessage, let emojiWidth = textPlan?.size.width, let time = timePlan {
      if isOutgoing {
        textPlan?.spacing.left = bubbleWidth - emojiWidth
        if let width = reactionsPlan?.size.width { reactionsPlan?.spacing.left = bubbleWidth - width }
      }
      // A reply keeps its width over a wider row of reactions.
      if let width = replyPlan?.size.width {
        if isOutgoing { replyPlan?.spacing.left = bubbleWidth - width } else { replyPlan?.spacing.right = bubbleWidth - width }
      }
      // The time counts from the bubble's end, or from its right edge once an Ack follows it.
      let isMirrored = NSApplication.shared.userInterfaceLayoutDirection == .rightToLeft
      let isAtEnd = isOutgoing != (hasAcknowledgement && isMirrored)
      let pastTime = isAtEnd ? 0 : bubbleWidth - time.size.width - time.spacing.right
      acknowledgementInset = pastTime
      timePlan?.spacing.right += pastTime
    }

    if hasActionRows {
      let height = MessageActionRowsView.height(
        rows: renderableActionRows,
        baseRowHeight: Self.bubbleMessageActionRowHeight
      )
      let minWidth = minimumActionRowsWidth(
        for: renderableActionRows,
        parentAvailableWidth: parentAvailableWidth
      )
      actionsRowsPlan = LayoutPlan(
        size: CGSize(width: max(bubbleWidth, minWidth), height: height),
        spacing: NSEdgeInsets(top: 4, left: 0, bottom: 0, right: 0)
      )
    }

    // Text narrower than its bubble still starts at the right.
    if timeUnderRightToLeftText, let text = textPlan {
      textPlan?.spacing.left = max(text.spacing.left, bubbleWidth - text.spacing.right - text.size.width)
    }

    bubblePlan.size = CGSize(width: bubbleWidth, height: bubbleHeight)
    bubblePlan.spacing = .zero

    // MARK: - Wrapper

    var wrapperWidth: CGFloat = bubblePlan.size.width
    var wrapperHeight: CGFloat = bubblePlan.size.height
    var wrapperTopSpacing: CGFloat = 0

    if let namePlan {
      wrapperHeight += namePlan.size.height
      wrapperHeight += namePlan.spacing.verticalTotal
    }
    if props.firstInGroup {
      /// Remove extra bubble spacing for now
      wrapperTopSpacing = Theme.messageGroupSpacing
    }
    if let avatarPlan {
      wrapperWidth += avatarPlan.size.width
      wrapperWidth += avatarPlan.spacing.horizontalTotal
    }

    wrapperHeight += bubblePlan.spacing.top
    wrapperHeight += bubblePlan.spacing.bottom

    if let actionsRowsPlan {
      wrapperHeight += actionsRowsPlan.spacing.top
      wrapperHeight += actionsRowsPlan.size.height
      wrapperHeight += actionsRowsPlan.spacing.bottom
      let avatarWidth = (avatarPlan?.size.width ?? 0) + (avatarPlan?.spacing.horizontalTotal ?? 0)
      wrapperWidth = max(wrapperWidth, avatarWidth + actionsRowsPlan.size.width)
    }

    if reactionsOutsideBubble, let reactionsPlan {
      wrapperHeight += reactionsOutsideBubbleTopInset
      wrapperHeight += reactionsPlan.size.height
      wrapperHeight += reactionsPlan.spacing.bottom
      let avatarWidth = (avatarPlan?.size.width ?? 0) + (avatarPlan?.spacing.horizontalTotal ?? 0)
      wrapperWidth = max(
        wrapperWidth,
        avatarWidth + reactionsPlan.size.width + reactionsPlan.spacing.horizontalTotal
      )
      if hasAcknowledgement, let timePlan {
        wrapperWidth = max(
          wrapperWidth,
          avatarWidth
            + reactionsPlan.size.width
            + reactionTimeSpacing
            + timePlan.size.width
            + timePlan.spacing.right
        )
      }
    }

    wrapperPlan.size = CGSize(width: wrapperWidth, height: wrapperHeight)
    wrapperPlan.spacing = .init(
      top: wrapperTopSpacing + Theme.messageBubbleOuterTopPadding,
      left: 0,
      bottom: Theme.messageOuterVerticalPadding,
      right: 0
    )

    // MARK: - Finalize Layout Plan

    var plan = LayoutPlans(
      wrapper: wrapperPlan,
      name: namePlan,
      avatar: avatarPlan,
      bubble: bubblePlan,
      text: textPlan,
      richBlockContent: richBlockPlan,
      photo: photoPlan,
      albumAvailableWidth: albumAvailableWidth,
      video: videoPlan,
      document: documentPlan,
      attachmentItems: attachmentItemsPlans,
      attachments: attachmentsPlan,
      forwardHeader: forwardHeaderPlan,
      reply: replyPlan,
      replyThreadSummary: replyThreadSummaryPlan,
      reactions: reactionsPlan,
      actionsRows: actionsRowsPlan,
      reactionItems: reactionItemsPlan,
      reactionsOutsideBubble: reactionsOutsideBubble,
      reactionsOutsideBubbleTopInset: reactionsOutsideBubble ? reactionsOutsideBubbleTopInset : 0,
      timeInContentFlow: true,
      hasAcknowledgement: hasAcknowledgement,
      time: timePlan,
      singleLine: isSingleLine,
      emojiMessage: emojiMessage,
      fontSize: fontSize,
      hasBubbleColor: hasBubbleColor
    )

    plan.acknowledgementInset = acknowledgementInset

    // final pass
    plan.bubble.size.height += plan.topMostContentTopSpacing
    plan.wrapper.size.height += plan.topMostContentTopSpacing
    if var avatar = plan.avatar {
      let bubbleTop = (plan.name?.size.height ?? 0) + (plan.name?.spacing.verticalTotal ?? 0)
      avatar.spacing.top = bubbleTop + max(0, plan.bubble.size.height - avatar.size.height)
      plan.avatar = avatar
      plan.wrapper.size.height = max(plan.wrapper.size.height, avatar.spacing.top + avatar.size.height)
    }

    // Fitting width
    let size = NSSize(width: plan.totalWidth, height: plan.totalHeight)

    if richBlockPlan == nil, let textSize = uncappedTextSize {
      textHeightCache.setObject(NSValue(size: textSize), forKey: cacheKey_)
    }
    lastHeightForRow.setObject(NSValue(size: size), forKey: NSString(string: "\(message.id)"))

    return (size, textSize ?? NSSize.zero, photoSize, plan)
  }

  private func calculateMinimalSizeInternal(
    for message: FullMessage,
    with props: MessageViewInputProps,
    tableWidth width: CGFloat
  ) -> (NSSize, NSSize, NSSize?, LayoutPlans) {
    syncTypography()
    let typography = ChatTypography.current
    let hasText = message.message.hasText
    let text = message.displayText ?? emptyFallback
    let entities = message.translationEntities ?? message.message.entities
    // An album (`props.album`) is laid out as one photo the size of its grid, and its files as
    // one document the height of their rows.
    let hasMedia = message.hasMedia || props.album?.hasMedia == true
    var albumAvailableWidth: CGFloat?
    let hasVoice = message.message.hasVoice
    let albumFiles = props.album?.fileItems ?? []
    let hasDocument = message.documentInfo != nil || hasVoice || !albumFiles.isEmpty
    let hasReply = message.message.repliedToMessageId != nil
    let hasForwardHeader = message.message.hasForwardHeader
    let hasReactions = message.reactions.count > 0
    let renderableAttachments = message.attachments.filter(\.isRenderableAttachment)
    let hasAttachments = !renderableAttachments.isEmpty
    let hasReplyThreadSummary = props.interactionMode != .threadAnchor && message.message.hasReplyThreadSummary
    var renderableActionRows = actionRows(for: message)
    var hasActionRows = !renderableActionRows.isEmpty
    let hasAcknowledgement = props.interactionMode != .threadAnchor
      && !message.acknowledgementActors.isEmpty
      && !message.message.isServiceMessage
    let isOutgoing = message.message.out == true
    let acknowledgementWidth = hasAcknowledgement ? message.acknowledgementPillWidth : 0
    var textSize: CGSize?
    var richBlockPlan: RichBlockLayoutPlan?
    var photoSize: CGSize?
    var videoSize: CGSize?

    let isTextOnly = hasText && !hasMedia && !hasDocument && !hasAttachments && !hasReplyThreadSummary
    let canUseEmojiTextSizing = hasText && !hasMedia && !hasDocument && !hasAttachments && !hasForwardHeader
    let emojiInfo: (count: Int, isAllEmojis: Bool) = canUseEmojiTextSizing && text.isAllEmojis
      ? text.emojiInfo : (0, false)
    let emojiMessage =
      !hasForwardHeader && !hasReplyThreadSummary && isTextOnly &&
      emojiInfo.isAllEmojis && emojiInfo.count > 0
    let isSingleLine = false

    // Font size
    let fontSize = Self.minimalTextFontSize(for: emojiInfo)
    let usesOutgoingBubbleStyle = false
    let richTextStyleKey = richTextStyleKey(for: .minimal, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle)

    let attributedString: NSAttributedString
    if let cached = CacheAttrs.shared.get(message: message, renderStyle: .minimal, styleKey: richTextStyleKey) {
      attributedString = cached
    } else {
      let processed = MessageTextTypography.attributedText(
        text: text,
        entities: entities,
        fontSize: fontSize,
        palette: richTextPalette(for: .minimal, usesOutgoingBubbleStyle: usesOutgoingBubbleStyle)
      )
      CacheAttrs.shared.set(message: message, renderStyle: .minimal, styleKey: richTextStyleKey, value: processed)
      attributedString = processed
    }

    // Every outgoing block (text, photos, albums, files) stops short of the trailing edge, where the send
    // status ticks: the clock never covers content, and nothing reflows when it shows or goes.
    let parentAvailableWidth = isOutgoing
      ? max(1, min(
        getAvailableWidth(tableWidth: width, style: .minimal),
        uncappedAvailableWidth(tableWidth: width, style: .minimal) - Self.minimalSendStatusReserve
      ))
      : getAvailableWidth(tableWidth: width, style: .minimal)
    // Right-to-left text starts at the trailing edge and ends at the leading one, so when it opens the message the
    // send status and its room go there. Under a photo, a reply or a file the status is beside that instead.
    let textStartsAtTrailing = props.isRtl && !Self.isInterfaceRightToLeft
    let sendStatusAtLeading = isOutgoing && textStartsAtTrailing
      && !hasMedia && !hasDocument && !hasReply && !hasForwardHeader
    let textLeadingInset = sendStatusAtLeading ? Self.minimalSendStatusReserve : 0
    let textAvailableWidth = max(1, textStartsAtTrailing
      ? getAvailableWidth(tableWidth: width, style: .minimal) - textLeadingInset
      : parentAvailableWidth)
    // A reply or "Forwarded" line spans the bubble, which such text can make wider than their own room.
    let headerTrailingInset = textStartsAtTrailing && !sendStatusAtLeading
      ? max(0, textAvailableWidth - parentAvailableWidth)
      : 0
    var documentWidth: CGFloat?
    var attachmentsWidth: CGFloat?

    if message.translationText == nil,
       text.utf8.elementsEqual((message.message.text ?? "").utf8),
       let blockContentPayload = message.message.blockContentPayload
    {
      richBlockPlan = RichBlockLayoutPlanner.shared.plan(
        content: blockContentPayload.content,
        contentCacheSignature: blockContentPayload.cacheSignature,
        contentByteCount: blockContentPayload.byteCount,
        attributedText: attributedString,
        availableWidth: textAvailableWidth,
        baseFontSize: fontSize,
        primaryColor: primaryColor(for: .minimal, usesOutgoingBubbleStyle: false),
        secondaryColor: secondaryColor(for: .minimal, usesOutgoingBubbleStyle: false),
        inlineMathAttachmentsEnabled: AppSettings.shared.richTextInlineMathEnabled,
        disclosureOverrides: RichBlockLocalStateStore.shared.disclosureOverrides(for: message.message),
        widgetLayout: MessageWidgetHeights.shared.layout(for: message.message),
        // The text view spans the column for right-to-left messages; the plan
        // matches so their prose sits at the trailing edge, not in a block on the left.
        fillsAvailableWidth: props.isRtl,
        actions: message.message.actions
      )
      // streaming: a streaming rich body is planned at what it has revealed, a line or a block at a time.
      if let plan = richBlockPlan, let revealed = MessageStreamPacer.shared.plannedLength(for: message.id) {
        richBlockPlan = plan.revealing(revealed, attributedText: attributedString, baseFontSize: fontSize) ?? plan
      }
      if let richBlockPlan {
        if !richBlockPlan.claimedActionIDs.isEmpty {
          renderableActionRows = BlockInlineActions.renderableRows(
            for: message.message,
            drawnInside: richBlockPlan.claimedActionIDs
          )
          hasActionRows = !renderableActionRows.isEmpty
        }
        textSize = richBlockPlan.size
      }
    }

    if hasMedia {
      var mediaIntrinsicWidth: CGFloat = 0
      var mediaIntrinsicHeight: CGFloat = 0

      if let sticker = message.message.sticker {
        mediaIntrinsicWidth = CGFloat(sticker.w)
        mediaIntrinsicHeight = CGFloat(sticker.h)
      } else if let file = message.file {
        mediaIntrinsicWidth = ceil(CGFloat(file.width ?? 0))
        mediaIntrinsicHeight = ceil(CGFloat(file.height ?? 0))
      } else if let photoInfo = message.photoInfo {
        let photo = photoInfo.bestPhotoSize()
        mediaIntrinsicWidth = ceil(CGFloat(photo?.width ?? 0))
        mediaIntrinsicHeight = ceil(CGFloat(photo?.height ?? 0))
      } else if let videoInfo = message.videoInfo {
        mediaIntrinsicWidth = ceil(CGFloat(videoInfo.video.width ?? 0))
        mediaIntrinsicHeight = ceil(CGFloat(videoInfo.video.height ?? 0))

        if (mediaIntrinsicWidth == 0 || mediaIntrinsicHeight == 0),
           let thumb = videoInfo.thumbnail?.bestPhotoSize()
        {
          mediaIntrinsicWidth = ceil(CGFloat(thumb.width ?? 0))
          mediaIntrinsicHeight = ceil(CGFloat(thumb.height ?? 0))
        }
      }

      if let album = props.album {
        // Islands may run wider than one photo: the whole line, wrapping into a second.
        albumAvailableWidth = parentAvailableWidth
        photoSize = MessageAlbumGridView.mosaic(for: album, availableWidth: parentAvailableWidth, style: .islands).size
      } else if message.message.isSticker == true {
        photoSize = calculatePhotoSize(
          width: mediaIntrinsicWidth,
          height: mediaIntrinsicHeight,
          parentAvailableWidth: parentAvailableWidth,
          hasCaption: hasText,
          style: .minimal,
          maxSide: Self.stickerMaxSide(message.message)
        )
      } else if message.file?.fileType == .photo || message.photoInfo != nil {
        photoSize = calculatePhotoSize(
          width: mediaIntrinsicWidth,
          height: mediaIntrinsicHeight,
          parentAvailableWidth: parentAvailableWidth,
          hasCaption: hasText,
          style: .minimal,
          maxSide: Self.minimalMediaMaxWidth,
          maxHeight: Self.minimalMediaMaxHeight
        )
      } else if message.videoInfo != nil {
        videoSize = calculatePhotoSize(
          width: mediaIntrinsicWidth,
          height: mediaIntrinsicHeight,
          parentAvailableWidth: parentAvailableWidth,
          hasCaption: hasText,
          style: .minimal,
          maxSide: Self.minimalMediaMaxWidth,
          maxHeight: Self.minimalMediaMaxHeight
        )
      }
    }

    if hasDocument {
      if hasVoice {
        documentWidth = min(
          parentAvailableWidth,
          VoiceMessageView.preferredWidth(duration: message.message.voiceContent?.duration ?? 0)
        )
      } else if !albumFiles.isEmpty {
        documentWidth = min(
          parentAvailableWidth,
          min(Self.minimalDocumentMaxWidth, MessageAlbumFilesView.preferredWidth(for: albumFiles))
        )
      } else if let documentInfo = message.documentInfo {
        documentWidth = min(
          parentAvailableWidth,
          min(Self.minimalDocumentMaxWidth, DocumentPresentationPlan.preferredWidth(for: documentInfo))
        )
      } else {
        documentWidth = min(parentAvailableWidth, Theme.documentViewWidth)
      }
    }

    if hasAttachments {
      attachmentsWidth = attachmentGroupWidth(
        parentAvailableWidth: parentAvailableWidth,
        style: .minimal
      )
    }

    let cacheKey_ = cacheKey(
      for: message,
      width: textAvailableWidth,
      props: props,
      actionRows: renderableActionRows
    )
    if richBlockPlan == nil, let cachedTextSize = textHeightCache.object(forKey: cacheKey_)?.sizeValue {
      textSize = cachedTextSize
    }

    if richBlockPlan == nil, hasText, text.isEmpty {
      textSize = CGSize(width: 1, height: heightForSingleLineText())
    }

    if hasText, textSize == nil {
      textSize = calculateSizeForAttributedString(attributedString, width: textAvailableWidth, isRtl: props.isRtl, message: message)
    }

    // streaming: a streaming message is planned at its revealed lines (the text cache keeps the whole text's size).
    let uncappedTextSize = textSize
    if richBlockPlan == nil, hasText {
      textSize = revealedTextSize(
        textSize, attributedString, width: textAvailableWidth, isRtl: props.isRtl, message: message
      )
    }
    let measuredTextHeight = textSize?.height ?? 0
    let measuredTextWidth = textSize?.width ?? 0

    var wrapperPlan = LayoutPlan(size: .zero, spacing: .zero)
    var bubblePlan = LayoutPlan(size: .zero, spacing: .zero)
    var namePlan: LayoutPlan?
    var avatarPlan: LayoutPlan?
    var textPlan: LayoutPlan?
    var photoPlan: LayoutPlan?
    var videoPlan: LayoutPlan?
    var documentPlan: LayoutPlan?
    var forwardHeaderPlan: LayoutPlan?
    var replyPlan: LayoutPlan?
    var replyThreadSummaryPlan: LayoutPlan?
    var reactionsPlan: LayoutPlan?
    var actionsRowsPlan: LayoutPlan?
    var reactionItemsPlan: [String: LayoutPlan] = [:]
    let reactionsOutsideBubble = false
    var timePlan: LayoutPlan?
    var attachmentsPlan: LayoutPlan?
    var attachmentItemsPlans: [LayoutPlan] = []

    let shouldShowSenderName = props.firstInGroup
    if shouldShowSenderName {
      namePlan = LayoutPlan(
        size: CGSize(width: 0, height: Self.minimalNameHeight),
        spacing: .init(top: 0, left: 0, bottom: 2, right: 0)
      )
    }

    if props.firstInGroup {
      avatarPlan = LayoutPlan(
        size: .init(width: Self.minimalAvatarSize, height: Self.minimalAvatarSize),
        spacing: .init(
          top: namePlan == nil ? 0 : Self.minimalNameAvatarOffset,
          left: Self.minimalContentLeadingInset,
          bottom: 0,
          right: Theme.messageHorizontalStackSpacing
        )
      )
    }

    // A line of text and nothing else. Reactions and buttons come and go, so they leave it a one-line message.
    var isOneLine = false
    // What the text's height adds under its last line.
    var textTrailingSpace: CGFloat = 0

    if hasText {
      let textHeight = max(measuredTextHeight, heightForSingleLineText())
      let textWidth: CGFloat = if props.isRtl {
        textAvailableWidth
      } else {
        max(ceil(measuredTextWidth), Self.minimalMinTextWidth)
      }
      let isPlainTextOnly = !hasMedia && !hasReply && !hasForwardHeader && !hasDocument && !hasAttachments &&
        !hasReplyThreadSummary
      isOneLine = isPlainTextOnly && abs(textHeight - heightForSingleLineText()) < singleLineDiff
      textTrailingSpace = richBlockPlan.map { ceil(textHeight) - ceil($0.size.height) } ?? additionalTextHeight
      // To what follows the text inside the message.
      let textBottomSpacing: CGFloat = if isPlainTextOnly {
        isOneLine ? typography.scaled(2) : 0
      } else {
        hasReactions || hasAttachments ? 3 : 1
      }

      textPlan = LayoutPlan(
        size: NSSize(width: textWidth, height: ceil(textHeight)),
        spacing: NSEdgeInsets(
          top: 0,
          left: textLeadingInset,
          bottom: textBottomSpacing,
          right: 0
        )
      )
    }

    if hasForwardHeader {
      forwardHeaderPlan = LayoutPlan(size: .zero, spacing: .zero)
      forwardHeaderPlan!.size.height = Theme.messageNameLabelHeight
      forwardHeaderPlan!.size.width = 0
      forwardHeaderPlan!.spacing = .init(
        top: 2.0,
        left: 0,
        bottom: 2.0,
        right: headerTrailingInset
      )
    }

    if hasReply {
      replyPlan = LayoutPlan(size: .zero, spacing: .zero)
      replyPlan!.size.height = Theme.messageReplyHeight
      replyPlan!.size.width = min(260, parentAvailableWidth)
      replyPlan!.spacing = .init(
        top: 4.0,
        left: 0,
        bottom: 4.0,
        right: headerTrailingInset
      )
    }

    if let photoSize {
      photoPlan = LayoutPlan(size: .zero, spacing: .zero)
      photoPlan!.size = photoSize
      let mediaTopSpacing = namePlan != nil
        ? Self.minimalNameMediaSpacing
        : (hasText ? 0 : Self.minimalMediaVerticalInset)
      photoPlan!.spacing = NSEdgeInsets(
        top: mediaTopSpacing,
        left: 0,
        bottom: hasText ? Theme.messageTextAndPhotoSpacing : Self.minimalMediaVerticalInset,
        right: 0
      )
    }

    if let videoSize {
      videoPlan = LayoutPlan(size: .zero, spacing: .zero)
      videoPlan!.size = videoSize
      let mediaTopSpacing = namePlan != nil
        ? Self.minimalNameMediaSpacing
        : (hasText ? 0 : Self.minimalMediaVerticalInset)
      videoPlan!.spacing = NSEdgeInsets(
        top: mediaTopSpacing,
        left: 0,
        bottom: hasText ? Theme.messageTextAndPhotoSpacing : Self.minimalMediaVerticalInset,
        right: 0
      )
    }

    if hasDocument, let documentWidth {
      documentPlan = LayoutPlan(size: .zero, spacing: .zero)
      let documentHeight = if hasVoice {
        VoiceMessageView.rowHeight
      } else if !albumFiles.isEmpty {
        MessageAlbumFilesView.height(for: albumFiles)
      } else if let documentInfo = message.documentInfo {
        DocumentPresentationPlan.preferredHeight(for: documentInfo)
      } else {
        Theme.documentViewHeight
      }
      documentPlan!.size = CGSize(width: documentWidth, height: documentHeight)
      documentPlan!.spacing = NSEdgeInsets(
        top: 8,
        left: 0,
        bottom: hasText ? (hasVoice ? 0 : Theme.messageTextAndPhotoSpacing) : 8,
        right: 0
      )
    }

    if hasAttachments, let attachmentsWidth {
      attachmentsPlan = LayoutPlan(size: .zero, spacing: .zero)
      attachmentsPlan!.size = NSSize(width: attachmentsWidth, height: 0)
      let hasURLPreviewAttachment = renderableAttachments.contains { $0.urlPreview != nil }
      attachmentsPlan!.spacing = NSEdgeInsets(
        top: hasURLPreviewAttachment ? Theme.urlPreviewGroupSpacing : Theme.messageTextAndPhotoSpacing,
        left: 0,
        bottom: hasURLPreviewAttachment ? Theme.urlPreviewGroupBottomSpacing : 4,
        right: 0
      )

      attachmentItemsPlans = renderableAttachments.enumerated().map { index, attachment in
        var attachmentPlan = LayoutPlan(size: .zero, spacing: .zero)
        let isLastAttachment = index == renderableAttachments.count - 1

        if attachment.externalTask != nil {
          attachmentPlan.size = NSSize(width: attachmentsWidth, height: Theme.externalTaskViewHeight)
          attachmentPlan.spacing = .bottom(isLastAttachment ? 0 : Theme.messageAttachmentsSpacing)
        } else if attachment.urlPreview != nil {
          let urlPreviewPlan = URLPreviewAttachmentLayout.plan(for: attachment, width: attachmentsWidth)
          attachmentPlan.size = urlPreviewPlan.size
          attachmentPlan.urlPreview = urlPreviewPlan
          attachmentPlan.spacing = .bottom(isLastAttachment ? 0 : Theme.messageAttachmentsSpacing)
        }

        attachmentsPlan!.size.height += attachmentPlan.size.height
        attachmentsPlan!.size.height += attachmentPlan.spacing.bottom
        return attachmentPlan
      }
    }

    if hasReplyThreadSummary {
      replyThreadSummaryPlan = LayoutPlan(size: .zero, spacing: .zero)
      replyThreadSummaryPlan!.size.height = replyThreadSummaryHeight(for: props)
      replyThreadSummaryPlan!.size.width = max(200, min(260, parentAvailableWidth))
      replyThreadSummaryPlan!.spacing = .init(
        top: 4.0,
        left: 0,
        bottom: 4.0,
        right: 0
      )
    }

    if hasReactions {
      reactionsPlan = LayoutPlan(
        size: .zero,
        spacing: NSEdgeInsets(
          top: Self.minimalReactionTopSpacing,
          left: 0.0,
          bottom: Self.minimalReactionBottomSpacing,
          right: 0.0
        )
      )

      let reactionsSpacing = Self.minimalReactionSpacing
      let reactionMaxWidth = max(
        min(parentAvailableWidth, 260),
        max(
          textPlan?.size.width ?? 0,
          max(photoPlan?.size.width ?? 0, max(videoPlan?.size.width ?? 0, documentPlan?.size.width ?? 0))
        )
      )
      let reactionLineWidth = max(
        1,
        reactionMaxWidth
          - (hasAcknowledgement
            ? acknowledgementWidth + Self.acknowledgementFooterSpacing
            : 0)
      )

      var reactionsCurrentLine = 0
      var currentLineWidth: CGFloat = 0

      let sortedReactions = ReactionChipOrdering.sortForLayout(message.groupedReactions)
      for reaction in sortedReactions {
        let emoji = reaction.emoji
        let reactionSize = ReactionChipMetrics.size(group: reaction)
        if currentLineWidth + reactionSize.width + reactionsSpacing > reactionLineWidth {
          reactionsCurrentLine += 1
          currentLineWidth = 0
        }

        let spacing = NSEdgeInsets(
          top: CGFloat(reactionsCurrentLine) * (reactionSize.height + reactionsSpacing),
          left: currentLineWidth,
          bottom: 0,
          right: 0
        )
        reactionItemsPlan[emoji] = LayoutPlan(size: reactionSize, spacing: spacing)

        currentLineWidth += reactionSize.width + reactionsSpacing
        reactionsPlan!.size.width = max(reactionsPlan!.size.width, max(0, currentLineWidth - reactionsSpacing))
        reactionsPlan!.size.height = CGFloat(reactionsCurrentLine + 1) * (reactionSize.height + reactionsSpacing)
      }
    }

    timePlan = LayoutPlan(
      size: CGSize(
        width: isOutgoing ?
          MessageTimeAndState.timeWidth + MessageTimeAndState.symbolWidth :
          MessageTimeAndState.timeWidth,
        height: Theme.messageTimeHeight
      ),
      spacing: .init(top: 0, left: Self.minimalInlineTimeSpacing, bottom: 0, right: 0)
    )

    var bubbleWidth: CGFloat = 0
    var bubbleHeight: CGFloat = 0

    if let textPlan {
      bubbleHeight += textPlan.spacing.top
      bubbleHeight += textPlan.size.height
      bubbleHeight += textPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, textPlan.size.width + textPlan.spacing.horizontalTotal)
    }
    if let forwardHeaderPlan {
      bubbleHeight += forwardHeaderPlan.spacing.top
      bubbleHeight += forwardHeaderPlan.size.height
      bubbleHeight += forwardHeaderPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, forwardHeaderPlan.size.width + forwardHeaderPlan.spacing.horizontalTotal)
    }
    if let replyPlan {
      bubbleHeight += replyPlan.spacing.top
      bubbleHeight += replyPlan.size.height
      bubbleHeight += replyPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, replyPlan.size.width + replyPlan.spacing.horizontalTotal)
    }
    if let photoPlan {
      bubbleHeight += photoPlan.spacing.top
      bubbleHeight += photoPlan.size.height
      bubbleHeight += photoPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, photoPlan.size.width)
    }
    if let videoPlan {
      bubbleHeight += videoPlan.spacing.top
      bubbleHeight += videoPlan.size.height
      bubbleHeight += videoPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, videoPlan.size.width)
    }
    if let documentPlan {
      bubbleHeight += documentPlan.spacing.top
      bubbleHeight += documentPlan.size.height
      bubbleHeight += documentPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, documentPlan.size.width + documentPlan.spacing.horizontalTotal)
    }
    if let attachmentsPlan {
      bubbleHeight += attachmentsPlan.size.height
      bubbleHeight += attachmentsPlan.spacing.top
      bubbleHeight += attachmentsPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, attachmentsPlan.size.width + attachmentsPlan.spacing.horizontalTotal)
    }
    if let replyThreadSummaryPlan {
      bubbleHeight += replyThreadSummaryPlan.spacing.top
      bubbleHeight += replyThreadSummaryPlan.size.height
      bubbleHeight += replyThreadSummaryPlan.spacing.bottom
      bubbleWidth = max(
        bubbleWidth,
        replyThreadSummaryPlan.size.width + replyThreadSummaryPlan.spacing.horizontalTotal
      )
    }
    if let reactionsPlan {
      bubbleHeight += reactionsPlan.spacing.top
      bubbleHeight += reactionsPlan.size.height
      bubbleHeight += reactionsPlan.spacing.bottom
      bubbleWidth = max(bubbleWidth, reactionsPlan.size.width + reactionsPlan.spacing.horizontalTotal)
      if hasAcknowledgement {
        bubbleWidth = max(
          bubbleWidth,
          reactionsPlan.size.width + Self.acknowledgementFooterSpacing + acknowledgementWidth
        )
      }
    }

    if hasAcknowledgement {
      bubbleWidth = max(bubbleWidth, acknowledgementWidth)
    }

    if hasActionRows {
      let height = MessageActionRowsView.height(
        rows: renderableActionRows,
        baseRowHeight: Self.minimalMessageActionRowHeight
      )
      let minWidth = minimumActionRowsWidth(
        for: renderableActionRows,
        parentAvailableWidth: parentAvailableWidth
      )
      actionsRowsPlan = LayoutPlan(
        size: CGSize(width: max(bubbleWidth, minWidth), height: height),
        spacing: NSEdgeInsets(top: 4, left: 0, bottom: 0, right: 0)
      )
    }

    bubblePlan.size = CGSize(width: bubbleWidth, height: bubbleHeight)
    bubblePlan.spacing = .zero

    var wrapperWidth: CGFloat = bubblePlan.size.width
    var wrapperHeight: CGFloat = bubblePlan.size.height

    if let namePlan {
      wrapperHeight += namePlan.size.height
      wrapperHeight += namePlan.spacing.verticalTotal
    }
    let reservedAvatarSlotWidth =
      (avatarPlan?.size.width ?? Self.minimalAvatarSize) +
      (avatarPlan?.spacing.horizontalTotal ?? (Self.minimalContentLeadingInset + Theme.messageHorizontalStackSpacing))
    wrapperWidth += reservedAvatarSlotWidth

    if let actionsRowsPlan {
      wrapperHeight += actionsRowsPlan.spacing.top
      wrapperHeight += actionsRowsPlan.size.height
      wrapperHeight += actionsRowsPlan.spacing.bottom
      let reservedAvatarSlotWidth =
        (avatarPlan?.size.width ?? Self.minimalAvatarSize) +
        (avatarPlan?.spacing.horizontalTotal ?? (Self.minimalContentLeadingInset + Theme.messageHorizontalStackSpacing))
      wrapperWidth = max(wrapperWidth, reservedAvatarSlotWidth + actionsRowsPlan.size.width)
    }

    wrapperPlan.size = CGSize(
      width: wrapperWidth,
      height: max(wrapperHeight, avatarPlan.map { $0.size.height + $0.spacing.top } ?? 0)
    )
    let groupTopSpacing: CGFloat = if props.firstInGroup && !props.isFirstMessage {
      props.startsAfterDaySeparator ? Self.minimalAfterDaySeparatorGroupSpacing : Self.minimalGroupSpacing
    } else {
      0.0
    }
    wrapperPlan.spacing = .init(
      top: groupTopSpacing + Theme.messageOuterVerticalPadding,
      left: 0,
      bottom: Theme.messageOuterVerticalPadding,
      right: 0
    )

    var plan = LayoutPlans(
      wrapper: wrapperPlan,
      name: namePlan,
      avatar: avatarPlan,
      bubble: bubblePlan,
      text: textPlan,
      richBlockContent: richBlockPlan,
      photo: photoPlan,
      albumAvailableWidth: albumAvailableWidth,
      video: videoPlan,
      document: documentPlan,
      attachmentItems: attachmentItemsPlans,
      attachments: attachmentsPlan,
      forwardHeader: forwardHeaderPlan,
      reply: replyPlan,
      replyThreadSummary: replyThreadSummaryPlan,
      reactions: reactionsPlan,
      actionsRows: actionsRowsPlan,
      reactionItems: reactionItemsPlan,
      reactionsOutsideBubble: reactionsOutsideBubble,
      reactionsOutsideBubbleTopInset: 0,
      timeInContentFlow: false,
      hasAcknowledgement: hasAcknowledgement,
      time: timePlan,
      singleLine: isSingleLine,
      emojiMessage: emojiMessage,
      fontSize: fontSize,
      hasBubbleColor: false
    )

    let showsViaFooter = Self.showsMinimalViaFooter(for: message, props: props)
    plan.sendStatusAtLeading = sendStatusAtLeading
    // Reactions and "Sent via …" start at the left, so the pill they share a row with stays at the right.
    plan.acknowledgementAtLeft = hasAcknowledgement && props.isRtl && !hasReactions && !showsViaFooter
    if hasAcknowledgement, !hasReactions, !showsViaFooter {
      plan.acknowledgementLineInset = minimalAcknowledgementLineInset(
        plan,
        acknowledgementWidth: acknowledgementWidth,
        rowWidth: uncappedAvailableWidth(tableWidth: width, style: .minimal),
        text: attributedString,
        textAvailableWidth: textAvailableWidth,
        isRtl: props.isRtl
      )
    }
    // An Ack with no room on the last line and "Sent via …" share one footer row.
    let hasFooterRow = (hasAcknowledgement && !hasReactions && plan.acknowledgementLineInset == nil) || showsViaFooter
    if hasFooterRow {
      plan.wrapper.size.height += Self.acknowledgementStandaloneFooterHeight
    }

    // The room around the message, half the gap to the next one. What its first and last parts keep clear at those
    // edges counts toward it. A name stands in for the room above.
    if !shouldShowSenderName {
      let room = Theme.messageMinimalRoom(isOneLine: isOneLine, for: typography)
      plan.wrapper.spacing.top = max(plan.wrapper.spacing.top, room - plan.topMostContentTopSpacing)
    }
    let endsBelowBubble = hasFooterRow || hasActionRows
    let clearBelow: CGFloat = if endsBelowBubble {
      0
    } else if let reactionsPlan {
      reactionsPlan.spacing.bottom + Self.minimalReactionSpacing
    } else if let lastPart = replyThreadSummaryPlan ?? attachmentsPlan {
      lastPart.spacing.bottom
    } else if let textPlan {
      textPlan.spacing.bottom + textTrailingSpace
    } else {
      (documentPlan ?? photoPlan ?? videoPlan)?.spacing.bottom ?? 0
    }
    let roomBelow = Theme.messageMinimalRoom(isOneLine: isOneLine && !endsBelowBubble, for: typography)
    plan.wrapper.spacing.bottom = max(plan.wrapper.spacing.bottom, roomBelow - clearBelow)
    let size = NSSize(width: plan.totalWidth, height: plan.totalHeight)
    if richBlockPlan == nil, let textSize = uncappedTextSize {
      textHeightCache.setObject(NSValue(size: textSize), forKey: cacheKey_)
    }
    lastHeightForRow.setObject(NSValue(size: size), forKey: NSString(string: "\(message.id)"))

    return (size, textSize ?? NSSize.zero, photoSize, plan)
  }

  /// Where the Ack pill sits on a minimal row's last line, or nil when that line reaches the pill's side.
  private func minimalAcknowledgementLineInset(
    _ plan: LayoutPlans,
    acknowledgementWidth: CGFloat,
    rowWidth: CGFloat,
    text: NSAttributedString,
    textAvailableWidth: CGFloat,
    isRtl: Bool
  ) -> CGFloat? {
    guard !plan.hasActionsRows else { return nil }
    let room = rowWidth - acknowledgementWidth - Self.minimalAcknowledgementLineGap
    let pillHeight = MessageAcknowledgementView.height

    // Only text has a line to share; anything else under or instead of it is as wide as it is.
    guard let textPlan = plan.text, !plan.hasAttachments, !plan.hasReplyThreadSummary else {
      // A link card or thread strip starts at the left, where the pill of right-to-left text goes.
      guard !isRtl, plan.bubble.size.width <= room else { return nil }
      guard !plan.hasAttachments, !plan.hasReplyThreadSummary else { return 0 }
      let contentBottom: CGFloat? = if let document = plan.document {
        plan.documentContentViewTop + document.size.height
      } else if let photo = plan.photo {
        plan.photoContentViewTop + photo.size.height
      } else if let video = plan.video {
        plan.videoContentViewTop + video.size.height
      } else {
        nil
      }
      return contentBottom.map { max(0, plan.bubble.size.height - $0) } ?? 0
    }
    let belowText = plan.bubble.size.height - plan.textContentViewTop - textPlan.size.height
    let trailing = plan.richBlockContent?.trailingTextLine
    let lineHeight = plan.emojiMessage ? pillHeight : trailing?.height ?? heightForSingleLineText()
    let inset = max(0, belowText + (lineHeight - pillHeight) / 2)

    // Right-to-left lines end at the left, where the pill goes, in a text box as wide as the column.
    if isRtl {
      let lastLineWidth: CGFloat
      if let rich = plan.richBlockContent {
        // The blocks beside the pill. A paragraph's frame is as wide as its widest line.
        let left = rich.nodes.lazy.filter { $0.frame.maxY > rich.size.height - pillHeight }.map(\.frame.minX).min()
        lastLineWidth = textPlan.size.width - (left ?? 0)
      } else {
        guard CoreTextMessageText.isEnabled, CoreTextMessageText.supports(text),
              let line = CoreTextMessageText.layout(text, isRtl: isRtl, width: textAvailableWidth).lines.last
        else { return nil }
        lastLineWidth = line.leadingIndent + line.frame.width
      }
      let textRight = Self.isInterfaceRightToLeft ? rowWidth : textPlan.spacing.left + textPlan.size.width
      return acknowledgementWidth + Self.minimalAcknowledgementLineGap <= textRight - lastLineWidth ? inset : nil
    }
    if textPlan.size.width <= room { return inset }
    if plan.richBlockContent != nil {
      guard let trailing, !trailing.isRTL else { return nil }
      return trailing.usedWidth <= room ? inset : nil
    }
    guard CoreTextMessageText.isEnabled, CoreTextMessageText.supports(text),
          let line = CoreTextMessageText.layout(text, isRtl: isRtl, width: textAvailableWidth).lines.last
    else { return nil }
    return line.frame.maxX <= room ? inset : nil
  }

  func cachedSize(messageStableId: Int64) -> CGSize? {
    syncTypography()
    guard let size = lastHeightForRow.object(forKey: NSString(string: "\(messageStableId)")) as? NSSize
    else { return nil }
    return size
  }

  public func invalidateCache() {
    textHeightCache.removeAllObjects()
    minTextWidthForSingleLine.removeAllObjects()
    lastHeightForRow.removeAllObjects()
    heightForSingleLine = nil
  }

  func heightForSingleLineText() -> CGFloat {
    syncTypography()
    if let height = heightForSingleLine {
      return height
    } else {
      let text = "Ij"
      let size = calculateSizeForText(text, width: 1_000)
      heightForSingleLine = size.height
      #if DEBUG
      log.trace("heightForSingleLine \(heightForSingleLine ?? 0)")
      #endif
      return size.height
    }
  }

  /// A streaming message (`MessageStreamPacer`) is planned at its revealed lines, as the iOS planner does: the text box
  /// keeps its final width and ends at the line holding the revealed count, so the bubble and row grow a line at a time
  /// as the reveal goes on (the list re-plans the row when the count enters a new line). Core Text text only; text on
  /// TextKit shows whole.
  private func revealedTextSize(
    _ size: NSSize?, _ text: NSAttributedString, width: CGFloat, isRtl: Bool, message: FullMessage
  ) -> NSSize? {
    guard let size, let revealed = MessageStreamPacer.shared.plannedLength(for: message.id),
          CoreTextMessageText.isEnabled, text.length > 0, revealed < text.length, CoreTextMessageText.supports(text)
    else { return size }
    let layout = CoreTextMessageText.layout(text, isRtl: isRtl, width: width)
    guard let last = layout.lines.last,
          let frontier = layout.lines.firstIndex(where: { NSMaxRange($0.range) > max(0, revealed) })
    else { return size }
    let hidden = last.frame.maxY - layout.lines[frontier].frame.maxY
    guard hidden > 0.5 else { return size }
    return NSSize(width: size.width, height: max(1, size.height - floor(hidden)))
  }

  private func calculateSizeForAttributedString(
    _ attributedString: NSAttributedString,
    width: CGFloat,
    isRtl: Bool,
    message _: FullMessage? = nil
  ) -> NSSize {
    // The Core Text renderer is measured with the layout it then draws.
    let size = CoreTextMessageText.measuredSize(
      attributedString,
      isRtl: isRtl,
      width: width,
      extraWidth: Self.extraSafeWidth
    )
      ?? messageTextMeasurer.measure(attributedString, width: width)

    #if DEBUG
    log.trace("calculateSizeForText \(attributedString.string) width \(width) resulting in size \(size)")
    #endif

    return size
  }

  /// This is purely used for single height text measurements so it's safe to not use the actual font here.
  private func calculateSizeForText(_ text: String, width: CGFloat) -> NSSize {
    messageTextMeasurer.measure(text, width: width)
  }

  /// Fixes a bug with the text view height calculation for Chinese text that don't show last line.
  private var additionalTextHeight: CGFloat = 1.0

  func calculatePhotoSize(
    width: CGFloat,
    height: CGFloat,
    parentAvailableWidth: CGFloat,
    hasCaption: Bool,
    style: MessageRenderStyle = .bubble,
    maxSide: CGFloat = 320,
    maxHeight: CGFloat? = nil
  ) -> CGSize {
    let minMediaSize = CGSize(width: 40.0, height: 40.0)
    let maxAvailableWidth = max(minMediaSize.width, min(maxSide, ceil(parentAvailableWidth)))
    let maxAvailableHeight = max(minMediaSize.height, maxHeight ?? maxAvailableWidth)
    let maxMediaSize = CGSize(
      width: maxAvailableWidth,
      height: maxAvailableHeight
    )

    guard width > 0, height > 0 else {
      return minMediaSize
    }

    let aspectRatio = CGFloat(width) / CGFloat(height)

    let usesCaptionSizing = switch style {
    case .bubble:
      hasCaption
    case .minimal:
      false
    }

    let scale = min(maxMediaSize.width / width, maxMediaSize.height / height)
    let cappedScale = usesCaptionSizing ? scale : min(1.0, scale)
    let mediaWidth = ceil(width * cappedScale)
    let mediaHeight = ceil(mediaWidth / aspectRatio)

    if mediaHeight <= maxMediaSize.height {
      return CGSize(width: mediaWidth, height: mediaHeight)
    }

    let heightBoundScale = usesCaptionSizing ? scale : min(1.0, scale)
    let boundedHeight = ceil(height * heightBoundScale)
    let boundedWidth = ceil(boundedHeight * aspectRatio)
    return CGSize(width: boundedWidth, height: boundedHeight)
  }
}

enum MessageTextConfiguration {
  static var font: NSFont { ChatTypography.current.font }
  static let lineFragmentPadding = Theme.messageTextLineFragmentPadding
  static let containerInset = Theme.messageTextContainerInset
  static let useTextKit2ViewportWorkarounds: Bool = {
    let os = ProcessInfo.processInfo.operatingSystemVersion
    // macOS 27 beta can throw inside NSTextView's TextKit 2 viewport renderer while
    // NSTableView installs message rows. Keep TextKit 2 enabled, but avoid our extra
    // viewport delegate/forced-layout hooks on that OS while we isolate the AppKit crash.
    return os.majorVersion < 27
  }()

  static func configureTextContainer(_ container: NSTextContainer) {
    container.lineFragmentPadding = lineFragmentPadding
  }

  static func configureTextView(_ textView: NSTextView) {
    textView.font = font
    textView.textContainerInset = containerInset
  }

}
