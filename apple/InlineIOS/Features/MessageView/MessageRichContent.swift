import InlineKit
import InlineMessageLayout
import InlineWebWidget
import struct InlineProtocol.Block
import struct InlineProtocol.BlockContent
import struct InlineProtocol.BlockDisclosure
import struct InlineProtocol.BlockImage
import struct InlineProtocol.BlockList
import enum InlineProtocol.BlockStatus
import struct InlineProtocol.BlockTable
import struct InlineProtocol.BlockText
import struct InlineProtocol.BlockWidget
import struct InlineProtocol.MessageAction
import struct InlineProtocol.MessageEntity
import TextProcessing
import UIKit

/// Turns a message's block content, or code fences in plain text, into the layout package's
/// rich block tree, styled from the message's body text.
struct MessageRichContent {
  let blocks: [RichBlock]
  /// Ready photos by image id.
  let photos: [String: PhotoInfo]
  /// Pages an agent made, by the block's id.
  var pages: [String: WidgetContent] = [:]
  /// Each block's characters in the body text, by path, so a streaming message's revealed
  /// count maps to the block holding it.
  let sources: [RichPath: Range<Int>]
  /// Message actions blocks draw as their own buttons, or replaced with their decision. The
  /// message's action rows leave them out.
  var inlineActionIDs: Set<String> = []
  /// For each claimed action, the innermost block that claimed it: the node that draws it.
  var actionOwners: [String: RichPath] = [:]
  /// The soonest a pending task card here expires, so a visible row can replan then.
  var nextExpiry: Date?

  /// The claims whose blocks `layout` draws. A collapsed plan cuts its later children, and a
  /// layout past the node cap is nil; their buttons stay in the action rows.
  func drawnActionIDs(in layout: RichLayout?) -> Set<String> {
    layout?.drawnActions(actionOwners) ?? []
  }

  struct Style {
    var baseFont: UIFont
    var textColor: UIColor
    var secondaryColor: UIColor
    /// Links, toggles and accented glyphs in agent blocks.
    var accentColor: UIColor
    var traits: UITraitCollection
  }

  /// Rich content for `message`, or nil when it has none or it is past the limits.
  ///
  /// `body` is the message text with entities applied; blocks index into it by range.
  @MainActor
  static func make(
    for message: FullMessage,
    body: NSAttributedString,
    style: Style,
    expanded: [RichPath: Bool]
  ) -> MessageRichContent? {
    // Block ranges index the original text; a translation replaces it.
    if message.translationText == nil, let stored = message.message.blockContentPayload?.content {
      // Direction is decided per block from its own text, replacing the stored flags.
      let content = BlockContentDirection.resolved(stored, text: body.string)
      var builder = Builder(body: body, style: style, expanded: expanded, messageDate: message.message.date)
      builder.actions = BlockInlineActions.byID(message.message.actions)
      builder.message = message.message
      guard builder.withinLimits(content),
            let blocks = builder.blocks(content.blocks, path: RichPath(), bounds: 0 ..< body.length),
            !blocks.isEmpty
      else { return nil }
      return MessageRichContent(
        blocks: blocks,
        photos: builder.photos,
        pages: builder.pages,
        sources: builder.sources,
        inlineActionIDs: builder.inlineActionIDs,
        actionOwners: builder.actionOwners.filter { builder.inlineActionIDs.contains($0.key) },
        nextExpiry: builder.nextExpiry
      )
    }
    return codeFences(in: message, body: body, style: style)
  }

  /// Plain text with code entities: the text between them becomes paragraphs.
  @MainActor
  private static func codeFences(in message: FullMessage, body: NSAttributedString, style: Style) -> MessageRichContent? {
    let entities = (message.translationEntities ?? message.message.entities)?.entities ?? []
    let fences = entities.filter { $0.type == .pre }.sorted { $0.offset < $1.offset }
    guard !fences.isEmpty else { return nil }
    let builder = Builder(body: body, style: style, expanded: [:])
    let string = body.string as NSString
    var blocks: [RichBlock] = []
    var sources: [RichPath: Range<Int>] = [:]
    var location = 0
    func paragraph(upTo end: Int) {
      guard end > location else { return }
      var range = NSRange(location: location, length: end - location)
      // Fences sit on their own lines; drop the newlines around them.
      while range.length > 0, string.character(at: range.location) == 10 { range.location += 1; range.length -= 1 }
      while range.length > 0, string.character(at: NSMaxRange(range) - 1) == 10 { range.length -= 1 }
      guard range.length > 0 else { return }
      sources[RichPath([blocks.count])] = range.location ..< NSMaxRange(range)
      blocks.append(.text(MessageText(body.attributedSubstring(from: range)), role: .paragraph))
    }
    for fence in fences {
      let range = NSRange(location: Int(fence.offset), length: Int(fence.length))
      guard range.location >= location, NSMaxRange(range) <= string.length else { return nil }
      paragraph(upTo: range.location)
      let language: String? = if case let .pre(pre)? = fence.entity, !pre.language.isEmpty { pre.language } else { nil }
      sources[RichPath([blocks.count])] = range.location ..< NSMaxRange(range)
      blocks.append(builder.code(string.substring(with: range), language: language))
      location = NSMaxRange(range)
    }
    paragraph(upTo: string.length)
    return MessageRichContent(blocks: blocks, photos: [:], sources: sources)
  }

  // MARK: - Builder

  @MainActor
  struct Builder {
    let body: NSAttributedString
    let style: Style
    let expanded: [RichPath: Bool]
    /// Where a working row counts from when it sent no start of its own.
    let messageDate: Date
    var photos: [String: PhotoInfo] = [:]
    var pages: [String: WidgetContent] = [:]
    /// Text-bearing blocks' ranges in the body, by the path the planner gives their nodes.
    var sources: [RichPath: Range<Int>] = [:]
    /// The message's actions by ID, for blocks that draw some as buttons.
    var actions: [String: MessageAction] = [:]
    /// The message the blocks belong to, for forms' answers.
    var message: InlineKit.Message?
    var inlineActionIDs: Set<String> = []
    var actionOwners: [String: RichPath] = [:]
    var nextExpiry: Date?
    /// For container blocks by path: the text their children may claim, so an unknown kind
    /// first or last inside still shows (`BlockContentSpan.childBounds`).
    var childBounds: [RichPath: Range<Int>] = [:]
    /// Decided cards' outcome footers by the card's path, drawn where the buttons were
    /// (`BlockDecisionNote`).
    var decisionNotes: [RichPath: BlockText] = [:]

    init(body: NSAttributedString, style: Style, expanded: [RichPath: Bool], messageDate: Date = .distantPast) {
      self.body = body
      self.style = style
      self.expanded = expanded
      self.messageDate = messageDate
    }

    /// A working row's live time: from its own start, else the message's.
    func elapsed(_ disclosure: BlockDisclosure) -> RichElapsed? {
      guard disclosure.kind == .progress else { return nil }
      let font = UIFont.monospacedDigitSystemFont(ofSize: style.baseFont.pointSize, weight: .regular)
      let widest = ProgressElapsed.widestSamples
        .map { ($0 as NSString).size(withAttributes: [.font: font]).width }
        .max() ?? 0
      return RichElapsed(
        start: ProgressElapsed.start(startedAt: disclosure.hasStartedAt ? disclosure.startedAt : nil, messageDate: messageDate),
        reservedWidth: ceil(widest)
      )
    }

    /// Mirrors the server's limits, so a forged snapshot falls back to plain text.
    func withinLimits(_ content: BlockContent) -> Bool {
      var blocks = 0
      var cells = 0
      func visit(_ list: [Block], depth: Int) -> Bool {
        guard depth <= 16 else { return false }
        blocks += list.count
        guard blocks <= 1_024 else { return false }
        for block in list {
          switch block.kind {
          case let .table(table)?:
            cells += table.rows.reduce(0) { $0 + $1.cells.count }
            if cells > 256 { return false }
          case let .list(list)?:
            for item in list.items where !visit(item.children, depth: depth + 1) { return false }
          case let .quote(quote)?:
            if !visit(quote.children, depth: depth + 1) { return false }
          case let .disclosure(disclosure)?:
            if !visit(disclosure.children, depth: depth + 1) { return false }
          case let .callout(callout)?:
            if !visit(callout.children, depth: depth + 1) { return false }
          case let .planProposal(plan)?:
            if !visit(plan.children, depth: depth + 1) { return false }
          case let .approval(approval)?:
            if !visit(approval.children, depth: depth + 1) { return false }
          default:
            break
          }
        }
        return true
      }
      return visit(content.blocks, depth: 0)
    }

    /// The list's blocks. One this view can't draw, of a kind it doesn't know or malformed,
    /// shows the fallback text it covers instead, so the rest of the message keeps its
    /// formatting. `bounds` is the text an unknown kind at either end of the list may claim.
    mutating func blocks(_ list: [Block], path: RichPath, bounds: Range<Int>? = nil) -> [RichBlock]? {
      var result: [RichBlock] = []
      var folded: Int?
      for (index, block) in list.enumerated() {
        // A decided card already shows its outcome footer where the buttons were.
        if index == folded { continue }
        let blockPath = path.appending(index)
        if let inner = BlockContentSpan.childBounds(at: index, in: list, bounds: bounds) {
          childBounds[blockPath] = inner
        }
        let note = BlockDecisionNote.footer(after: index, in: list)
        decisionNotes[blockPath] = note
        // A block that falls back gives back the buttons it claimed.
        let claimed = inlineActionIDs
        let owners = actionOwners
        if let converted = self.block(block, path: blockPath) {
          result.append(converted)
          if note != nil { folded = index + 1 }
          // Children claimed theirs first; what is left is this block's own.
          for id in inlineActionIDs.subtracting(claimed)
            where actionOwners[id]?.components.starts(with: blockPath.components) != true
          {
            actionOwners[id] = blockPath
          }
          continue
        }
        inlineActionIDs = claimed
        actionOwners = owners
        if let range = BlockContentSpan.fallbackRange(
          at: index, in: list, text: body.string as NSString, bounds: bounds
        ) {
          sources[blockPath] = range
          let text = body.attributedSubstring(from: NSRange(location: range.lowerBound, length: range.count))
          result.append(.text(MessageText(text), role: .paragraph))
        }
      }
      return result
    }

    mutating func block(_ block: Block, path: RichPath) -> RichBlock? {
      switch block.kind {
      case let .paragraph(text)?, let .math(text)?:
        record(text, at: path)
        return slice(text).map { .text($0, role: .paragraph) }
      case let .heading(heading)?:
        let level = Int(min(max(heading.level, 1), 6))
        // Medium weight and phone-sized: a little larger than the body, not much.
        let scale: CGFloat = [1.18, 1.1, 1.05, 1.0, 1.0, 1.0][level - 1]
        let font = UIFont.systemFont(ofSize: style.baseFont.pointSize * scale, weight: level == 1 ? .semibold : .medium)
        record(heading.text, at: path)
        return slice(heading.text, font: font).map { .text($0, role: .heading(level: level)) }
      case let .footer(text)?:
        let font = style.baseFont.withSize(style.baseFont.pointSize * 0.82)
        record(text, at: path)
        return slice(text, font: font, color: style.secondaryColor).map { .text($0, role: .footer) }
      case let .code(code)?:
        guard let range = range(code.text) else { return nil }
        record(code.text, at: path)
        return self.code((body.string as NSString).substring(with: range), language: code.hasLanguage && !code.language.isEmpty ? code.language : nil)
      case let .list(list)?:
        guard list.kind == .ordered || list.kind == .unordered, !list.items.isEmpty else { return nil }
        let first = list.kind == .ordered && list.hasStart ? list.start : 1
        var items: [RichList.Item] = []
        for (index, item) in list.items.enumerated() {
          // Bullets and checkboxes are drawn as shapes; their glyphs still size the column.
          let (marker, symbol): (String, RichListSymbol?) = if item.hasChecked {
            (item.checked ? "☑" : "☐", .checkbox(isChecked: item.checked))
          } else if list.kind == .ordered {
            ("\(first + Int64(index)).", nil)
          } else {
            ("•", .bullet)
          }
          let itemBounds = BlockContentSpan.itemBounds(at: index, in: list, bounds: childBounds[path])
          guard let children = blocks(item.children, path: path.appending(index), bounds: itemBounds) else { return nil }
          items.append(.init(
            marker: styled(marker),
            symbol: symbol,
            children: children,
            isRightToLeft: BlockContentDirection.direction(of: item)
          ))
        }
        return .list(RichList(items: items, isRightToLeft: list.hasIsRtl && list.isRtl))
      case let .quote(quote)?:
        guard let children = blocks(quote.children, path: path, bounds: childBounds[path]) else { return nil }
        return .quote(children: children, isRightToLeft: quote.hasIsRtl && quote.isRtl)
      case let .table(table)?:
        var rows: [[MessageText]] = []
        var covered: Range<Int>?
        for (rowIndex, row) in table.rows.enumerated() {
          var cells: [MessageText] = []
          for cell in row.cells {
            let font = rowIndex == 0 ? UIFont.systemFont(ofSize: style.baseFont.pointSize, weight: .semibold) : nil
            guard let text = slice(cell, font: font), let range = range(cell) else { return nil }
            cells.append(text)
            let cellRange = range.location ..< NSMaxRange(range)
            covered = covered.map { min($0.lowerBound, cellRange.lowerBound) ..< max($0.upperBound, cellRange.upperBound) } ?? cellRange
          }
          rows.append(cells)
        }
        // The table shows whole once the frontier reaches its first cell.
        if let covered { sources[path] = covered }
        let alignments: [RichTable.Alignment] = table.alignments.map {
          switch $0 {
          case .center: .center
          case .right: .trailing
          default: .leading
          }
        }
        return .table(RichTable(rows: rows, alignments: alignments, isRightToLeft: table.hasIsRtl && table.isRtl))
      case .separator?:
        return .separator
      case let .image(image)?:
        return .image(richImage(image, path: path))
      case let .album(album)?:
        guard !album.images.isEmpty else { return nil }
        return .album(album.images.enumerated().map { richImage($1, path: path.appending($0)) })
      case let .disclosure(disclosure)?:
        let isExpanded = expanded[path] ?? (disclosure.hasInitiallyOpen && disclosure.initiallyOpen)
        let claimed = inlineActionIDs
        guard disclosure.hasSummary, let summary = slice(disclosure.summary, color: style.secondaryColor, removesLinks: true),
              let children = blocks(disclosure.children, path: path, bounds: childBounds[path])
        else { return nil }
        // Buttons inside collapsed content aren't drawn, so they stay in the action rows.
        if !isExpanded { inlineActionIDs = claimed }
        record(disclosure.summary, at: path)
        let activity = disclosure.activityKind
        let symbol = Self.activitySymbol(activity)
        let meta = disclosure.hasMeta
          ? slice(
            disclosure.meta,
            font: style.baseFont.withSize((style.baseFont.pointSize * 0.86).rounded()),
            color: style.secondaryColor.withAlphaComponent(0.8),
            removesLinks: true
          )
          : nil
        return .disclosure(RichDisclosure(
          summary: summary,
          children: children,
          isExpanded: isExpanded,
          isInProgress: disclosure.kind == .progress,
          hasActivityIcon: symbol != nil,
          isRightToLeft: disclosure.hasIsRtl && disclosure.isRtl,
          elapsed: elapsed(disclosure),
          meta: meta,
          status: Self.status(disclosure.status),
          activitySymbol: symbol
        ))
      case let .steps(steps)?:
        return self.steps(steps, block: block, path: path)
      case let .fields(fields)?:
        return self.fields(fields, block: block, path: path)
      case let .callout(callout)?:
        return self.callout(callout, block: block, path: path)
      case let .meter(meter)?:
        return self.meter(meter, block: block, path: path)
      case let .diff(diff)?:
        return self.diff(diff, block: block, path: path)
      case let .planProposal(plan)?:
        return self.plan(plan, block: block, path: path)
      case let .approval(approval)?:
        return self.approval(approval, block: block, path: path)
      case let .review(review)?:
        return self.review(review, block: block, path: path)
      case let .taskSuggestion(task)?:
        return self.taskSuggestion(task, block: block, path: path)
      case let .embed(embed)?:
        return self.embed(embed, block: block, path: path)
      case let .nextStep(step)?:
        return self.nextStep(step, block: block, path: path)
      case let .promptSuggestions(prompts)?:
        return self.promptSuggestions(prompts, block: block, path: path)
      case let .form(form)?:
        return self.form(form, block: block, path: path)
      case let .widget(widget)?:
        return page(widget, path: path)
      case nil:
        // Kinds newer than this build show their fallback text in `blocks`.
        return nil
      }
    }

    /// A page the agent made, as tall as it was last measured on this phone.
    mutating func page(_ widget: BlockWidget, path: RichPath) -> RichBlock? {
      let font = style.baseFont.withSize((style.baseFont.pointSize * 0.85).rounded())
      guard !widget.widgetID.isEmpty, !widget.html.isEmpty, widget.title.length > 0,
            let title = slice(widget.title, font: font, color: style.secondaryColor, removesLinks: true),
            let message, let payload = message.blockContentPayload
      else { return nil }
      record(widget.title, at: path)
      let key = MessageWidgetKey.make(message: message, payload: payload)
      let hint = widget.hasHeight ? Int(widget.height) : nil
      pages[widget.widgetID] = WidgetContent(key: key, title: title.string, html: widget.html, heightHint: hint)
      let height = MessagePageHost.height(forKey: key, hint: hint)
      return .page(RichPage(
        id: widget.widgetID, title: title, height: height.shown, isClipped: height.shown < height.page
      ))
    }

    func code(_ string: String, language: String?) -> RichBlock {
      let size = (style.baseFont.pointSize * 0.86).rounded()
      let font = UIFont.monospacedSystemFont(ofSize: size, weight: .regular)
      let text = ready(NSAttributedString(string: string, attributes: [.font: font, .foregroundColor: style.textColor]))
      let lines = max(1, string.components(separatedBy: "\n").count)
      let numbers = language.map { _ in
        ready(NSAttributedString(
          string: (1 ... lines).map(String.init).joined(separator: "\n"),
          attributes: [.font: UIFont.monospacedDigitSystemFont(ofSize: size, weight: .regular), .foregroundColor: style.secondaryColor]
        ))
      }
      let label = language.map {
        ready(NSAttributedString(
          string: Self.displayLanguage($0),
          attributes: [.font: UIFont.systemFont(ofSize: 11, weight: .medium), .foregroundColor: style.secondaryColor]
        ))
      }
      return .code(RichCode(text: text, lineNumbers: numbers, languageLabel: label, language: language))
    }

    mutating func richImage(_ image: BlockImage, path: RichPath) -> RichImage {
      let id = path.description
      var size: CGSize?
      switch image.state {
      case let .pending(pending)?:
        if pending.hasDimensions { size = CGSize(width: CGFloat(pending.dimensions.width), height: CGFloat(pending.dimensions.height)) }
      case let .ready(photo)?:
        if let largest = photo.sizes.max(by: { Int($0.w) * Int($0.h) < Int($1.w) * Int($1.h) }) {
          size = CGSize(width: CGFloat(largest.w), height: CGFloat(largest.h))
        }
        let stored = Photo.from(proto: photo)
        let localID = stored.id ?? stored.photoId
        photos[id] = PhotoInfo(photo: stored, sizes: photo.sizes.map { PhotoSize.from(proto: $0, photoId: localID) })
      case let .unavailable(unavailable)?:
        if unavailable.hasDimensions {
          size = CGSize(width: CGFloat(unavailable.dimensions.width), height: CGFloat(unavailable.dimensions.height))
        }
      case nil:
        break
      }
      return RichImage(id: id, size: size)
    }

    // MARK: Text

    func range(_ text: BlockText) -> NSRange? {
      let range = NSRange(location: Int(text.offset), length: Int(text.length))
      guard range.location >= 0, range.length >= 0, NSMaxRange(range) <= body.length else { return nil }
      return range
    }

    /// Notes where the node at `path` reads from in the body.
    mutating func record(_ text: BlockText, at path: RichPath) {
      guard let range = range(text) else { return }
      sources[path] = range.location ..< NSMaxRange(range)
    }

    /// The row's kind of work as macOS draws it; none for agent-level and unknown rows.
    static func activitySymbol(_ kind: BlockDisclosure.ActivityKind) -> String? {
      switch kind {
      case .reasoning: "brain"
      case .explore, .search: "magnifyingglass"
      case .read: "doc.text"
      case .edit: "square.and.pencil"
      case .delete: "trash"
      case .move: "folder"
      case .command: "terminal"
      case .web: "globe"
      case .tool: "wrench.and.screwdriver"
      case .agent, .unspecified, .UNRECOGNIZED: nil
      }
    }

    static func status(_ status: BlockStatus) -> RichStatus? {
      switch status {
      case .pending: .pending
      case .running: .running
      case .waiting: .waiting
      case .done: .done
      case .failed: .failed
      case .cancelled: .cancelled
      case .unspecified, .UNRECOGNIZED: nil
      }
    }

    /// The block's text from the body, with its font replaced or its color changed for a role.
    func slice(_ text: BlockText, font: UIFont? = nil, color: UIColor? = nil, removesLinks: Bool = false) -> MessageText? {
      guard let range = range(text) else { return nil }
      let value = NSMutableAttributedString(attributedString: body.attributedSubstring(from: range))
      if removesLinks { LinkDetector.shared.removeLinks(from: value) }
      let full = NSRange(location: 0, length: value.length)
      if let font { value.addAttribute(.font, value: font, range: full) }
      if let color { value.addAttribute(.foregroundColor, value: color, range: full) }
      return font == nil && color == nil && !removesLinks ? MessageText(value) : ready(value)
    }

    func styled(_ string: String) -> MessageText {
      ready(NSAttributedString(string: string, attributes: [.font: style.baseFont, .foregroundColor: style.textColor]))
    }

    func ready(_ value: NSAttributedString) -> MessageText {
      MessageText(value.coreTextReady(for: style.traits))
    }

    static func displayLanguage(_ language: String) -> String {
      let trimmed = language.trimmingCharacters(in: .whitespacesAndNewlines)
      return switch trimmed.lowercased() {
      case "bash", "sh", "shell", "zsh": "Shell"
      case "c#", "csharp", "cs": "C#"
      case "c++", "cpp": "C++"
      case "css": "CSS"
      case "go", "golang": "Go"
      case "html": "HTML"
      case "javascript", "js": "JavaScript"
      case "json", "jsonc": "JSON"
      case "objective-c", "objc": "Objective-C"
      case "python", "py", "python3": "Python"
      case "ruby", "rb": "Ruby"
      case "rust", "rs": "Rust"
      case "sql", "postgres", "postgresql": "SQL"
      case "swift": "Swift"
      case "tsx": "TSX"
      case "typescript", "ts": "TypeScript"
      case "yaml", "yml": "YAML"
      default: trimmed.prefix(1).uppercased() + trimmed.dropFirst()
      }
    }
  }
}

/// Which disclosures people opened or closed, per message, for this app session.
@MainActor
final class MessageRichState {
  static let shared = MessageRichState()
  private var expanded: [Int64: [RichPath: Bool]] = [:]

  func expanded(for messageID: Int64) -> [RichPath: Bool] {
    expanded[messageID] ?? [:]
  }

  func set(_ isExpanded: Bool, at path: RichPath, for messageID: Int64) {
    expanded[messageID, default: [:]][path] = isExpanded
  }
}
