import AppKit
import InlineKit
import InlineProtocol
import TextProcessing

enum RichBlockActivityKind: String, Codable, Hashable {
  case reasoning, explore, read, search, edit, delete, move, command, web, tool

  init?(_ value: InlineProtocol.BlockDisclosure.ActivityKind) {
    switch value {
    case .reasoning: self = .reasoning
    case .explore: self = .explore
    case .read: self = .read
    case .search: self = .search
    case .edit: self = .edit
    case .delete: self = .delete
    case .move: self = .move
    case .command: self = .command
    case .web: self = .web
    case .tool: self = .tool
    case .agent, .unspecified, .UNRECOGNIZED: return nil
    }
  }

  var symbolName: String {
    switch self {
    case .reasoning: "brain"
    case .explore, .search: "magnifyingglass"
    case .read: "doc.text"
    case .edit: "square.and.pencil"
    case .delete: "trash"
    case .move: "folder"
    case .command: "terminal"
    case .web: "globe"
    case .tool: "wrench.and.screwdriver"
    }
  }
}

enum RichBlockTextRole: Codable, Hashable {
  case paragraph
  case heading(level: Int)
  case footer
  /// `isEmpty`: nothing to disclose, so the row has no chevron and no toggle.
  case disclosureSummary(progress: Bool, expanded: Bool, activity: RichBlockActivityKind?, isEmpty: Bool)
  case listMarker
}

enum RichBlockRenderKind: String, Codable, Hashable {
  case math
  case text
  case listMarker
  case code
  case disclosure
  case separator
  case image
  case album
  case quote
  case table
  case fields
  case steps
  case callout
  case meter
  case diff
  case form
  case widget
  case agentCard
  case agentActions
  case review
  case promptChips
}

struct RichBlockLayoutPlan: Codable, Hashable {
  struct TrailingTextLine: Codable, Hashable {
    var usedWidth: CGFloat
    var height: CGFloat
    var isRTL: Bool
  }

  struct TextNode: Codable, Hashable {
    var rangeOffset: Int
    var rangeLength: Int
    var role: RichBlockTextRole
    var literal: String?
    var isRTL: Bool
    /// Disclosure summaries only: status glyph and trailing meta.
    var disclosure: RichBlockDisclosureDecoration? = nil
  }

  struct CodeNode: Codable, Hashable {
    var rangeOffset: Int
    var rangeLength: Int
    var language: String?
    var gutterWidth: CGFloat
    var lineCount: Int
  }

  struct MathNode: Codable, Hashable {
    var range: NSRange
    var imageSize: CGSize?
  }

  struct ImageNode: Codable, Hashable {
    enum State: Codable, Hashable {
      case pending
      case ready(PhotoInfo)
      case unavailable
    }

    var path: BlockContentPath
    var frame: CGRect
    var state: State
  }

  struct AlbumNode: Codable, Hashable {
    var items: [ImageNode]
  }

  struct QuoteNode: Codable, Hashable {
    var isRTL: Bool
  }

  enum TableAlignment: String, Codable, Hashable {
    case left
    case center
    case right
  }

  struct TableNode: Codable, Hashable {
    struct Cell: Codable, Hashable {
      var rangeOffset: Int
      var rangeLength: Int
      var frame: CGRect
      var alignment: TableAlignment
      var isHeader: Bool
    }

    var cells: [Cell]
    var contentWidth: CGFloat
    var isRTL: Bool
  }

  enum NodeKind: Codable, Hashable {
    case math(MathNode)
    case text(TextNode)
    case code(CodeNode)
    case separator
    case image(ImageNode)
    case album(AlbumNode)
    case quote(QuoteNode)
    case table(TableNode)
    case fields(RichBlockFieldsNode)
    case steps(RichBlockStepsNode)
    case callout(RichBlockCalloutNode)
    case meter(RichBlockMeterNode)
    case diff(RichBlockDiffNode)
    case form(RichBlockFormNode)
    case widget(RichBlockWidgetNode)
    case agentCard(RichBlockAgentCardNode)
    case agentActions(RichBlockAgentActionsNode)
    case review(RichBlockReviewNode)
    case promptChips(RichBlockPromptChipsNode)
  }

  struct Node: Codable, Hashable {
    var path: BlockContentPath
    var frame: CGRect
    var kind: NodeKind

    var reuseKind: RichBlockRenderKind {
      switch kind {
      case .math: return .math
      case let .text(text):
        if case .disclosureSummary = text.role { return .disclosure }
        if case .listMarker = text.role { return .listMarker }
        return .text
      case .code:
        return .code
      case .separator:
        return .separator
      case .image:
        return .image
      case .album:
        return .album
      case .quote:
        return .quote
      case .table:
        return .table
      case .fields:
        return .fields
      case .steps:
        return .steps
      case .callout:
        return .callout
      case .meter:
        return .meter
      case .diff:
        return .diff
      case .form:
        return .form
      case .widget:
        return .widget
      case .agentCard:
        return .agentCard
      case .agentActions:
        return .agentActions
      case .review:
        return .review
      case .promptChips:
        return .promptChips
      }
    }
  }

  var size: CGSize
  var mathSignature: Int
  /// Pixels/readiness used to measure this plan travel with the live handoff.
  /// Geometry caches and diagnostic JSON deliberately do not retain them.
  var mathSnapshot: RichTextMath.Snapshot? = nil
  /// The appearance the snapshot's formulas are colored for; nil without formulas. Not coded either.
  var mathAppearance: NSAppearance.Name? = nil
  var contentHorizontalInset: CGFloat
  var nodes: [Node]
  var trailingTextLine: TrailingTextLine?
  /// Message actions that blocks drawn in this plan show as their own buttons, or replaced
  /// with a decision. The rows under the message leave them out.
  var claimedActionIDs: Set<String> = []
  /// While the message streams (`revealing`): the revealed count at which this plan goes stale. Not coded.
  var revealLimit: Int? = nil

  private enum CodingKeys: String, CodingKey {
    case size, mathSignature, contentHorizontalInset, nodes, trailingTextLine, claimedActionIDs
  }

  // Snapshot ownership does not change geometric equality. Its render inputs
  // and availability are already represented by mathSignature.
  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.size == rhs.size && lhs.mathSignature == rhs.mathSignature
      && lhs.contentHorizontalInset == rhs.contentHorizontalInset
      && lhs.nodes == rhs.nodes && lhs.trailingTextLine == rhs.trailingTextLine
      && lhs.claimedActionIDs == rhs.claimedActionIDs && lhs.revealLimit == rhs.revealLimit
  }

  func hash(into hasher: inout Hasher) {
    hasher.combine(size); hasher.combine(mathSignature); hasher.combine(contentHorizontalInset)
    hasher.combine(nodes); hasher.combine(trailingTextLine); hasher.combine(claimedActionIDs)
    hasher.combine(revealLimit)
  }
}
