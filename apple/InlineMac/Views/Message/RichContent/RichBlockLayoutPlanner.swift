import AppKit
import InlineKit
import InlineProtocol
import TextProcessing

final class RichBlockLayoutPlanner {
  static let shared = RichBlockLayoutPlanner()
  // Mirrors the server validation ceiling. A larger/forged snapshot falls
  // back to the ordinary message projection before creating native surfaces.
  private static let maxTableCells = 256
  private static let maximumBlocks = 1_024
  private static let maximumContentByteCount = 512 * 1_024

  /// Exact on every scalar input. The text and the block tree are only hashed
  /// here (cheaply); `PlanBox.matches` compares them in full on a hit.
  private final class PlanKey: NSObject {
    let contentCacheSignature: Int
    let contentByteCount: Int
    let textLength: Int
    let textHash: Int
    let availableWidth: CGFloat
    let contentHorizontalInset: CGFloat
    let baseFontSize: CGFloat
    let inlineMathAttachmentsEnabled: Bool
    let disclosureOverrides: [BlockContentPath: Bool]
    let widgetLayout: RichBlockWidgetLayout?
    let mathSignature: Int
    let fillsAvailableWidth: Bool
    /// Button titles and styles that blocks draw inline.
    let actions: InlineProtocol.MessageActions?
    private let precomputedHash: Int

    init(
      contentCacheSignature: Int,
      contentByteCount: Int,
      attributedText: NSAttributedString,
      availableWidth: CGFloat,
      contentHorizontalInset: CGFloat,
      baseFontSize: CGFloat,
      inlineMathAttachmentsEnabled: Bool,
      disclosureOverrides: [BlockContentPath: Bool],
      widgetLayout: RichBlockWidgetLayout?,
      mathSignature: Int,
      fillsAvailableWidth: Bool,
      actions: InlineProtocol.MessageActions?
    ) {
      self.contentCacheSignature = contentCacheSignature
      self.contentByteCount = contentByteCount
      textLength = attributedText.length
      // Foundation hashes a string by its length and a few characters at each
      // end and the middle, so this stays O(1) for long messages.
      textHash = attributedText.hash
      self.availableWidth = availableWidth
      self.contentHorizontalInset = contentHorizontalInset
      self.baseFontSize = baseFontSize
      self.inlineMathAttachmentsEnabled = inlineMathAttachmentsEnabled
      self.disclosureOverrides = disclosureOverrides
      self.widgetLayout = widgetLayout
      self.mathSignature = mathSignature
      self.fillsAvailableWidth = fillsAvailableWidth
      self.actions = actions
      var hasher = Hasher()
      hasher.combine(contentCacheSignature)
      hasher.combine(contentByteCount)
      hasher.combine(textLength)
      hasher.combine(textHash)
      hasher.combine(availableWidth)
      hasher.combine(contentHorizontalInset)
      hasher.combine(baseFontSize)
      hasher.combine(inlineMathAttachmentsEnabled)
      hasher.combine(disclosureOverrides)
      hasher.combine(widgetLayout)
      hasher.combine(mathSignature)
      hasher.combine(fillsAvailableWidth)
      hasher.combine(actions)
      precomputedHash = hasher.finalize()
    }

    override var hash: Int { precomputedHash }

    override func isEqual(_ object: Any?) -> Bool {
      guard let other = object as? PlanKey else { return false }
      return other === self || (
        precomputedHash == other.precomputedHash
          && contentCacheSignature == other.contentCacheSignature
          && contentByteCount == other.contentByteCount
          && textLength == other.textLength
          && textHash == other.textHash
          && availableWidth == other.availableWidth
          && contentHorizontalInset == other.contentHorizontalInset
          && baseFontSize == other.baseFontSize
          && inlineMathAttachmentsEnabled == other.inlineMathAttachmentsEnabled
          && mathSignature == other.mathSignature
          && disclosureOverrides == other.disclosureOverrides
          && widgetLayout == other.widgetLayout
          && fillsAvailableWidth == other.fillsAvailableWidth
          && actions == other.actions
      )
    }
  }

  private final class PlanBox: NSObject {
    let plan: RichBlockLayoutPlan
    /// The soonest an open task card in the plan lapses; the plan is stale from then.
    let nextExpiry: TimeInterval?
    let content: InlineProtocol.BlockContent
    let attributedText: NSAttributedString

    init(
      plan: RichBlockLayoutPlan,
      content: InlineProtocol.BlockContent,
      attributedText: NSAttributedString
    ) {
      var geometry = plan
      geometry.mathSnapshot = nil
      self.plan = geometry
      nextExpiry = plan.nodes.lazy.compactMap { node -> TimeInterval? in
        guard case let .agentCard(card) = node.kind else { return nil }
        return card.expiresAt
      }.min()
      self.content = content
      self.attributedText = attributedText.copy() as? NSAttributedString ?? attributedText
    }

    /// The key already matched every scalar input. The payload signature hashes
    /// only the first 80 bytes, and the text hash only samples the string, so
    /// both are compared in full. Protobuf arrays compare by identity first, and
    /// attributed string equality is a literal comparison of text and attributes.
    func matches(content: InlineProtocol.BlockContent, attributedText: NSAttributedString) -> Bool {
      (self.attributedText === attributedText || self.attributedText.isEqual(to: attributedText))
        && self.content == content
    }
  }

  private let cache = NSCache<PlanKey, PlanBox>()
  /// Shared by every plan, so a message that grows or re-plans at another
  /// width reuses the blocks it already measured. Main thread only.
  private let textMeasurements = Builder.TextMeasurementCache<Builder.RawTextMeasurement>(costLimit: 384 * 1_024)
  private let tableCellWidths = Builder.TextMeasurementCache<Builder.TableCellWidths>(costLimit: 64 * 1_024)

  private init() {
    cache.countLimit = 256
    cache.totalCostLimit = 24 * 1_024 * 1_024
    // Plan keys don't include code fonts or code size; drop plans from the old typography.
    NotificationCenter.default.addObserver(
      forName: ChatTypography.didChangeNotification,
      object: nil,
      queue: .main
    ) { [cache] _ in
      cache.removeAllObjects()
    }
  }

  func plan(
    content: InlineProtocol.BlockContent,
    contentCacheSignature: Int,
    contentByteCount: Int,
    attributedText: NSAttributedString,
    availableWidth: CGFloat,
    contentHorizontalInset: CGFloat = 0,
    baseFontSize: CGFloat,
    primaryColor: NSColor = .labelColor,
    secondaryColor: NSColor = .secondaryLabelColor,
    inlineMathAttachmentsEnabled: Bool,
    disclosureOverrides: [BlockContentPath: Bool] = [:],
    widgetLayout: RichBlockWidgetLayout? = nil,
    fillsAvailableWidth: Bool = false,
    actions: InlineProtocol.MessageActions? = nil
  ) -> RichBlockLayoutPlan? {
    guard availableWidth.isFinite, availableWidth >= 1,
          !content.blocks.isEmpty,
          contentByteCount >= 0,
          contentByteCount <= Self.maximumContentByteCount
    else { return nil }
    var remainingTableCells = Self.maxTableCells
    var remainingBlocks = Self.maximumBlocks
    guard Self.consumeStructuralBudget(
      content.blocks,
      remainingTableCells: &remainingTableCells,
      remainingBlocks: &remainingBlocks,
      depth: 0
    ) else {
      return nil
    }
    // Formulas are pictures with their color drawn in. Outside drawing the current appearance can be the light one.
    let appearance = NSApp?.effectiveAppearance ?? .currentDrawing()
    let math = Self.mathSnapshot(
      content: content,
      text: attributedText,
      fontSize: baseFontSize,
      primaryColor: primaryColor,
      secondaryColor: secondaryColor,
      includeInlineAttachments: inlineMathAttachmentsEnabled,
      appearance: appearance
    )
    let mathAppearance = math.requests.isEmpty ? nil : appearance.richBlockName
    let resolvedContentInset = min(max(0, contentHorizontalInset), max(0, (availableWidth - 1) / 2))
    let key = PlanKey(
      contentCacheSignature: contentCacheSignature,
      contentByteCount: contentByteCount,
      attributedText: attributedText,
      availableWidth: availableWidth,
      contentHorizontalInset: resolvedContentInset,
      baseFontSize: baseFontSize,
      inlineMathAttachmentsEnabled: inlineMathAttachmentsEnabled,
      disclosureOverrides: disclosureOverrides,
      widgetLayout: widgetLayout,
      mathSignature: math.signature,
      fillsAvailableWidth: fillsAvailableWidth,
      actions: actions
    )
    if let cached = cache.object(forKey: key),
       cached.matches(content: content, attributedText: attributedText),
       cached.nextExpiry.map({ Date().timeIntervalSince1970 <= $0 }) ?? true
    {
      var prepared = cached.plan
      prepared.mathSnapshot = math
      prepared.mathAppearance = mathAppearance
      return prepared
    }

    var builder = Builder(
      attributedText: attributedText,
      math: math,
      baseFontSize: baseFontSize,
      contentHorizontalInset: resolvedContentInset,
      disclosureOverrides: disclosureOverrides,
      widgetLayout: widgetLayout,
      textMeasurements: textMeasurements,
      tableCellWidths: tableCellWidths,
      actionsByID: BlockInlineActions.byID(actions)
    )
    // Direction is decided per block from its own text, replacing the stored flags.
    let directed = BlockContentDirection.resolved(content, text: attributedText.string)
    guard builder.layout(
      blocks: directed.blocks,
      parent: .init(),
      x: resolvedContentInset,
      width: max(1, availableWidth - resolvedContentInset * 2),
      depth: 0,
      fullBleedContainer: (x: 0, width: availableWidth),
      bounds: 0 ..< attributedText.length
    ) else {
      return nil
    }
    if fillsAvailableWidth {
      // Right-to-left messages keep the full width, so trailing-anchored prose
      // lines up with the column's trailing edge like plain right-to-left text.
      builder.claimMaximumWidth()
    }
    let resolvedWidth = builder.resolvedPlanWidth(maximumWidth: availableWidth)
    builder.normalizeFlexibleFrames(
      from: availableWidth,
      to: resolvedWidth
    )
    let plan = RichBlockLayoutPlan(
      size: CGSize(width: resolvedWidth, height: ceil(builder.height)),
      mathSignature: math.signature,
      mathSnapshot: math,
      mathAppearance: mathAppearance,
      contentHorizontalInset: resolvedContentInset,
      nodes: builder.nodes,
      trailingTextLine: builder.trailingTextLine,
      claimedActionIDs: builder.claimedActionIDs
    )
    let box = PlanBox(plan: plan, content: content, attributedText: attributedText)
    let estimatedCost = contentByteCount + attributedText.length * 8 + plan.nodes.count * 128
    cache.setObject(box, forKey: key, cost: estimatedCost)
    return plan
  }

  private static func consumeStructuralBudget(
    _ blocks: [InlineProtocol.Block],
    remainingTableCells: inout Int,
    remainingBlocks: inout Int,
    depth: Int
  ) -> Bool {
    guard depth <= 16, blocks.count <= remainingBlocks else { return false }
    remainingBlocks -= blocks.count
    for block in blocks {
      guard let kind = block.kind else { continue }
      switch kind {
      case let .table(table):
        for row in table.rows {
          guard row.cells.count <= remainingTableCells else { return false }
          remainingTableCells -= row.cells.count
        }
      case let .list(list):
        for item in list.items {
          guard consumeStructuralBudget(
            item.children,
            remainingTableCells: &remainingTableCells,
            remainingBlocks: &remainingBlocks,
            depth: depth + 1
          ) else { return false }
        }
      case let .disclosure(disclosure):
        guard consumeStructuralBudget(
          disclosure.children,
          remainingTableCells: &remainingTableCells,
          remainingBlocks: &remainingBlocks,
          depth: depth + 1
        ) else { return false }
      case let .callout(callout):
        guard consumeStructuralBudget(
          callout.children,
          remainingTableCells: &remainingTableCells,
          remainingBlocks: &remainingBlocks,
          depth: depth + 1
        ) else { return false }
      case let .quote(quote):
        guard consumeStructuralBudget(
          quote.children,
          remainingTableCells: &remainingTableCells,
          remainingBlocks: &remainingBlocks,
          depth: depth + 1
        ) else { return false }
      case let .planProposal(plan):
        guard consumeStructuralBudget(
          plan.children,
          remainingTableCells: &remainingTableCells,
          remainingBlocks: &remainingBlocks,
          depth: depth + 1
        ) else { return false }
      case let .approval(approval):
        guard consumeStructuralBudget(
          approval.children,
          remainingTableCells: &remainingTableCells,
          remainingBlocks: &remainingBlocks,
          depth: depth + 1
        ) else { return false }
      default:
        break
      }
    }
    return true
  }

  static func mathSnapshot(content: InlineProtocol.BlockContent, text: NSAttributedString,
                           fontSize: CGFloat, primaryColor: NSColor, secondaryColor: NSColor,
                           includeInlineAttachments: Bool, appearance: NSAppearance) -> RichTextMath.Snapshot {
    var snapshot: RichTextMath.Snapshot?
    appearance.performAsCurrentDrawingAppearance {
      snapshot = mathSnapshot(
        content: content, text: text, fontSize: fontSize, primaryColor: primaryColor, secondaryColor: secondaryColor,
        includeInlineAttachments: includeInlineAttachments
      )
    }
    return snapshot ?? mathSnapshot(
      content: content, text: text, fontSize: fontSize, primaryColor: primaryColor, secondaryColor: secondaryColor,
      includeInlineAttachments: includeInlineAttachments
    )
  }

  private static func mathSnapshot(content: InlineProtocol.BlockContent, text: NSAttributedString,
                                   fontSize: CGFloat, primaryColor: NSColor, secondaryColor: NSColor,
                                   includeInlineAttachments: Bool) -> RichTextMath.Snapshot {
    RichTextMath.snapshot(
      content: content,
      text: text,
      fontSize: fontSize,
      includeInlineAttachments: includeInlineAttachments
    ) { range, role in
      let nativeRole: RichBlockTextRole
      switch role {
      case .paragraph: nativeRole = .paragraph
      case let .heading(level): nativeRole = .heading(level: level)
      case .footer: nativeRole = .footer
      case let .disclosure(progress): nativeRole = .disclosureSummary(
          progress: progress,
          expanded: false,
          activity: nil,
          isEmpty: false
        )
      case let .table(header):
        return styledTableText(text, offset: range.location, length: range.length, baseFontSize: fontSize,
                               isRTL: false, alignment: .left, isHeader: header)
      }
      guard let value = styledText(text, offset: range.location, length: range.length, role: nativeRole,
                                   baseFontSize: fontSize, isRTL: false)?.mutableCopy() as? NSMutableAttributedString
      else { return nil }
      if case .footer = role { value.addAttribute(.foregroundColor, value: secondaryColor,
                                                 range: NSRange(location: 0, length: value.length)) }
      if case .disclosure = role {
        value.addAttribute(.foregroundColor, value: secondaryColor,
                           range: NSRange(location: 0, length: value.length))
      }
      return value
    }
  }

  static func styledText(
    _ attributedText: NSAttributedString,
    offset: Int,
    length: Int,
    role: RichBlockTextRole,
    baseFontSize: CGFloat,
    isRTL: Bool,
    math: RichTextMath.Snapshot? = nil,
    maximumWidth: CGFloat? = nil
  ) -> NSAttributedString? {
    guard offset >= 0, length >= 0, offset <= attributedText.length,
          length <= attributedText.length - offset
    else { return nil }
    return styledSlice(
      attributedText.attributedSubstring(from: NSRange(location: offset, length: length)),
      sourceOffset: offset,
      role: role,
      baseFontSize: baseFontSize,
      isRTL: isRTL,
      math: math,
      maximumWidth: maximumWidth
    )
  }

  /// `styledText` for a slice the caller already cut from the source at `sourceOffset`.
  static func styledSlice(
    _ slice: NSAttributedString,
    sourceOffset: Int,
    role: RichBlockTextRole,
    baseFontSize: CGFloat,
    isRTL: Bool,
    math: RichTextMath.Snapshot? = nil,
    maximumWidth: CGFloat? = nil
  ) -> NSAttributedString {
    let value = styledMutableSlice(slice, role: role, baseFontSize: baseFontSize, isRTL: isRTL)
    return math.map {
      RichTextMath.projectInline(value, sourceOffset: sourceOffset, snapshot: $0, maximumWidth: maximumWidth)
    } ?? value
  }

  private static func styledMutableSlice(
    _ slice: NSAttributedString,
    role: RichBlockTextRole,
    baseFontSize: CGFloat,
    isRTL: Bool
  ) -> NSMutableAttributedString {
    let value = NSMutableAttributedString(attributedString: slice)
    let fullRange = NSRange(location: 0, length: value.length)
    var slicePointSize = baseFontSize
    switch role {
    case .paragraph:
      break
    case let .heading(level):
      slicePointSize = ChatTypography.headingPointSize(level: level, at: baseFontSize)
      PlatformFontTraits.applyBaseFont(
        ChatTypography.current.font(sized: slicePointSize, weight: ChatTypography.headingWeight),
        to: value
      )
    case .footer:
      slicePointSize = baseFontSize * 0.82
      PlatformFontTraits.applyBaseFont(ChatTypography.current.font(sized: slicePointSize), to: value)
      value.addAttribute(.foregroundColor, value: NSColor.secondaryLabelColor, range: fullRange)
    case .disclosureSummary:
      PlatformFontTraits.applyBaseFont(ChatTypography.current.font(sized: baseFontSize, weight: .regular), to: value)
    case .listMarker:
      break
    }
    let paragraph = NSMutableParagraphStyle()
    paragraph.baseWritingDirection = isRTL ? .rightToLeft : .leftToRight
    paragraph.alignment = isRTL ? .right : .left
    paragraph.lineSpacing = MessageTextTypography.lineSpacing(fontSize: baseFontSize)
    value.addAttribute(.paragraphStyle, value: paragraph, range: fullRange)
    // Base-font application rebuilds monospaced runs as SF Mono.
    MessageTextTypography.applyCodeFont(to: value, fontSize: slicePointSize)
    return value
  }

  static func styledTableText(
    _ attributedText: NSAttributedString,
    offset: Int,
    length: Int,
    baseFontSize: CGFloat,
    isRTL: Bool,
    alignment: RichBlockLayoutPlan.TableAlignment,
    isHeader: Bool,
    math: RichTextMath.Snapshot? = nil,
    maximumWidth: CGFloat? = nil
  ) -> NSAttributedString? {
    guard offset >= 0, length >= 0, offset <= attributedText.length,
          length <= attributedText.length - offset
    else { return nil }
    return styledTableSlice(
      attributedText.attributedSubstring(from: NSRange(location: offset, length: length)),
      sourceOffset: offset,
      baseFontSize: baseFontSize,
      isRTL: isRTL,
      alignment: alignment,
      isHeader: isHeader,
      math: math,
      maximumWidth: maximumWidth
    )
  }

  /// `styledTableText` for a slice the caller already cut from the source at `sourceOffset`.
  static func styledTableSlice(
    _ slice: NSAttributedString,
    sourceOffset: Int,
    baseFontSize: CGFloat,
    isRTL: Bool,
    alignment: RichBlockLayoutPlan.TableAlignment,
    isHeader: Bool,
    math: RichTextMath.Snapshot? = nil,
    maximumWidth: CGFloat? = nil
  ) -> NSAttributedString {
    let value = styledMutableSlice(slice, role: .paragraph, baseFontSize: baseFontSize, isRTL: isRTL)
    let range = NSRange(location: 0, length: value.length)
    let paragraph = NSMutableParagraphStyle()
    paragraph.baseWritingDirection = isRTL ? .rightToLeft : .leftToRight
    paragraph.alignment = switch alignment {
    case .left: .left
    case .center: .center
    case .right: .right
    }
    paragraph.lineSpacing = MessageTextTypography.lineSpacing(fontSize: baseFontSize)
    value.addAttribute(.paragraphStyle, value: paragraph, range: range)
    if isHeader {
      PlatformFontTraits.applyBaseFont(ChatTypography.current.font(sized: baseFontSize, weight: .semibold), to: value)
    }
    return math.map {
      RichTextMath.projectInline(value, sourceOffset: sourceOffset, snapshot: $0, maximumWidth: maximumWidth)
    } ?? value
  }

  // Internal so the agent block layout can live in its own file.
  struct Builder {
    struct TextMeasurement {
      var height: CGFloat
      var maxLineUsedWidth: CGFloat
      var lastLineUsedWidth: CGFloat
      /// The wider of the last line and the one above it.
      var lastTwoLinesUsedWidth: CGFloat
      var lastLineHeight: CGFloat
    }

    /// `TextMeasurement` before the plan's minimum line height, which depends on
    /// the base font size rather than the text.
    struct RawTextMeasurement {
      var height: CGFloat
      var maxLineUsedWidth: CGFloat
      var lastLineUsedWidth: CGFloat
      /// The wider of the last line and the one above it.
      var lastTwoLinesUsedWidth: CGFloat
      var lastLineHeight: CGFloat
    }

    struct TableCellWidths {
      var widestToken: CGFloat
      var natural: CGFloat
    }

    /// Bounded memo of measurements by styled text. Two generations: a full
    /// generation becomes the old one, and entries still in use move back on
    /// their next hit, so eviction is O(1) and roughly least recently used.
    final class TextMeasurementCache<Value> {
      struct Key: Hashable {
        let text: NSAttributedString
        let width: CGFloat
        let singleLine: Bool
        /// Measured with the Core Text layout that draws it (`RichBlockLayerText`), not TextKit.
        let layerText: Bool
        private let textHash: Int

        init(text: NSAttributedString, width: CGFloat, singleLine: Bool, layerText: Bool = false) {
          self.text = text
          self.width = width
          self.singleLine = singleLine
          self.layerText = layerText
          // Foundation hashes the length and a few characters from the ends
          // and the middle, so this is O(1) and done once per lookup.
          textHash = text.hash
        }

        func hash(into hasher: inout Hasher) {
          hasher.combine(textHash)
          hasher.combine(width)
          hasher.combine(singleLine)
          hasher.combine(layerText)
        }

        // Literal comparison of characters and every attribute (fonts,
        // paragraph styles, math attachments), so equal keys lay out equally.
        static func == (lhs: Self, rhs: Self) -> Bool {
          lhs.textHash == rhs.textHash
            && lhs.width == rhs.width
            && lhs.singleLine == rhs.singleLine
            && lhs.layerText == rhs.layerText
            && (lhs.text === rhs.text || lhs.text.isEqual(to: rhs.text))
        }
      }

      private let costLimit: Int
      private var recent: [Key: Value] = [:]
      private var previous: [Key: Value] = [:]
      private var recentCost = 0

      init(costLimit: Int) {
        self.costLimit = costLimit
      }

      /// The key keeps `text`; callers pass styled text they no longer mutate.
      func value(
        for text: NSAttributedString,
        width: CGFloat,
        singleLine: Bool = false,
        layerText: Bool = false,
        make: () -> Value
      ) -> Value {
        guard width.isFinite else { return make() }
        let key = Key(text: text, width: width, singleLine: singleLine, layerText: layerText)
        if let value = recent[key] { return value }
        let value = previous.removeValue(forKey: key) ?? make()
        // Text length dominates memory; the constant covers small entries. A key
        // with attachments keeps inline math images alive, so it costs more.
        let cost = text.length + 64
          + (text.containsAttachments(in: NSRange(location: 0, length: text.length)) ? 16 * 1_024 : 0)
        if recentCost + cost > costLimit {
          previous = recent
          recent = [:]
          recentCost = 0
        }
        recent[key] = value
        recentCost += cost
        return value
      }
    }

    /// Around lists, quotes, code and other non-text blocks.
    private var blockSpacing: CGFloat { ChatTypography.space(.block, at: baseFontSize) }
    private static let albumHeight: CGFloat = 126
    private static let albumItemSpacing: CGFloat = 6
    private static let tableHorizontalPadding: CGFloat = 10
    private static let tableVerticalPadding: CGFloat = 7
    private static let whitespaceExpression = try? NSRegularExpression(pattern: #"\s+"#)

    let attributedText: NSAttributedString
    let math: RichTextMath.Snapshot
    let baseFontSize: CGFloat
    let contentHorizontalInset: CGFloat
    let disclosureOverrides: [BlockContentPath: Bool]
    let widgetLayout: RichBlockWidgetLayout?
    let textMeasurements: TextMeasurementCache<RawTextMeasurement>
    let tableCellWidths: TextMeasurementCache<TableCellWidths>
    /// The message's actions, for blocks that draw some as their own buttons.
    let actionsByID: [String: InlineProtocol.MessageAction]
    /// Actions that drawn blocks claim. Part of the builder's state, so a block that rolls
    /// back to its fallback text gives its claims back.
    var claimedActionIDs: Set<String> = []
    /// For container blocks by path: the text their children may claim (see
    /// `BlockContentSpan.childBounds`), so an unknown kind first or last inside still shows.
    var childBounds: [BlockContentPath: Range<Int>] = [:]
    /// Decided cards' outcome footers by the card's path, drawn where the buttons were
    /// (`BlockDecisionNote`).
    var decisionNotes: [BlockContentPath: String] = [:]
    var nodes: [RichBlockLayoutPlan.Node] = []
    var height: CGFloat = 0
    var trailingTextLine: RichBlockLayoutPlan.TrailingTextLine?
    private var measuredMaxX: CGFloat = 0
    /// Node index to the leading edge of its container, for text anchored to the trailing edge.
    private var trailingAnchoredMinX: [Int: CGFloat] = [:]
    private var claimsMaximumWidth = false

    /// What laying out a block can change. Blocks only append nodes and edit their own, so
    /// undoing one truncates instead of copying the whole builder per block.
    struct Checkpoint {
      fileprivate let nodeCount: Int
      fileprivate let height: CGFloat
      fileprivate let trailingTextLine: RichBlockLayoutPlan.TrailingTextLine?
      fileprivate let measuredMaxX: CGFloat
      fileprivate let claimsMaximumWidth: Bool
    }

    func checkpoint() -> Checkpoint {
      Checkpoint(
        nodeCount: nodes.count,
        height: height,
        trailingTextLine: trailingTextLine,
        measuredMaxX: measuredMaxX,
        claimsMaximumWidth: claimsMaximumWidth
      )
    }

    mutating func restore(_ checkpoint: Checkpoint, claimedActionIDs claimed: Set<String>? = nil) {
      nodes.removeSubrange(checkpoint.nodeCount...)
      if trailingAnchoredMinX.keys.contains(where: { $0 >= checkpoint.nodeCount }) {
        trailingAnchoredMinX = trailingAnchoredMinX.filter { $0.key < checkpoint.nodeCount }
      }
      height = checkpoint.height
      trailingTextLine = checkpoint.trailingTextLine
      measuredMaxX = checkpoint.measuredMaxX
      claimsMaximumWidth = checkpoint.claimsMaximumWidth
      if let claimed { claimedActionIDs = claimed }
    }

    func resolvedPlanWidth(maximumWidth: CGFloat) -> CGFloat {
      guard !claimsMaximumWidth else { return maximumWidth }
      let measuredWidth = measuredMaxX + contentHorizontalInset
      return min(maximumWidth, max(1, ceil(measuredWidth)))
    }

    mutating func normalizeFlexibleFrames(from maximumWidth: CGFloat, to resolvedWidth: CGFloat) {
      guard resolvedWidth < maximumWidth else { return }
      let shrink = maximumWidth - resolvedWidth
      for (index, minX) in trailingAnchoredMinX {
        nodes[index].frame.origin.x = max(minX, nodes[index].frame.minX - shrink)
      }
      for index in nodes.indices {
        switch nodes[index].kind {
        case .separator, .quote:
          let trailingMargin = max(0, maximumWidth - nodes[index].frame.maxX)
          nodes[index].frame.size.width = max(
            1,
            resolvedWidth - trailingMargin - nodes[index].frame.minX
          )
        default:
          break
        }
      }
    }

    mutating func recordMeasuredFrame(_ frame: CGRect) {
      measuredMaxX = max(measuredMaxX, frame.maxX)
    }

    mutating func claimMaximumWidth() {
      claimsMaximumWidth = true
    }

    mutating func layout(
      blocks: [InlineProtocol.Block],
      parent: BlockContentPath,
      x: CGFloat,
      width: CGFloat,
      depth: Int,
      inheritedDirection: Bool? = nil,
      fullBleedContainer: (x: CGFloat, width: CGFloat)? = nil,
      bounds: Range<Int>? = nil
    ) -> Bool {
      guard depth <= 16, nodes.count + blocks.count <= RichBlockLayoutPlanner.maximumBlocks else { return false }
      var folded: Int?
      for index in blocks.indices {
        // A decided card already shows its outcome footer where the buttons were.
        if index == folded { continue }
        let path = BlockContentPath(parent.components + [.block(index)])
        if let inner = BlockContentSpan.childBounds(at: index, in: blocks, bounds: bounds) {
          childBounds[path] = inner
        }
        decisionNotes[path] = BlockDecisionNote.footer(after: index, in: blocks).flatMap(plainText)
        // A block this build can't draw, of a newer kind or malformed, shows the fallback
        // text it covers, so the rest of the message keeps its formatting.
        let saved = checkpoint()
        let claimed = claimedActionIDs
        if layout(blockAt: index, of: blocks, parent: parent, x: x, width: width, depth: depth,
                  inheritedDirection: inheritedDirection, fullBleedContainer: fullBleedContainer)
        {
          if decisionNotes[path] != nil { folded = index + 1 }
        } else {
          restore(saved, claimedActionIDs: claimed)
          guard let range = BlockContentSpan.fallbackRange(
            at: index, in: blocks, text: attributedText.string as NSString, bounds: bounds
          ) else { continue }
          if index > 0 { height += blockSpacing }
          let fallback = InlineProtocol.BlockText.with {
            $0.offset = Int64(range.lowerBound)
            $0.length = Int64(range.count)
          }
          if !appendText(
            fallback,
            role: .paragraph,
            path: BlockContentPath(parent.components + [.block(index)]),
            x: x,
            width: width,
            inheritedDirection: inheritedDirection,
            capturesTrailingLine: parent.components.isEmpty && index == blocks.count - 1
          ) {
            restore(saved, claimedActionIDs: claimed)
          }
        }
      }
      return true
    }

    /// A block range's text, trimmed; nil when it's out of bounds or blank.
    private func plainText(_ text: InlineProtocol.BlockText) -> String? {
      let offset = Int(text.offset)
      let length = Int(text.length)
      guard offset >= 0, length > 0, offset <= attributedText.length,
            length <= attributedText.length - offset
      else { return nil }
      let string = (attributedText.string as NSString)
        .substring(with: NSRange(location: offset, length: length))
        .trimmingCharacters(in: .whitespacesAndNewlines)
      return string.isEmpty ? nil : string
    }

    /// Whitespace between two sibling blocks, from the chat spacing scale. Gaps
    /// between text blocks add back the line spacing the earlier one drops after
    /// its last line, so they match the same gap in plain text.
    private func gap(
      before block: InlineProtocol.Block,
      after previous: InlineProtocol.Block,
      parent: BlockContentPath
    ) -> CGFloat {
      let space: ChatTypography.Space
      if Self.isList(block), case .listItem? = parent.components.last {
        space = .listItem
      } else if Self.isHeading(block) {
        space = .headingAbove
      } else if Self.isHeading(previous) {
        space = .headingBelow
      } else if Self.isParagraph(block), Self.isParagraph(previous) {
        space = .paragraph
      } else {
        space = .block
      }
      let base = ChatTypography.space(space, at: baseFontSize)
      // Same spacing the text blocks' own lines use, so the gap reads as plain text's.
      return Self.isText(block) && Self.isText(previous)
        ? base + MessageTextTypography.lineSpacing(fontSize: baseFontSize)
        : base
    }

    private static func isHeading(_ block: InlineProtocol.Block) -> Bool {
      if case .heading? = block.kind { return true }
      return false
    }

    private static func isParagraph(_ block: InlineProtocol.Block) -> Bool {
      if case .paragraph? = block.kind { return true }
      return false
    }

    private static func isList(_ block: InlineProtocol.Block) -> Bool {
      if case .list? = block.kind { return true }
      return false
    }

    private static func isText(_ block: InlineProtocol.Block) -> Bool {
      isHeading(block) || isParagraph(block) || isList(block)
    }

    /// Blocks with their own fill that reads as a card inside the bubble.
    private static func isFilled(_ block: InlineProtocol.Block) -> Bool {
      if case .quote? = block.kind { return true }
      if case .code? = block.kind { return true }
      return false
    }

    private mutating func layout(
      blockAt index: Int,
      of blocks: [InlineProtocol.Block],
      parent: BlockContentPath,
      x: CGFloat,
      width: CGFloat,
      depth: Int,
      inheritedDirection: Bool?,
      fullBleedContainer: (x: CGFloat, width: CGFloat)?
    ) -> Bool {
      let block = blocks[index]
      let isRoot = parent.components.isEmpty
      if index == 0 {
        // A heading sits visually high and a filled block flush with the bubble's
        // top; give either a little room so it is inset like the bubble's sides.
        if isRoot, Self.isHeading(block) || Self.isFilled(block) {
          height += ChatTypography.space(.bubbleEdge, at: baseFontSize)
        }
      } else {
        height += gap(before: block, after: blocks[index - 1], parent: parent)
      }
      let path = BlockContentPath(parent.components + [.block(index)])
      let isTerminalRoot = isRoot && index == blocks.count - 1
      defer {
        if isTerminalRoot, Self.isFilled(block) {
          height += ChatTypography.space(.bubbleEdge, at: baseFontSize)
        }
      }
      return layout(
        block: block,
        path: path,
        x: x,
        width: width,
        depth: depth,
        inheritedDirection: inheritedDirection,
        fullBleedContainer: fullBleedContainer,
        isTerminalRoot: isTerminalRoot
      )
    }

    private mutating func layout(
      block: InlineProtocol.Block,
      path: BlockContentPath,
      x: CGFloat,
      width: CGFloat,
      depth: Int,
      inheritedDirection: Bool? = nil,
      fullBleedContainer: (x: CGFloat, width: CGFloat)? = nil,
      isTerminalRoot: Bool = false
    ) -> Bool {
      guard let kind = block.kind else { return false }
      switch kind {
      case let .math(text):
        return appendMath(text, path: path, x: x, width: width)
      case let .paragraph(text):
        return appendText(
          text,
          role: .paragraph,
          path: path,
          x: x,
          width: width,
          inheritedDirection: inheritedDirection
        )
      case let .heading(heading):
        guard heading.hasText else { return false }
        return appendText(
          heading.text,
          role: .heading(level: Int(heading.level)),
          path: path,
          x: x,
          width: width,
          inheritedDirection: inheritedDirection
        )
      case let .code(code):
        guard code.hasText else { return false }
        return appendCode(code, path: path, x: x, width: width)
      case let .list(list):
        return layout(
          list: list,
          path: path,
          x: x,
          width: width,
          depth: depth + 1,
          inheritedDirection: inheritedDirection
        )
      case .separator:
        let frame = CGRect(x: x, y: height + 4, width: width, height: 1)
        nodes.append(.init(path: path, frame: frame, kind: .separator))
        recordMeasuredFrame(
          CGRect(x: x, y: frame.minY, width: min(width, 120), height: frame.height)
        )
        height = frame.maxY + 4
        return true
      case let .image(image):
        let size = imageSize(image, availableWidth: width)
        let frame = CGRect(x: x, y: height, width: size.width, height: size.height)
        let imageNode = RichBlockLayoutPlan.ImageNode(path: path, frame: frame, state: imageState(image))
        nodes.append(.init(path: path, frame: frame, kind: .image(imageNode)))
        recordMeasuredFrame(frame)
        height = frame.maxY
        return true
      case let .album(album):
        let container = fullBleedContainer ?? (x: x, width: width)
        claimMaximumWidth()
        return appendAlbum(album, path: path, x: container.x, width: container.width)
      case let .disclosure(disclosure):
        guard disclosure.hasSummary else { return false }
        let direction = disclosure.hasIsRtl ? disclosure.isRtl : inheritedDirection
        let expanded = disclosureOverrides[path] ?? (disclosure.hasInitiallyOpen && disclosure.initiallyOpen)
        let decoration = disclosureDecoration(disclosure, width: width)
        guard appendText(
          disclosure.summary,
          role: .disclosureSummary(
            progress: disclosure.kind == .progress || decoration?.value.status == .running,
            expanded: expanded,
            activity: RichBlockActivityKind(disclosure.activityKind),
            isEmpty: disclosure.children.isEmpty
          ),
          path: path,
          x: x,
          width: max(1, width - (decoration?.reservedWidth ?? 0)),
          inheritedDirection: direction
        ) else { return false }
        if let decoration {
          // The summary measured against the narrower width; the row keeps the
          // full container so status and meta trail the chevron.
          let index = nodes.count - 1
          if case var .text(text) = nodes[index].kind {
            text.disclosure = decoration.value
            nodes[index].kind = .text(text)
          }
          var frame = nodes[index].frame
          frame.size.width = min(width, frame.width + decoration.reservedWidth)
          frame.origin.x = x
          recordMeasuredFrame(frame)
          if trailingAnchoredMinX[index] != nil { frame.origin.x = x + width - frame.width }
          nodes[index].frame = frame
        }
        guard expanded, !disclosure.children.isEmpty else { return true }
        height += blockSpacing
        return layout(
          blocks: disclosure.children,
          parent: path,
          x: x,
          width: width,
          depth: depth + 1,
          inheritedDirection: direction,
          fullBleedContainer: fullBleedContainer,
          bounds: childBounds[path]
        )
      case let .footer(text):
        return appendText(
          text,
          role: .footer,
          path: path,
          x: x,
          width: width,
          inheritedDirection: inheritedDirection,
          capturesTrailingLine: isTerminalRoot
        )
      case let .quote(quote):
        return layout(
          quote: quote,
          path: path,
          x: x,
          width: width,
          depth: depth + 1,
          inheritedDirection: inheritedDirection
        )
      case let .table(table):
        let container = fullBleedContainer ?? (x: x, width: width)
        let edgeInset = contentHorizontalInset > 0 ? min(4, contentHorizontalInset) : 0
        claimMaximumWidth()
        return appendTable(
          table,
          path: path,
          x: container.x + edgeInset,
          width: max(1, container.width - edgeInset * 2),
          inheritedDirection: inheritedDirection
        )
      case let .fields(fields):
        return appendFields(fields, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      case let .steps(steps):
        return appendSteps(steps, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      case let .callout(callout):
        return layout(
          callout: callout,
          path: path,
          x: x,
          width: width,
          depth: depth + 1,
          inheritedDirection: inheritedDirection
        )
      case let .meter(meter):
        return appendMeter(meter, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      case let .diff(diff):
        return appendDiff(diff, path: path, x: x, width: width)
      case let .form(form):
        return appendForm(form, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      case let .widget(widget):
        // With widgets off, the widget shows its fallback text, like an unknown kind.
        guard let widgetLayout else { return false }
        return appendWidget(widget, layout: widgetLayout, path: path, x: x, width: width)
      case let .planProposal(plan):
        return layout(planProposal: plan, path: path, x: x, width: width, depth: depth + 1, inheritedDirection: inheritedDirection)
      case let .approval(approval):
        return layout(approval: approval, path: path, x: x, width: width, depth: depth + 1, inheritedDirection: inheritedDirection)
      case let .review(review):
        return appendReview(review, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      case let .taskSuggestion(task):
        return layout(taskSuggestion: task, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      case let .nextStep(step):
        return layout(nextStep: step, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      case let .promptSuggestions(prompts):
        return appendPromptChips(prompts, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      case let .embed(embed):
        return layout(embed: embed, path: path, x: x, width: width, inheritedDirection: inheritedDirection)
      }
    }

    private mutating func layout(
      list: InlineProtocol.BlockList,
      path: BlockContentPath,
      x: CGFloat,
      width: CGFloat,
      depth: Int,
      inheritedDirection: Bool?
    ) -> Bool {
      guard !list.items.isEmpty, list.items.count <= 1_024,
            list.kind == .ordered || list.kind == .unordered
      else { return false }
      let firstOrdinal = list.kind == .ordered && list.hasStart ? list.start : 1
      guard (0 ... 999_999_999).contains(firstOrdinal) else { return false }
      let lastOrdinal = firstOrdinal + Int64(max(0, list.items.count - 1))
      let markerWidth = RichBlockListMetrics.markerWidth(
        ordered: list.kind == .ordered,
        lastOrdinal: lastOrdinal,
        baseFontSize: baseFontSize
      )
      let listIsRTL = list.hasIsRtl ? list.isRtl : (inheritedDirection ?? false)
      let isNested = path.components.contains { component in
        if case .listItem = component { return true }
        return false
      }
      let logicalInset = ChatTypography.space(.listInset, at: baseFontSize)
        + (isNested ? RichBlockListMetrics.nestedIndent : 0)
      let listWidth = max(1, width - logicalInset)
      let childWidth = max(1, listWidth - markerWidth)
      for (itemIndex, item) in list.items.enumerated() {
        if itemIndex > 0 {
          height += ChatTypography.space(.listItem, at: baseFontSize)
            + MessageTextTypography.lineSpacing(fontSize: baseFontSize)
        }
        // Each item reads in its own direction, so its marker sits on its own leading side.
        let isRTL = BlockContentDirection.direction(of: item) ?? listIsRTL
        let listX = isRTL ? x : x + logicalInset
        let itemPath = BlockContentPath(path.components + [.listItem(itemIndex)])
        let marker = if item.hasChecked {
          item.checked ? "☑" : "☐"
        } else if list.kind == .ordered {
          "\(firstOrdinal + Int64(itemIndex))."
        } else {
          "•"
        }
        let markerHeight = RichBlockListMetrics.markerHeight(baseFontSize: baseFontSize)
        let markerFrame = CGRect(
          x: isRTL ? listX + childWidth : listX,
          y: height,
          width: markerWidth,
          height: markerHeight
        )
        nodes.append(.init(
          path: itemPath,
          frame: markerFrame,
          kind: .text(.init(
            rangeOffset: 0,
            rangeLength: 0,
            role: .listMarker,
            literal: marker,
            isRTL: isRTL
          ))
        ))
        recordMeasuredFrame(markerFrame)
        let itemStart = height
        guard layout(
          blocks: item.children,
          parent: itemPath,
          x: isRTL ? listX : listX + markerWidth,
          width: childWidth,
          depth: depth,
          inheritedDirection: isRTL,
          fullBleedContainer: nil,
          bounds: BlockContentSpan.itemBounds(at: itemIndex, in: list, bounds: childBounds[path])
        ) else { return false }
        height = max(height, itemStart + markerHeight)
      }
      return true
    }

    private mutating func appendCode(
      _ code: InlineProtocol.BlockCode,
      path: BlockContentPath,
      x: CGFloat,
      width: CGFloat
    ) -> Bool {
      guard let attributed = codeText(code.text) else { return false }
      let lineCount = max(1, attributed.string.components(separatedBy: .newlines).count)
      let language = code.hasLanguage && !code.language.isEmpty ? code.language : nil
      let hasLanguage = language != nil
      let gutterWidth = language == nil ? 0 : RichBlockCodeMetrics.gutterWidth(lineCount: lineCount)
      let bodyWidth = RichBlockCodeMetrics.bodyWidth(
        containerWidth: width,
        gutterWidth: gutterWidth,
        hasLanguage: hasLanguage
      )
      let bodyHeight = textHeight(attributed, width: bodyWidth)
      let frame = CGRect(
        x: x,
        y: height,
        width: width,
        height: RichBlockCodeMetrics.totalHeight(bodyHeight: bodyHeight, hasLanguage: hasLanguage)
      )
      nodes.append(.init(
        path: path,
        frame: frame,
        kind: .code(.init(
          rangeOffset: Int(code.text.offset),
          rangeLength: Int(code.text.length),
          language: language,
          gutterWidth: gutterWidth,
          lineCount: lineCount
        ))
      ))
      claimMaximumWidth()
      height = frame.maxY
      return true
    }

    private mutating func layout(
      quote: InlineProtocol.BlockQuote,
      path: BlockContentPath,
      x: CGFloat,
      width: CGFloat,
      depth: Int,
      inheritedDirection: Bool?
    ) -> Bool {
      guard !quote.children.isEmpty else { return false }
      let isRTL = quote.hasIsRtl ? quote.isRtl : (inheritedDirection ?? false)
      let startY = height
      let decorationIndex = nodes.count
      nodes.append(.init(
        path: path,
        frame: CGRect(x: x, y: startY, width: width, height: 0),
        kind: .quote(.init(isRTL: isRTL))
      ))
      let quoteMetrics = RichBlockQuoteMetrics(baseFontSize: baseFontSize)
      height += quoteMetrics.verticalInset
      let contentX = x + (isRTL ? quoteMetrics.trailingInset : quoteMetrics.leadingInset)
      let precedingMaxX = measuredMaxX
      measuredMaxX = 0
      guard layout(
        blocks: quote.children,
        parent: path,
        x: contentX,
        width: max(1, width - quoteMetrics.leadingInset - quoteMetrics.trailingInset),
        depth: depth,
        inheritedDirection: isRTL,
        fullBleedContainer: nil,
        bounds: childBounds[path]
      ) else { return false }
      let quotedContentMaxX = measuredMaxX
      let endingInset = isRTL
        ? quoteMetrics.leadingInset
        : quoteMetrics.trailingInset
      measuredMaxX = max(precedingMaxX, quotedContentMaxX + endingInset)
      height += quoteMetrics.verticalInset
      nodes[decorationIndex].frame.size.height = max(1, height - startY)
      return true
    }

    private mutating func appendTable(
      _ table: InlineProtocol.BlockTable,
      path: BlockContentPath,
      x: CGFloat,
      width: CGFloat,
      inheritedDirection: Bool?
    ) -> Bool {
      guard let firstRow = table.rows.first, !firstRow.cells.isEmpty else { return false }
      let columnCount = firstRow.cells.count
      guard table.rows.allSatisfy({ $0.cells.count == columnCount }) else { return false }
      guard table.rows.count <= RichBlockLayoutPlanner.maxTableCells / columnCount else { return false }
      let isRTL = table.hasIsRtl ? table.isRtl : (inheritedDirection ?? false)
      let alignments = (0 ..< columnCount).map { index in
        tableAlignment(
          index < table.alignments.count ? table.alignments[index] : .unspecified,
          isRTL: isRTL
        )
      }
      var minimumColumnWidths = Array(repeating: CGFloat(1), count: columnCount)
      var maximumColumnWidths = Array(repeating: CGFloat(1), count: columnCount)
      // Styled once here and reused for the row heights below.
      var styledCells: [NSAttributedString] = []
      styledCells.reserveCapacity(table.rows.count * columnCount)
      for (rowIndex, row) in table.rows.enumerated() {
        for (column, cell) in row.cells.enumerated() {
          guard let text = RichBlockLayoutPlanner.styledTableText(
            attributedText,
            offset: Int(cell.offset),
            length: Int(cell.length),
            baseFontSize: baseFontSize,
            isRTL: isRTL,
            alignment: alignments[column],
            isHeader: rowIndex == 0,
            math: math
          ) else { return false }
          styledCells.append(text)
          let intrinsic = tableCellWidths.value(for: text, width: 0) {
            TableCellWidths(
              widestToken: minimumUnbreakableTextWidth(text),
              natural: text.boundingRect(
                with: CGSize(
                  width: CGFloat.greatestFiniteMagnitude,
                  height: CGFloat.greatestFiniteMagnitude
                ),
                options: [.usesLineFragmentOrigin, .usesFontLeading]
              ).width
            )
          }
          let minimumCellWidth = ceil(
            max(baseFontSize, intrinsic.widestToken) + Self.tableHorizontalPadding * 2
          )
          let maximumCellWidth = max(
            minimumCellWidth,
            min(
              max(1, width),
              ceil(intrinsic.natural) + Self.tableHorizontalPadding * 2
            )
          )
          minimumColumnWidths[column] = max(minimumColumnWidths[column], minimumCellWidth)
          maximumColumnWidths[column] = max(maximumColumnWidths[column], maximumCellWidth)
        }
      }
      let columnWidths = allocateTableColumnWidths(
        minimum: minimumColumnWidths,
        maximum: maximumColumnWidths,
        viewportWidth: width
      )
      let contentWidth = columnWidths.reduce(0, +)

      var cells: [RichBlockLayoutPlan.TableNode.Cell] = []
      var rowY: CGFloat = 0
      for (rowIndex, row) in table.rows.enumerated() {
        let isHeader = rowIndex == 0
        var rowHeight = max(32, baseFontSize + Self.tableVerticalPadding * 2)
        for column in row.cells.indices {
          let text = styledCells[rowIndex * columnCount + column]
          rowHeight = max(
            rowHeight,
            textHeight(text, width: max(1, columnWidths[column] - Self.tableHorizontalPadding * 2))
              + Self.tableVerticalPadding * 2
          )
        }
        var cellX: CGFloat = 0
        for (column, cell) in row.cells.enumerated() {
          // Right-to-left tables put the first column on the right, as on iOS.
          let x = isRTL ? contentWidth - cellX - columnWidths[column] : cellX
          cells.append(.init(
            rangeOffset: Int(cell.offset),
            rangeLength: Int(cell.length),
            frame: CGRect(x: x, y: rowY, width: columnWidths[column], height: ceil(rowHeight)),
            alignment: alignments[column],
            isHeader: isHeader
          ))
          cellX += columnWidths[column]
        }
        rowY += ceil(rowHeight)
      }
      let frame = CGRect(x: x, y: height, width: width, height: rowY)
      nodes.append(.init(
        path: path,
        frame: frame,
        kind: .table(.init(cells: cells, contentWidth: contentWidth, isRTL: isRTL))
      ))
      height = frame.maxY
      return true
    }

    private func minimumUnbreakableTextWidth(_ text: NSAttributedString) -> CGFloat {
      guard text.length > 0, let whitespaceExpression = Self.whitespaceExpression else { return 0 }
      let tokenLines = NSMutableAttributedString(attributedString: text)
      whitespaceExpression.replaceMatches(
        in: tokenLines.mutableString,
        range: NSRange(location: 0, length: tokenLines.length),
        withTemplate: "\n"
      )
      // Only the widest line is read, which comes from the layout manager.
      return Self.layoutText(
        tokenLines,
        width: CGFloat.greatestFiniteMagnitude,
        singleLine: false,
        boundingHeight: false
      ).maxLineUsedWidth
    }

    private func allocateTableColumnWidths(
      minimum: [CGFloat],
      maximum: [CGFloat],
      viewportWidth: CGFloat
    ) -> [CGFloat] {
      guard minimum.count == maximum.count, !minimum.isEmpty else { return [] }
      let resolvedMinimum = zip(minimum, maximum).map { min($0.0, $0.1) }
      let resolvedMaximum = zip(resolvedMinimum, maximum).map { max($0.0, $0.1) }
      let minimumTotal = resolvedMinimum.reduce(0, +)
      let maximumTotal = resolvedMaximum.reduce(0, +)

      if minimumTotal >= viewportWidth {
        return resolvedMinimum
      }

      var widths: [CGFloat]
      var distributable: CGFloat
      var weights: [CGFloat]
      if maximumTotal <= viewportWidth {
        widths = resolvedMaximum
        distributable = viewportWidth - maximumTotal
        weights = resolvedMaximum
      } else {
        widths = resolvedMinimum
        distributable = viewportWidth - minimumTotal
        weights = zip(resolvedMinimum, resolvedMaximum).map { max(0, $0.1 - $0.0) }
      }

      var remainingWeight = weights.reduce(0, +)
      for index in widths.indices {
        let remainingCount = widths.count - index
        let growth: CGFloat
        if remainingWeight > 0 {
          growth = weights[index] == remainingWeight
            ? distributable
            : floor(distributable * weights[index] / remainingWeight)
        } else {
          growth = floor(distributable / CGFloat(remainingCount))
        }
        widths[index] += max(0, growth)
        distributable -= max(0, growth)
        remainingWeight -= weights[index]
      }
      if distributable > 0, let last = widths.indices.last {
        widths[last] += distributable
      }
      return widths
    }

    private func tableAlignment(
      _ alignment: InlineProtocol.BlockTable.Alignment,
      isRTL: Bool
    ) -> RichBlockLayoutPlan.TableAlignment {
      switch alignment {
      case .left:
        .left
      case .center:
        .center
      case .right:
        .right
      case .unspecified, .UNRECOGNIZED:
        isRTL ? .right : .left
      }
    }

    private func codeText(_ text: InlineProtocol.BlockText) -> NSAttributedString? {
      let range = NSRange(location: Int(text.offset), length: Int(text.length))
      guard range.location >= 0,
            range.length >= 0,
            range.location <= attributedText.length,
            range.length <= attributedText.length - range.location
      else { return nil }
      let paragraph = NSMutableParagraphStyle()
      paragraph.baseWritingDirection = .leftToRight
      paragraph.alignment = .left
      return NSAttributedString(
        string: (attributedText.string as NSString).substring(with: range),
        attributes: [
          .font: RichBlockCodeMetrics.bodyFont,
          .foregroundColor: NSColor.labelColor,
          .paragraphStyle: paragraph,
        ]
      )
    }

    private mutating func appendMath(_ text: InlineProtocol.BlockText, path: BlockContentPath, x: CGFloat, width: CGFloat) -> Bool {
      guard text.offset >= 0, text.length > 0, text.offset <= Int64(attributedText.length),
            text.length <= Int64(attributedText.length) - text.offset else { return false }
      let range = NSRange(location: Int(text.offset), length: Int(text.length))
      if let image = math.image(for: range) {
        let imageSize = CGSize(width: image.width, height: image.height)
        let frame = CGRect(x: x, y: height, width: min(width, max(40, image.width)),
                           height: ceil(max(baseFontSize * 1.25, image.height)))
        nodes.append(.init(path: path, frame: frame, kind: .math(.init(range: range, imageSize: imageSize))))
        recordMeasuredFrame(frame)
        height = frame.maxY
      } else {
        guard appendText(
          text, role: .paragraph, path: path, x: x, width: width, inheritedDirection: false, drawnByTextNode: false
        )
        else { return false }
        nodes[nodes.count - 1].kind = .math(.init(range: range, imageSize: nil))
      }
      trailingTextLine = nil
      return true
    }

    mutating func appendText(
      _ text: InlineProtocol.BlockText,
      role: RichBlockTextRole,
      path: BlockContentPath,
      x: CGFloat,
      width: CGFloat,
      inset: CGFloat = 0,
      inheritedDirection: Bool? = nil,
      capturesTrailingLine: Bool = false,
      drawnByTextNode: Bool = true
    ) -> Bool {
      let isRTL = text.hasIsRtl ? text.isRtl : (inheritedDirection ?? false)
      let disclosureActivity: RichBlockActivityKind? = if case let .disclosureSummary(_, _, activity, _) = role {
        activity
      } else {
        nil
      }
      let disclosureHasChevron = if case let .disclosureSummary(_, _, _, isEmpty) = role {
        !isEmpty
      } else {
        false
      }
      let renderedTextWidth: CGFloat = if case .disclosureSummary = role {
        RichBlockDisclosureMetrics.titleViewportWidth(
          containerWidth: width,
          hasActivityIcon: disclosureActivity != nil,
          hasChevron: disclosureHasChevron
        )
      } else {
        width
      }
      guard let attributed = RichBlockLayoutPlanner.styledText(
        attributedText,
        offset: Int(text.offset),
        length: Int(text.length),
        role: role,
        baseFontSize: baseFontSize,
        isRTL: isRTL,
        math: math,
        maximumWidth: max(1, renderedTextWidth - inset * 2)
      ) else { return false }
      let measuredWidth = max(1, renderedTextWidth - inset * 2)
      let singleLine = if case .disclosureSummary = role {
        true
      } else {
        false
      }
      // Text nodes draw in a layer from a Core Text layout when they can; disclosure titles and list markers have
      // their own views.
      let layerText: Bool = switch role {
      case .disclosureSummary, .listMarker: false
      default: drawnByTextNode
      }
      let measurement = measureText(attributed, width: measuredWidth, singleLine: singleLine, layerText: layerText)
      let measuredHeight = measurement.height
      let accessoryWidth: CGFloat = if case .disclosureSummary = role {
        (disclosureHasChevron
          ? RichBlockDisclosureMetrics.preferredChevronSide + RichBlockDisclosureMetrics.titleChevronGap
          : 0)
          + (disclosureActivity == nil
            ? 0
            : RichBlockDisclosureMetrics.activityIconSide
              + RichBlockDisclosureMetrics.activityTitleGap)
      } else {
        0
      }
      let compactWidth = min(
        width,
        max(1, measurement.maxLineUsedWidth + inset * 2 + accessoryWidth)
      )
      let leadingFrame = CGRect(
        x: x,
        y: height,
        width: compactWidth,
        height: max(measuredHeight + inset * 2, baseFontSize + inset * 2)
      )
      // Right-to-left prose and section titles hug the trailing edge. They measure as if leading, so a
      // short line doesn't widen the bubble; `normalizeFlexibleFrames` moves them with the edge.
      var frame = leadingFrame
      if isRTL {
        frame.origin.x = x + width - compactWidth
        trailingAnchoredMinX[nodes.count] = x
      }
      nodes.append(.init(
        path: path,
        frame: frame,
        kind: .text(.init(
          rangeOffset: Int(text.offset),
          rangeLength: Int(text.length),
          role: role,
          literal: nil,
          isRTL: isRTL
        ))
      ))
      recordMeasuredFrame(leadingFrame)
      height = frame.maxY
      if capturesTrailingLine {
        // A footer's lines are lower than the time beside them, which then reaches the line above as well.
        let usedWidth = role == .footer ? measurement.lastTwoLinesUsedWidth : measurement.lastLineUsedWidth
        trailingTextLine = .init(
          usedWidth: usedWidth + contentHorizontalInset * 2,
          height: measurement.lastLineHeight,
          isRTL: isRTL
        )
      }
      return true
    }

    private mutating func appendAlbum(
      _ album: InlineProtocol.BlockAlbum,
      path: BlockContentPath,
      x: CGFloat,
      width: CGFloat
    ) -> Bool {
      guard !album.images.isEmpty, album.images.count <= 10 else { return false }
      var itemX: CGFloat = 0
      let items = album.images.enumerated().map { index, image in
        let itemPath = BlockContentPath(path.components + [.albumImage(index)])
        let ratio = imageAspectRatio(image)
        let itemWidth = min(max(96, Self.albumHeight * ratio), 220)
        defer { itemX += itemWidth + Self.albumItemSpacing }
        return RichBlockLayoutPlan.ImageNode(
          path: itemPath,
          frame: CGRect(x: itemX, y: 0, width: itemWidth, height: Self.albumHeight),
          state: imageState(image)
        )
      }
      let frame = CGRect(x: x, y: height, width: width, height: Self.albumHeight)
      nodes.append(.init(path: path, frame: frame, kind: .album(.init(items: items))))
      height = frame.maxY
      return true
    }

    func textHeight(_ text: NSAttributedString, width: CGFloat) -> CGFloat {
      measureText(text, width: width).height
    }

    /// `layerText`: the text is drawn by a text node, which draws it in a layer from a Core Text layout when
    /// `RichBlockLayerText` says so; it is then measured with that same layout, so lines break where they are drawn.
    func measureText(
      _ text: NSAttributedString,
      width: CGFloat,
      singleLine: Bool = false,
      layerText: Bool = false
    ) -> TextMeasurement {
      let resolvedWidth = max(1, width)
      let coreText = layerText && RichBlockLayerText.draws(text, singleLine: singleLine)
      let raw = textMeasurements.value(for: text, width: resolvedWidth, singleLine: singleLine, layerText: coreText) {
        coreText
          ? Self.coreTextLayout(text, width: resolvedWidth)
          : Self.layoutText(text, width: resolvedWidth, singleLine: singleLine, boundingHeight: !singleLine)
      }
      return TextMeasurement(
        height: max(raw.height, ceil(baseFontSize * 1.25)),
        maxLineUsedWidth: raw.maxLineUsedWidth,
        lastLineUsedWidth: raw.lastLineUsedWidth,
        lastTwoLinesUsedWidth: raw.lastTwoLinesUsedWidth,
        lastLineHeight: raw.lastLineHeight
      )
    }

    /// The Core Text layout the text node's layer draws (`CoreTextMessageText.layout`): its lines' frames.
    private static func coreTextLayout(_ text: NSAttributedString, width: CGFloat) -> RawTextMeasurement {
      let layout = CoreTextMessageText.layout(text, isRtl: RichBlockLayerText.isRtl(text), width: width)
      let maxLineWidth = layout.lines.reduce(0) { max($0, $1.frame.width) }
      let last = layout.lines.last?.frame ?? .zero
      return RawTextMeasurement(
        height: ceil(layout.size.height),
        maxLineUsedWidth: ceil(maxLineWidth),
        lastLineUsedWidth: ceil(last.width),
        lastTwoLinesUsedWidth: ceil(layout.lines.suffix(2).reduce(0) { max($0, $1.frame.width) }),
        lastLineHeight: ceil(last.height)
      )
    }

    /// Wrapped height comes from `boundingRect`, everything else from the layout
    /// manager. The two disagree for some scripts (Thai and Devanagari lines
    /// come out taller in the layout manager), so both stay as they were; single
    /// lines never read `boundingRect`, so they skip it.
    /// Also measures a streaming code block's revealed lines (`RichBlockLayoutPlan.revealing`).
    static func layoutText(
      _ text: NSAttributedString,
      width: CGFloat,
      singleLine: Bool,
      boundingHeight: Bool
    ) -> RawTextMeasurement {
      let boundsHeight = boundingHeight
        ? text.boundingRect(
          with: CGSize(width: width, height: .greatestFiniteMagnitude),
          options: [.usesLineFragmentOrigin, .usesFontLeading]
        ).height
        : 0
      let storage = NSTextStorage(attributedString: text)
      let layoutManager = NSLayoutManager()
      let container = NSTextContainer(
        containerSize: CGSize(width: max(1, width), height: .greatestFiniteMagnitude)
      )
      container.lineFragmentPadding = 0
      container.maximumNumberOfLines = singleLine ? 1 : 0
      container.lineBreakMode = singleLine ? .byTruncatingTail : .byWordWrapping
      layoutManager.addTextContainer(container)
      storage.addLayoutManager(layoutManager)
      layoutManager.ensureLayout(for: container)
      var lastUsedRect = CGRect.zero
      var lineAboveUsedWidth: CGFloat = 0
      var maxLineUsedWidth: CGFloat = 0
      let glyphRange = layoutManager.glyphRange(for: container)
      layoutManager.enumerateLineFragments(forGlyphRange: glyphRange) { _, usedRect, _, _, _ in
        lineAboveUsedWidth = lastUsedRect.width
        lastUsedRect = usedRect
        maxLineUsedWidth = max(maxLineUsedWidth, usedRect.width)
      }
      return RawTextMeasurement(
        height: ceil(boundingHeight ? boundsHeight : layoutManager.usedRect(for: container).height),
        maxLineUsedWidth: ceil(maxLineUsedWidth),
        lastLineUsedWidth: ceil(lastUsedRect.width),
        lastTwoLinesUsedWidth: ceil(max(lineAboveUsedWidth, lastUsedRect.width)),
        lastLineHeight: ceil(lastUsedRect.height)
      )
    }

    private func imageSize(_ image: InlineProtocol.BlockImage, availableWidth: CGFloat) -> CGSize {
      let maximumSize = CGSize(width: min(availableWidth, 420), height: 420)
      let naturalSize = imageDimensions(image) ?? CGSize(width: 240, height: 180)
      guard naturalSize.width > 0, naturalSize.height > 0 else {
        return CGSize(width: min(maximumSize.width, 240), height: min(maximumSize.height, 180))
      }
      let scale = min(
        1,
        min(
          maximumSize.width / naturalSize.width,
          maximumSize.height / naturalSize.height
        )
      )
      return CGSize(
        width: max(1, floor(naturalSize.width * scale)),
        height: max(1, floor(naturalSize.height * scale))
      )
    }

    private func imageAspectRatio(_ image: InlineProtocol.BlockImage) -> CGFloat {
      guard let dimensions = imageDimensions(image) else { return 4 / 3 }
      return min(max(dimensions.width / dimensions.height, 0.2), 5)
    }

    private func imageDimensions(_ image: InlineProtocol.BlockImage) -> CGSize? {
      let dimensions: (UInt32, UInt32)? = switch image.state {
      case let .pending(pending)?:
        pending.hasDimensions ? (pending.dimensions.width, pending.dimensions.height) : nil
      case let .ready(photo)?:
        photo.sizes.max { lhs, rhs in Int(lhs.w) * Int(lhs.h) < Int(rhs.w) * Int(rhs.h) }
          .map { (UInt32(max($0.w, 0)), UInt32(max($0.h, 0))) }
      case let .unavailable(unavailable)?:
        unavailable.hasDimensions ? (unavailable.dimensions.width, unavailable.dimensions.height) : nil
      case nil:
        nil
      }
      guard let dimensions, dimensions.0 > 0, dimensions.1 > 0 else { return nil }
      return CGSize(width: CGFloat(dimensions.0), height: CGFloat(dimensions.1))
    }

    private func imageState(_ image: InlineProtocol.BlockImage) -> RichBlockLayoutPlan.ImageNode.State {
      switch image.state {
      case .pending?:
        return .pending
      case let .ready(photo)?:
        let storedPhoto = Photo.from(proto: photo)
        let localID = storedPhoto.id ?? storedPhoto.photoId
        let sizes = photo.sizes.map { PhotoSize.from(proto: $0, photoId: localID) }
        return .ready(PhotoInfo(photo: storedPhoto, sizes: sizes))
      case .unavailable?, nil:
        return .unavailable
      }
    }
  }
}
