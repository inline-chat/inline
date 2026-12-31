import AppKit
import InlineSyntaxHighlighting

final class RichBlockCodeNodeView: RichBlockRenderableView {
  private let languageLabel: NSTextField = {
    let label = NSTextField(labelWithString: "")
    label.font = .systemFont(ofSize: RichBlockCodeMetrics.labelFontSize, weight: .regular)
    label.lineBreakMode = .byTruncatingTail
    return label
  }()

  /// The copy button's two icons, made once: the button and its symbol lookup were most of a new code block's cost.
  private static let copyIcon = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: "Copy code")?
    .withSymbolConfiguration(.init(pointSize: RichBlockCodeMetrics.copyIconSize, weight: .regular))
  private static let copiedIcon = NSImage(systemSymbolName: "checkmark", accessibilityDescription: "Copied")?
    .withSymbolConfiguration(.init(pointSize: RichBlockCodeMetrics.copyIconSize, weight: .regular))

  private let copyButton: NSButton = {
    // Not `NSButton(title:target:action:)`: that one sizes itself to a title first; the frame comes from `layout`.
    let button = NSButton(frame: .zero)
    button.title = ""
    button.bezelStyle = .inline
    button.isBordered = false
    button.imagePosition = .imageOnly
    button.imageScaling = .scaleProportionallyDown
    button.image = RichBlockCodeNodeView.copyIcon
    button.toolTip = String(localized: "Copy code")
    button.setAccessibilityLabel(String(localized: "Copy code"))
    return button
  }()
  private var showsCopiedFeedback = false

  private let headerDivider: NSView = {
    let view = NSView(frame: .zero)
    view.wantsLayer = true
    return view
  }()

  private let gutter = RichBlockCodeGutterView(frame: .zero)
  private let surface = RichBlockTextSurface(frame: .zero)
  private var rawText = ""
  private var gutterWidth: CGFloat = 0
  private var highlightGeneration: UInt64 = 0
  private var highlightTask: Task<Void, Never>?
  private var copyFeedbackTask: Task<Void, Never>?
  /// Set while the shown text still waits for its final tokens.
  private var highlightInput: HighlightInput?
  /// Tokens currently drawn and the raw text they were drawn on, so a
  /// streamed extension can keep its colors while new tokens load.
  private var shownTokens: ShownTokens?
  private var renderSignature: RenderSignature?

  override var orderedTextSurfaces: [RichBlockTextSurface] { [surface] }

  private struct ShownTokens {
    let rawText: String
    let language: String?
    let tokens: [CodeToken]
  }

  private struct HighlightInput {
    let baseText: NSAttributedString
    let language: String?
    let palette: RichBlockPalette
    let linkColor: NSColor
    /// The appearance the block was bound in. Tokens can arrive later, when the current appearance is the light one and
    /// mixed and faded colors would stay light-mode colors in dark mode.
    let appearance: NSAppearance
    let onEntityClick: (MessageTextEntityHit, NSAttributedString) -> Bool
  }

  private struct RenderSignature: Equatable {
    let text: NSAttributedString
    let language: String?
    let presentation: RichBlockCodePresentation
    let baseFontSize: CGFloat
    let gutterWidth: CGFloat
    let lineCount: Int
    let primary: ResolvedColor
    let secondary: ResolvedColor
    let tertiary: ResolvedColor
    let link: ResolvedColor
    let codeFill: ResolvedColor

    static func == (lhs: Self, rhs: Self) -> Bool {
      lhs.text.isEqual(to: rhs.text)
        && lhs.language == rhs.language
        && lhs.presentation == rhs.presentation
        && lhs.baseFontSize == rhs.baseFontSize
        && lhs.gutterWidth == rhs.gutterWidth
        && lhs.lineCount == rhs.lineCount
        && lhs.primary == rhs.primary
        && lhs.secondary == rhs.secondary
        && lhs.tertiary == rhs.tertiary
        && lhs.link == rhs.link
        && lhs.codeFill == rhs.codeFill
    }
  }

  /// Theme colors are dynamic and recreated on access. Compare their resolved
  /// components so equivalent palettes still hit the render cache.
  private struct ResolvedColor: Equatable {
    let red: CGFloat
    let green: CGFloat
    let blue: CGFloat
    let alpha: CGFloat

    init(_ color: NSColor) {
      let resolved = color.usingColorSpace(.deviceRGB) ?? color
      red = resolved.redComponent
      green = resolved.greenComponent
      blue = resolved.blueComponent
      alpha = resolved.alphaComponent
    }
  }

  init() {
    super.init(reuseKind: .code)
    wantsLayer = true
    layer?.cornerRadius = 8
    layer?.masksToBounds = true
    copyButton.target = self
    copyButton.action = #selector(copyCode)
    addSubview(languageLabel)
    addSubview(headerDivider)
    addSubview(gutter)
    addSubview(surface)
    // Without a language header the button overlays the text surface, so it
    // must be the topmost subview or the surface takes its clicks.
    addSubview(copyButton)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func apply(node: RichBlockLayoutPlan.Node, context: RichBlockRenderContext) {
    guard case let .code(code) = node.kind else { return }
    let text = context.codeText(for: code)
    let signature = RenderSignature(
      text: text,
      language: code.language,
      presentation: context.codePresentation,
      baseFontSize: context.baseFontSize,
      gutterWidth: code.gutterWidth,
      lineCount: code.lineCount,
      primary: ResolvedColor(context.palette.primary),
      secondary: ResolvedColor(context.palette.secondary),
      tertiary: ResolvedColor(context.palette.tertiary),
      link: ResolvedColor(context.palette.link),
      codeFill: ResolvedColor(context.palette.codeFill)
    )
    if renderSignature == signature {
      surface.updateInteraction(context.interactions.onTextEntityClick)
      return
    }
    renderSignature = signature
    highlightGeneration &+= 1
    highlightTask?.cancel()
    highlightTask = nil
    highlightInput = nil
    rawText = text.string
    let showsGutter = context.codePresentation == .syntaxHighlighted
      && CodeSyntaxHighlighter.supports(language: code.language)
    gutterWidth = showsGutter ? code.gutterWidth : 0
    gutter.isHidden = !showsGutter
    languageLabel.stringValue = code.language.map(RichBlockCodeMetrics.displayLanguage) ?? ""
    languageLabel.isHidden = code.language == nil
    headerDivider.isHidden = code.language == nil
    languageLabel.textColor = context.palette.primary.richBlockFaded(RichBlockCodeMetrics.labelAlpha)
    headerDivider.layer?.backgroundColor = context.palette.primary
      .richBlockFaded(RichBlockCodeMetrics.dividerAlpha).cgColor
    copyButton.contentTintColor = context.palette.primary.richBlockFaded(RichBlockCodeMetrics.copyIconAlpha)
    layer?.backgroundColor = context.palette.codeFill.cgColor
    gutter.apply(
      lineCount: code.lineCount,
      font: RichBlockCodeMetrics.gutterFont,
      color: context.palette.primary.richBlockFaded(RichBlockCodeMetrics.lineNumberAlpha)
    )
    let input = HighlightInput(
      baseText: text,
      language: code.language,
      palette: context.palette,
      linkColor: context.palette.link,
      appearance: .currentDrawing(),
      onEntityClick: context.interactions.onTextEntityClick
    )
    if showsGutter {
      if let tokens = CodeSyntaxHighlighter.cachedTokens(for: rawText, language: code.language) {
        // Already computed somewhere: color the first frame, no async work.
        applyTokens(tokens, input: input)
      } else {
        // Streaming extends the previous text. Keep its colors on the shared
        // prefix so the block does not flash plain while new tokens load.
        applyTokens(carriedTokens(to: rawText, language: code.language), input: input)
        highlightInput = input
      }
    } else {
      shownTokens = nil
      surface.apply(
        text: text,
        linkColor: input.linkColor,
        onEntityClick: input.onEntityClick
      )
    }
    requestHighlightIfNeeded()
    needsLayout = true
  }

  override func setContentVisible(_ visible: Bool) {
    super.setContentVisible(visible)
    if visible {
      requestHighlightIfNeeded()
    } else {
      highlightTask?.cancel()
    }
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    surface.prepareForReuse()
    highlightGeneration &+= 1
    highlightTask?.cancel()
    highlightTask = nil
    copyFeedbackTask?.cancel()
    copyFeedbackTask = nil
    setCopyFeedback(copied: false)
    highlightInput = nil
    shownTokens = nil
    renderSignature = nil
  }

  override func layout() {
    super.layout()
    let hasLanguage = !languageLabel.isHidden
    languageLabel.frame = CGRect(
      x: RichBlockCodeMetrics.horizontalInset,
      y: RichBlockCodeMetrics.headerControlTopInset,
      width: max(0, bounds.width - 80),
      height: RichBlockCodeMetrics.headerControlHeight
    )
    let copyButtonSize = CGSize(width: RichBlockCodeMetrics.copyButtonSide, height: RichBlockCodeMetrics.copyButtonSide)
    let dividerHeight = 1 / max(1, window?.backingScaleFactor ?? 2)
    headerDivider.frame = CGRect(
      x: 0,
      y: RichBlockCodeMetrics.languageHeaderHeight - dividerHeight,
      width: bounds.width,
      height: dividerHeight
    )
    let copyY: CGFloat = if hasLanguage {
      max(
        RichBlockCodeMetrics.headerControlTopInset,
        floor((RichBlockCodeMetrics.languageHeaderHeight - copyButtonSize.height) / 2) + 1
      )
    } else {
      4
    }
    copyButton.frame = CGRect(
      x: max(
        RichBlockCodeMetrics.horizontalInset,
        bounds.width - copyButtonSize.width - RichBlockCodeMetrics.horizontalInset
      ),
      y: copyY,
      width: copyButtonSize.width,
      height: copyButtonSize.height
    )
    let bodyY = RichBlockCodeMetrics.headerHeight(hasLanguage: hasLanguage)
      + RichBlockCodeMetrics.bodyTopInset(hasLanguage: hasLanguage)
    let bodyHeight = max(0, bounds.height - bodyY - RichBlockCodeMetrics.bodyBottomInset)
    gutter.frame = CGRect(
      x: RichBlockCodeMetrics.horizontalInset,
      y: bodyY,
      width: gutterWidth,
      height: bodyHeight
    )
    surface.frame = CGRect(
      x: RichBlockCodeMetrics.horizontalInset
        + gutterWidth
        + (gutterWidth > 0 ? RichBlockCodeMetrics.gutterContentGap : 0),
      y: bodyY,
      width: RichBlockCodeMetrics.bodyWidth(
        containerWidth: bounds.width,
        gutterWidth: gutterWidth,
        hasLanguage: hasLanguage
      ),
      height: bodyHeight
    )
    surface.layoutSubtreeIfNeeded()
    gutter.setLineFragments(surface.logicalLineFragments())
  }

  @objc private func copyCode() {
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    guard pasteboard.setString(rawText, forType: .string) else { return }
    copyFeedbackTask?.cancel()
    setCopyFeedback(copied: true)
    copyFeedbackTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 1_200_000_000)
      guard !Task.isCancelled else { return }
      self?.setCopyFeedback(copied: false)
    }
  }

  private func setCopyFeedback(copied: Bool) {
    guard showsCopiedFeedback != copied else { return }
    showsCopiedFeedback = copied
    let label = copied ? "Copied" : "Copy code"
    copyButton.image = copied ? Self.copiedIcon : Self.copyIcon
    copyButton.toolTip = label
    copyButton.setAccessibilityLabel(label)
  }

  private func requestHighlightIfNeeded() {
    highlightGeneration &+= 1
    let generation = highlightGeneration
    highlightTask?.cancel()
    guard isContentVisible,
          let input = highlightInput,
          CodeSyntaxHighlighter.supports(language: input.language)
    else { return }
    let rawText = input.baseText.string
    // Another view or an earlier task may have finished it meanwhile.
    if let tokens = CodeSyntaxHighlighter.cachedTokens(for: rawText, language: input.language) {
      applyTokens(tokens, input: input)
      highlightInput = nil
      needsLayout = true
      return
    }
    highlightTask = Task { [weak self] in
      guard let tokens = try? await CodeSyntaxHighlighter.shared.tokens(for: rawText, language: input.language),
            !Task.isCancelled,
            let self,
            self.highlightGeneration == generation,
            self.rawText == rawText
      else { return }
      applyTokens(tokens, input: input)
      highlightInput = nil
      needsLayout = true
    }
  }

  private func applyTokens(_ tokens: [CodeToken], input: HighlightInput) {
    let highlighted = NSMutableAttributedString(attributedString: input.baseText)
    let fullLength = highlighted.length
    input.appearance.performAsCurrentDrawingAppearance {
      for token in tokens where token.range.location >= 0
        && token.range.location <= fullLength
        && token.range.length <= fullLength - token.range.location
      {
        highlighted.addAttribute(
          .foregroundColor,
          value: tokenColor(token.kind, palette: input.palette),
          range: token.range
        )
      }
    }
    shownTokens = .init(rawText: input.baseText.string, language: input.language, tokens: tokens)
    surface.apply(
      text: highlighted,
      linkColor: input.linkColor,
      onEntityClick: input.onEntityClick
    )
  }

  /// Previous tokens that still hold when `rawText` extends the shown text.
  /// A token touching the old end is dropped because the new text may extend
  /// it (an identifier or string that is still being typed).
  private func carriedTokens(to rawText: String, language: String?) -> [CodeToken] {
    guard let shown = shownTokens,
          shown.language == language,
          !shown.tokens.isEmpty,
          rawText.utf16.starts(with: shown.rawText.utf16)
    else { return [] }
    let prefixLength = shown.rawText.utf16.count
    let keepsBoundary = rawText.utf16.count == prefixLength
    return shown.tokens.filter { token in
      let end = NSMaxRange(token.range)
      return end < prefixLength || (keepsBoundary && end == prefixLength)
    }
  }

  private func tokenColor(_ kind: CodeTokenKind, palette: RichBlockPalette) -> NSColor {
    switch kind {
    case .keyword, .number, .constant:
      palette.link
    case .type:
      palette.link.blended(withFraction: 0.28, of: palette.primary) ?? palette.link
    case .function, .property, .operatorSymbol:
      palette.primary
    case .string:
      palette.secondary
    case .comment:
      palette.secondary.withAlphaComponent(0.72)
    case .punctuation:
      palette.secondary
    }
  }
}

private final class RichBlockCodeGutterView: NSView {
  private var lineCount = 0
  private var font = NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .regular)
  private var color = NSColor.secondaryLabelColor
  private var fragments: [(number: Int, y: CGFloat, height: CGFloat)] = []

  override var isFlipped: Bool { true }

  func apply(lineCount: Int, font: NSFont, color: NSColor) {
    self.lineCount = lineCount
    self.font = font
    self.color = color
    needsDisplay = true
  }

  func setLineFragments(_ fragments: [(number: Int, y: CGFloat, height: CGFloat)]) {
    self.fragments = fragments
    needsDisplay = true
  }

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)
    let attributes: [NSAttributedString.Key: Any] = [
      .font: font,
      .foregroundColor: color,
    ]
    let visibleFragments = fragments.isEmpty
      ? (1 ... max(lineCount, 1)).map { ($0, CGFloat($0 - 1) * ceil(font.ascender - font.descender + font.leading), ceil(font.ascender - font.descender + font.leading)) }
      : fragments.map { ($0.number, $0.y, $0.height) }
    for fragment in visibleFragments {
      let value = "\(fragment.0)" as NSString
      let size = value.size(withAttributes: attributes)
      value.draw(
        at: CGPoint(
          x: max(0, bounds.width - size.width - RichBlockCodeMetrics.gutterTextTrailingInset),
          y: fragment.1 + floor((fragment.2 - size.height) / 2)
        ),
        withAttributes: attributes
      )
    }
  }
}
