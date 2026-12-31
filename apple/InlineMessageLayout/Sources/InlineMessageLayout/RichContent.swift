import CoreGraphics
import Foundation

/// A rich message as a tree of blocks. Text arrives styled by the host (fonts, colors, links);
/// the planner only measures and places it.
public indirect enum RichBlock: Hashable, Sendable {
  case text(MessageText, role: RichTextRole)
  case list(RichList)
  case quote(children: [RichBlock], isRightToLeft: Bool)
  case code(RichCode)
  case table(RichTable)
  case separator
  case image(RichImage)
  case album([RichImage])
  case disclosure(RichDisclosure)
  // Agent blocks. Each protocol kind has its own input; the planner lays each out its own way.
  case steps(RichSteps)
  case fields(RichFields)
  case callout(RichCallout)
  case meter(RichMeter)
  case diff(RichDiff)
  case planProposal(RichPlanProposal)
  case approval(RichApproval)
  case review(RichReview)
  case taskSuggestion(RichTaskSuggestion)
  /// A card for another thread.
  case embed(RichEmbed)
  case nextStep(RichNextStep)
  case promptSuggestions(RichPromptSuggestions)
  case form(RichForm)
  case page(RichPage)
}

public enum RichTextRole: Hashable, Sendable {
  case paragraph
  case heading(level: Int)
  case footer
}

/// A list marker the host draws as a shape instead of its text.
public enum RichListSymbol: Hashable, Sendable {
  case bullet
  case checkbox(isChecked: Bool)
}

public struct RichList: Hashable, Sendable {
  public struct Item: Hashable, Sendable {
    /// "•", "3." or a checkbox, styled like the body text. Symbols are still measured by it,
    /// so the marker column keeps its width.
    public var marker: MessageText
    /// Drawn in place of `marker`'s text when set.
    public var symbol: RichListSymbol?
    public var children: [RichBlock]
    /// The item's own direction, which places its marker; nil follows the list.
    public var isRightToLeft: Bool?

    public init(marker: MessageText, symbol: RichListSymbol? = nil, children: [RichBlock], isRightToLeft: Bool? = nil) {
      self.marker = marker
      self.symbol = symbol
      self.children = children
      self.isRightToLeft = isRightToLeft
    }
  }

  public var items: [Item]
  public var isRightToLeft: Bool

  public init(items: [Item], isRightToLeft: Bool = false) {
    self.items = items
    self.isRightToLeft = isRightToLeft
  }
}

/// Code never wraps; its box spans the content width and scrolls sideways.
public struct RichCode: Hashable, Sendable {
  public var text: MessageText
  /// "1\n2\n…" for the gutter, or nil for no line numbers.
  public var lineNumbers: MessageText?
  /// The language name for the header, or nil for no header.
  public var languageLabel: MessageText?
  /// The language identifier as written, for the host's syntax colors.
  public var language: String?

  public init(text: MessageText, lineNumbers: MessageText? = nil, languageLabel: MessageText? = nil, language: String? = nil) {
    self.text = text
    self.lineNumbers = lineNumbers
    self.languageLabel = languageLabel
    self.language = language
  }
}

public struct RichTable: Hashable, Sendable {
  public enum Alignment: Hashable, Sendable {
    case leading
    case center
    case trailing
  }

  /// The first row is the header. Every row has the same number of cells.
  public var rows: [[MessageText]]
  /// Per column; missing columns use `leading`.
  public var alignments: [Alignment]
  public var isRightToLeft: Bool

  public init(rows: [[MessageText]], alignments: [Alignment] = [], isRightToLeft: Bool = false) {
    self.rows = rows
    self.alignments = alignments
    self.isRightToLeft = isRightToLeft
  }
}

public struct RichImage: Hashable, Sendable {
  public var id: String
  /// Pixel size when known; images without one reserve a 240×180 slot.
  public var size: CGSize?

  public init(id: String, size: CGSize?) {
    self.id = id
    self.size = size
  }
}

public struct RichDisclosure: Hashable, Sendable {
  public var summary: MessageText
  public var children: [RichBlock]
  public var isExpanded: Bool
  public var isInProgress: Bool
  public var hasActivityIcon: Bool
  public var isRightToLeft: Bool
  /// A working row's live time, right after the summary: "Working 2m 12s".
  public var elapsed: RichElapsed?
  /// The bot's trailing detail after the summary: "exit 1 · 12s", "+12 −3", "2 failed".
  public var meta: MessageText?
  /// The row's state. Running shimmers; waiting and cancelled get a glyph.
  public var status: RichStatus?
  /// SF Symbol for the row's kind of work (a terminal for a command), when it has one.
  public var activitySymbol: String?

  public init(
    summary: MessageText,
    children: [RichBlock],
    isExpanded: Bool,
    isInProgress: Bool = false,
    hasActivityIcon: Bool = false,
    isRightToLeft: Bool = false,
    elapsed: RichElapsed? = nil,
    meta: MessageText? = nil,
    status: RichStatus? = nil,
    activitySymbol: String? = nil
  ) {
    self.summary = summary
    self.children = children
    self.isExpanded = isExpanded
    self.isInProgress = isInProgress
    self.hasActivityIcon = hasActivityIcon
    self.isRightToLeft = isRightToLeft
    self.elapsed = elapsed
    self.meta = meta
    self.status = status
    self.activitySymbol = activitySymbol
  }

  /// Waiting and cancelled are what a reader must notice; running shows as the shimmer and
  /// done as plain text, as on macOS. A failed command is the agent's working detail, not
  /// something to worry the reader with, so it gets no glyph either.
  public var showsStatusGlyph: Bool {
    switch status {
    case .waiting?, .cancelled?: true
    default: false
    }
  }
}

/// A working row's live time. Layout only reserves its room; the row view counts.
public struct RichElapsed: Hashable, Sendable {
  /// When the work started.
  public var start: Date
  /// The widest the time gets, so ticking never relays out the message.
  public var reservedWidth: CGFloat

  public init(start: Date, reservedWidth: CGFloat) {
    self.start = start
    self.reservedWidth = reservedWidth
  }
}

/// Identity of a block in the tree: block indexes, with list items and table cells adding
/// their own index. Stable across updates, so nodes animate between layouts.
public struct RichPath: Hashable, Sendable, CustomStringConvertible {
  public var components: [Int]

  public init(_ components: [Int] = []) {
    self.components = components
  }

  public func appending(_ index: Int) -> RichPath {
    RichPath(components + [index])
  }

  public var description: String { components.map(String.init).joined(separator: ".") }
}

/// Spacing and sizes for rich content, phone-sized versions of the macOS renderer's.
public struct RichLayoutMetrics: Hashable, Sendable {
  public var blockSpacing: CGFloat = 8
  /// Extra space above a heading that follows other blocks.
  public var majorHeadingSpacing: CGFloat = 7
  public var minorHeadingSpacing: CGFloat = 5
  public var listItemSpacing: CGFloat = 4
  public var listLeadingInset: CGFloat = 3
  public var nestedListIndent: CGFloat = 3
  public var listMarkerGap: CGFloat = 6
  public var unorderedMarkerWidth: CGFloat = 16
  public var quoteLeadingInset: CGFloat = 9
  // Leaves room for the quote mark in the trailing top corner.
  public var quoteTrailingInset: CGFloat = 17
  public var quoteVerticalInset: CGFloat = 6
  public var codeHeaderHeight: CGFloat = 21
  public var codeHorizontalInset: CGFloat = 8
  public var codeHeaderBodyTopInset: CGFloat = 3
  public var codeBodyTopInset: CGFloat = 8
  public var codeBodyBottomInset: CGFloat = 9
  public var codeGutterTrailingInset: CGFloat = 4
  public var codeGutterGap: CGFloat = 12
  public var tableHorizontalPadding: CGFloat = 10
  public var tableVerticalPadding: CGFloat = 7
  public var tableMinimumRowHeight: CGFloat = 32
  public var separatorMargin: CGFloat = 4
  public var maximumImageSide: CGFloat = 420
  public var albumHeight: CGFloat = 126
  public var albumItemSpacing: CGFloat = 6
  public var disclosureChevronSide: CGFloat = 14
  public var disclosureChevronGap: CGFloat = 4
  public var disclosureActivitySide: CGFloat = 14
  public var disclosureActivityGap: CGFloat = 5
  /// About a space between a working row's summary and its live time.
  public var disclosureElapsedGap: CGFloat = 5
  public var disclosureStatusSide: CGFloat = 13
  /// Between the summary and its status glyph or meta.
  public var disclosureMetaGap: CGFloat = 6
  // Agent blocks.
  public var cardHorizontalInset: CGFloat = 12
  public var cardVerticalInset: CGFloat = 10
  public var cardCornerRadius: CGFloat = 12
  /// Between a card's header, body and buttons.
  public var cardSectionSpacing: CGFloat = 10
  /// Between lines inside one section, such as a title and its secondary line.
  public var cardLineSpacing: CGFloat = 3
  /// A leading glyph and the text after it.
  public var symbolGap: CGFloat = 8
  public var stepSpacing: CGFloat = 7
  /// A top-level task list's card.
  public var stepsCardHorizontalInset: CGFloat = 12
  public var stepsCardVerticalInset: CGFloat = 9
  public var stepsCardCornerRadius: CGFloat = 10
  public var fieldsLabelGap: CGFloat = 12
  public var fieldsRowSpacing: CGFloat = 4
  public var chipHorizontalPadding: CGFloat = 7
  public var chipVerticalPadding: CGFloat = 2
  public var chipSymbolGap: CGFloat = 3
  public var chipSpacing: CGFloat = 6
  public var buttonHorizontalPadding: CGFloat = 14
  public var buttonVerticalPadding: CGFloat = 8
  public var buttonMinimumHeight: CGFloat = 34
  public var buttonSpacing: CGFloat = 8
  public var suggestionHorizontalPadding: CGFloat = 12
  public var suggestionVerticalPadding: CGFloat = 7
  public var commandHorizontalInset: CGFloat = 9
  public var commandVerticalInset: CGFloat = 7
  /// A form option's preview shows at most this many lines.
  public var previewLineLimit = 16
  /// A typed form answer shows at most this many lines.
  public var answerLineLimit = 4
  public var meterBarHeight: CGFloat = 6
  public var meterBarGap: CGFloat = 6
  public var diffHeaderVerticalInset: CGFloat = 7
  public var diffBodyVerticalInset: CGFloat = 6
  public var diffHorizontalInset: CGFloat = 10
  public var reviewRowSpacing: CGFloat = 9
  /// Lines a task suggestion's brief shows before it ends in an ellipsis.
  public var briefLineLimit = 3
  /// Content past these limits falls back to plain text, as on the server.
  public var maximumDepth = 16
  public var maximumNodes = 2_048
  public var maximumTableCells = 256

  public init() {}
}

/// Rich content placed for one width. Frames are in the content's coordinates, y-down,
/// pixel-aligned.
public struct RichLayout: Sendable {
  public enum Node: Sendable {
    case text(TextLayout, role: RichTextRole)
    case marker(TextLayout, symbol: RichListSymbol?)
    case code(Code)
    /// A quote's rail and fill, behind its children.
    case quote(isRightToLeft: Bool)
    case separator
    case table(Table)
    case image(id: String)
    case album([AlbumItem])
    case disclosure(Disclosure)
    /// An agent block's own drawing: a task list, approval, review and the rest. Blocks with
    /// children (callouts, plans, approvals) sit behind them, like quotes.
    case card(Card)
    case diff(Diff)
    case page(Page)
  }

  public struct Code: Sendable {
    public var text: TextLayout
    public var textOrigin: CGPoint
    public var lineNumbers: TextLayout?
    public var lineNumbersOrigin: CGPoint
    public var languageLabel: TextLayout?
    public var languageLabelOrigin: CGPoint
    public var language: String?
    /// Scrollable width of the body; wider than the box when lines are long.
    public var contentWidth: CGFloat
  }

  public struct Table: Sendable {
    public struct Cell: Sendable {
      public var row: Int
      public var column: Int
      /// In the table's scrollable content.
      public var frame: CGRect
      public var text: TextLayout
      /// The text's frame in the table's content.
      public var textFrame: CGRect
      public var isHeader: Bool
    }

    public var cells: [Cell]
    /// Scrollable size; wider than the box when columns don't fit.
    public var contentSize: CGSize
    public var isRightToLeft: Bool
  }

  public struct AlbumItem: Sendable {
    public var id: String
    /// In the album's scrollable content.
    public var frame: CGRect
  }

  public struct Disclosure: Sendable {
    /// One line, ending in an ellipsis when the summary is wider than its room.
    public var summary: TextLayout
    /// The summary as written, for accessibility and copying.
    public var fullSummary: MessageText
    /// In the node's coordinates.
    public var titleFrame: CGRect
    public var chevronFrame: CGRect
    public var activityFrame: CGRect?
    public var isExpanded: Bool
    public var isInProgress: Bool
    /// Room reserved for the live time, between the title and the chevron. The view
    /// draws the time at its actual width and closes the gap up to the chevron.
    public var elapsedFrame: CGRect?
    public var elapsedStart: Date?
    /// The bot's trailing detail ("exit 1 · 12s"), one line, after the summary.
    public var meta: TextLayout? = nil
    public var metaFrame: CGRect? = nil
    public var fullMeta: MessageText? = nil
    /// A glyph for waiting, failed or cancelled, after the summary.
    public var status: RichStatus? = nil
    public var statusFrame: CGRect? = nil
    public var activitySymbol: String? = nil
    /// Nothing to disclose: no chevron, and a tap does nothing.
    public var isEmpty: Bool = false
  }

  public struct Placed: Sendable {
    public var path: RichPath
    public var frame: CGRect
    public var node: Node
    /// The node's characters in the message's flat text, when the host gave them. Streaming
    /// maps its revealed count through these.
    public var sourceRange: Range<Int>?
    /// While streaming, characters of this text node to draw; nil draws all of it. Only the
    /// node holding the reveal frontier has one.
    public var revealedLength: Int?
  }

  /// The last line of a closing paragraph, where a message's time can sit inline.
  public struct TrailingLine: Hashable, Sendable {
    public var maxX: CGFloat
    public var baseline: CGFloat
    public var direction: TextDirection
  }

  public var size: CGSize
  public var nodes: [Placed]
  public var trailingLine: TrailingLine?
  /// While streaming, the revealed count at which this plan goes stale: the frontier enters a
  /// new line or a hidden node. Nil when nothing more would change.
  public var revealLimit: Int?
}
