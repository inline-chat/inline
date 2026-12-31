import AppKit
import InlineKit
import InlineProtocol
import Quartz
import TextProcessing

final class RichBlockContentView: NSView {
  var onDisclosureToggle: ((BlockContentPath, Bool) -> Void)?
  var onTextEntityClick: ((MessageTextEntityHit, NSAttributedString) -> Bool)?
  var onTextLongPress: ((NSEvent) -> Void)?
  /// A plain click on reading text, not on code or a block that acts on clicks.
  var onTextClick: ((any MessageTextSurface, NSPoint, NSEvent) -> Void)?
  /// Runs a message action that a block draws as its own button, such as a plan's Approve.
  var onMessageAction: ((InlineProtocol.MessageAction) -> Void)?
  /// Puts a prompt chip's text in the composer.
  var onCompose: ((String) -> Void)?

  private var nodeViews: [BlockContentPath: RichBlockRenderableView] = [:]
  /// Removed nodes still fading out. Never reused, hit-tested or selected.
  private var fadingOutViews: [RichBlockRenderableView] = []
  /// Node views kept from earlier messages and plans, by kind, hidden in place: a reused row binds another
  /// message's blocks into them instead of building new ones (a paragraph's text surface, a code block's buttons).
  private var recycledViews: [RichBlockRenderKind: [RichBlockRenderableView]] = [:]
  /// Kinds whose `prepareForReuse` and `apply` leave nothing of the last message.
  private static let recycledKinds: Set<RichBlockRenderKind> = [.text, .listMarker, .code, .quote, .separator, .table]
  private static let recycledViewsPerKind = 24
  private let styleCache = RichBlockStyledTextCache()
  private var previousSource: String?
  private var previousContent: InlineProtocol.BlockContent?
  private var currentPlan: RichBlockLayoutPlan?

  /// streaming: the message's revealed count (`MessageStreamPacer`) drawn by the node holding it; the nodes before it
  /// show whole and later ones are not in a revealing plan. Nil draws everything.
  func reveal(_ count: Int?) {
    guard let plan = currentPlan else { return }
    for node in plan.nodes {
      guard case let .text(text) = node.kind, text.literal == nil,
            let view = nodeViews[node.path] as? RichBlockTextNodeView else { continue }
      let local = count.map { $0 - text.rangeOffset }
      view.setRevealedLength(local.flatMap { $0 < text.rangeLength ? max(0, $0) : nil })
    }
  }
  /// The last bind's inputs, to rebind when a width change alters which nodes exist.
  private var lastBind: (
    content: InlineProtocol.BlockContent,
    attributedText: NSAttributedString,
    baseFontSize: CGFloat,
    palette: RichBlockPalette,
    relatedMessage: InlineKit.Message,
    codePresentation: RichBlockCodePresentation,
    renderStyle: MessageRenderStyle
  )?
  /// The appearance the nodes were last applied in.
  private var boundAppearance: NSAppearance.Name?
  private var mathSnapshot: RichTextMath.Snapshot?
  private var mathLayoutSignature: Int = 0
  private var mathPreparationTask: Task<Void, Never>?
  private var mathGeneration: UInt64 = 0
  private var mathPrepared = false
  private var mathMessageStableID: Int64 = 0
  private var messageIdentity: BlockContentMessageIdentity?
  private var isContentVisible = true
  private var previewGallery: BlockImageGallery?
  private var previewItems: [RichBlockPreviewItem] = []
  private var previewURLs: [Int64: URL] = [:]
  private var previewLoadTask: Task<Void, Never>?
  private var previewGeneration: UInt64 = 0
  private var previewWasPresented = false
  private weak var loadingPreviewView: RichBlockImageNodeView?

  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    // No clipping: AppKit doesn't draw a view nested in a clipping view while it is outside the window, so a rich
    // message placed ahead of a fling would come on screen without its text for a few frames (lab
    // `draw.margin-rows-redraw`). Nodes that can overflow clip themselves (code and table scrollers, images, quotes).
    setAccessibilityElement(true)
    setAccessibilityRole(.group)
  }

  /// Rereads loading state for buttons drawn inside blocks, after a tap or its answer.
  func refreshInlineActionStates() {
    for view in nodeViews.values {
      (view as? RichBlockAgentActionsNodeView)?.refreshLoadingState()
      (view as? RichBlockReviewNodeView)?.refreshLoadingState()
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Binds the plan. Nodes are applied under this view's appearance: colors turned into layer colors (`cgColor`) or
  /// faded with `withAlphaComponent` resolve in the appearance current at the call, which outside drawing is light.
  func update(
    plan: RichBlockLayoutPlan,
    content: InlineProtocol.BlockContent,
    attributedText: NSAttributedString,
    baseFontSize: CGFloat,
    palette: RichBlockPalette,
    relatedMessage: InlineKit.Message,
    codePresentation: RichBlockCodePresentation = .syntaxHighlighted,
    renderStyle: MessageRenderStyle,
    animated: Bool
  ) {
    // Before the row joins the window, the app's appearance (which the window follows) rather than the default one,
    // so joining it doesn't bind again.
    let appearance = window == nil ? NSApp.effectiveAppearance : effectiveAppearance
    boundAppearance = appearance.richBlockName
    appearance.performAsCurrentDrawingAppearance {
      bind(
        plan: plan, content: content, attributedText: attributedText, baseFontSize: baseFontSize, palette: palette,
        relatedMessage: relatedMessage, codePresentation: codePresentation, renderStyle: renderStyle,
        animated: animated
      )
    }
  }

  /// Light and dark resolve differently: the nodes are applied again in the new appearance.
  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    guard window != nil, let lastBind, let currentPlan else { return }
    guard effectiveAppearance.richBlockName != boundAppearance else { return }
    cancelMathPreparation()
    update(
      plan: currentPlan, content: lastBind.content, attributedText: lastBind.attributedText,
      baseFontSize: lastBind.baseFontSize, palette: lastBind.palette, relatedMessage: lastBind.relatedMessage,
      codePresentation: lastBind.codePresentation, renderStyle: lastBind.renderStyle, animated: false
    )
  }

  private func bind(
    plan: RichBlockLayoutPlan,
    content: InlineProtocol.BlockContent,
    attributedText: NSAttributedString,
    baseFontSize: CGFloat,
    palette: RichBlockPalette,
    relatedMessage: InlineKit.Message,
    codePresentation: RichBlockCodePresentation,
    renderStyle: MessageRenderStyle,
    animated: Bool
  ) {
    // An async render may fill or evict the shared cache between measurement
    // and binding. Use the exact measured projection until the normal layout
    // update commits a newer snapshot; never change inline wrapping here.
    guard let math = plan.mathSnapshot, math.signature == plan.mathSignature else {
      assertionFailure("Rich block geometry must be prepared before binding")
      return
    }
    let accessibilityStructureChanged = selectionTopology(for: currentPlan) != selectionTopology(for: plan)
    let identity = BlockContentMessageIdentity(message: relatedMessage)
    let identityChanged = messageIdentity != identity
    if identityChanged {
      prepareForReuse()
      messageIdentity = identity
    }
    let sourceChanged: Bool = switch (previousSource, relatedMessage.text) {
    case (nil, nil): false
    case let (previous?, current?): !previous.utf8.elementsEqual(current.utf8)
    default: true
    }
    let contentChanged = previousContent.map { $0 != content } ?? false
    if previewGallery != nil, sourceChanged || previousContent.map({ $0 != content }) == true {
      // Quick Look owns an immutable tap-time gallery. A streamed structural
      // revision must close only this view's panel before its source nodes move.
      clearPreview()
    }
    let reconciliation = BlockContentReconciler.reconcile(
      previous: previousContent, current: content,
      previousSource: previousSource, currentSource: relatedMessage.text ?? ""
    )
    // Only an update of an already shown message animates nodes in and out; a
    // first bind or a different message appears as a whole.
    let isUpdate = previousContent != nil
    // Text direction by node, to snap a node that changes reading direction instead of
    // sliding it across the row.
    let previousDirections: [BlockContentPath: Bool] = (currentPlan?.nodes ?? []).reduce(into: [:]) {
      if case let .text(text) = $1.kind { $0[$1.path] = text.isRTL }
    }
    previousSource = relatedMessage.text
    previousContent = content
    currentPlan = plan
    lastBind = (content, attributedText, baseFontSize, palette, relatedMessage, codePresentation, renderStyle)
    styleCache.begin(
      source: attributedText,
      environment: .init(baseFontSize: baseFontSize, math: math, palette: palette, appearance: effectiveAppearance)
    )
    let context = RichBlockRenderContext(
      math: math,
      attributedText: attributedText,
      baseFontSize: baseFontSize,
      palette: palette,
      relatedMessage: relatedMessage,
      interactions: .init(
        onTextEntityClick: { [weak self] hit, text in
          self?.onTextEntityClick?(hit, text) ?? false
        },
        onDisclosureToggle: { [weak self] path, expanded in
          self?.onDisclosureToggle?(path, expanded)
        },
        onImageClick: { [weak self] image in
          self?.openImage(image)
        },
        onMessageAction: { [weak self] action in
          self?.onMessageAction?(action)
        },
        onCompose: { [weak self] text in
          self?.onCompose?(text)
        }
      ),
      isContentVisible: isContentVisible,
      codePresentation: codePresentation,
      renderStyle: renderStyle,
      contentHorizontalInset: plan.contentHorizontalInset,
      styleCache: styleCache
    )

    let shouldAnimate = animated && window != nil && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    // Same rule as `animate`: an enclosing zero-duration context is immediate.
    let fadesNodes = shouldAnimate && isUpdate && NSAnimationContext.current.duration > 0

    // Detach the dictionary before applying moves: a swap must not overwrite
    // the view we still need for a later destination.
    var remainingViews = nodeViews
    nodeViews.removeAll(keepingCapacity: true)
    // A block's own parts (a card's command, recap, buttons) aren't reconciled nodes; they
    // follow their block.
    func previousPath(of path: BlockContentPath) -> BlockContentPath? {
      if let mapped = reconciliation.previousPathByCurrentPath[path] { return mapped }
      guard case .part? = path.components.last else { return nil }
      let owner = BlockContentPath(Array(path.components.dropLast()))
      return reconciliation.previousPathByCurrentPath[owner].map { BlockContentPath($0.components + [path.components.last!]) }
    }
    for node in plan.nodes {
      guard let oldPath = previousPath(of: node.path),
            let view = remainingViews[oldPath], view.reuseKind == node.reuseKind
      else { continue }
      nodeViews[node.path] = remainingViews.removeValue(forKey: oldPath)
    }
    var fadeOuts: [RichBlockRenderableView] = []
    for removed in remainingViews.values {
      if fadesNodes {
        // Out of `nodeViews`, so selection and gesture routing already skip it.
        fadingOutViews.append(removed)
        fadeOuts.append(removed)
      } else {
        recycle(removed)
      }
    }

    var frameChanges: [(RichBlockRenderableView, CGRect)] = []
    var fadeIns: [RichBlockRenderableView] = []
    var tookRecycledViews = false
    for node in plan.nodes {
      let view: RichBlockRenderableView
      if let reusable = nodeViews[node.path],
         reusable.reuseKind == node.reuseKind
      {
        view = reusable
      } else {
        if let recycled = takeRecycledView(node.reuseKind) {
          view = recycled
          // Placed like a new view: it appears at its node, not sliding from where it was.
          view.frame = node.frame
          tookRecycledViews = true
        } else {
          view = RichBlockViewFactory.make(for: node)
          addSubview(view)
        }
        nodeViews[node.path] = view
        if fadesNodes {
          view.alphaValue = 0
          fadeIns.append(view)
        }
      }
      // New renderers need their measured bounds before apply; image views use
      // those bounds to choose an initial decode target.
      if view.frame == .zero {
        view.frame = node.frame
      }
      view.apply(node: node, context: context)
      // Rich child text views perform their own native tracking. Connect their
      // existing hold timer independently of the optional selection experiment.
      let supportsTextHold: Bool = switch node.reuseKind {
      case .disclosure, .code: false
      default: onTextLongPress != nil
      }
      let supportsTextClick: Bool = switch node.reuseKind {
      case .text, .listMarker, .quote, .table, .fields, .steps, .callout, .meter: onTextClick != nil
      default: false
      }
      for surface in view.orderedTextSurfaces {
        surface.configureTextLongPress(supportsTextHold ? { [weak self] event in
          self?.onTextLongPress?(event)
        } : nil)
        surface.configureTextClick(supportsTextClick ? { [weak self] surface, point, event in
          self?.onTextClick?(surface, point, event)
        } : nil)
      }
      view.setContentVisible(isContentVisible)
      let flipsDirection: Bool = if case let .text(text) = node.kind,
        let oldPath = reconciliation.previousPathByCurrentPath[node.path],
        let previous = previousDirections[oldPath]
      {
        previous != text.isRTL
      } else {
        false
      }
      if shouldAnimate, !flipsDirection, view.frame != .zero, view.frame != node.frame {
        frameChanges.append((view, node.frame))
      } else {
        view.frame = node.frame
      }
    }

    if tookRecycledViews { restorePlanOrder(plan) }
    animate(frameChanges, fadeIns: fadeIns, fadeOuts: fadeOuts)
    mathMessageStableID = relatedMessage.stableId
    updateMathPreparation(math, layoutSignature: plan.mathSignature)
    if identityChanged || sourceChanged || contentChanged || accessibilityStructureChanged {
      NSAccessibility.post(
        element: self,
        notification: .layoutChanged,
        userInfo: [.uiElements: [self]]
      )
    }
  }

  func applyLayout(_ plan: RichBlockLayoutPlan, animated: Bool) {
    // Some layouts depend on width (a long plan collapses to the blocks that fit), so a
    // resize can add or drop nodes. That needs a full bind, not just new frames.
    if let lastBind, let currentPlan, !Self.sameNodes(currentPlan, plan) {
      update(
        plan: plan,
        content: lastBind.content,
        attributedText: lastBind.attributedText,
        baseFontSize: lastBind.baseFontSize,
        palette: lastBind.palette,
        relatedMessage: lastBind.relatedMessage,
        codePresentation: lastBind.codePresentation,
        renderStyle: lastBind.renderStyle,
        animated: false
      )
      return
    }
    currentPlan = plan
    let shouldAnimate = animated && window != nil && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    let frameChanges = plan.nodes.compactMap { node -> (RichBlockRenderableView, CGRect)? in
      guard let view = nodeViews[node.path], view.reuseKind == node.reuseKind else { return nil }
      view.updateLayout(node: node)
      if shouldAnimate, view.frame != .zero, view.frame != node.frame {
        return (view, node.frame)
      }
      view.frame = node.frame
      return nil
    }
    animate(frameChanges)
  }

  /// Formulas count too: one that was just typeset, or drawn again for another appearance, is a new picture.
  private static func sameNodes(_ lhs: RichBlockLayoutPlan, _ rhs: RichBlockLayoutPlan) -> Bool {
    lhs.mathSignature == rhs.mathSignature
      && lhs.nodes.count == rhs.nodes.count
      && zip(lhs.nodes, rhs.nodes).allSatisfy { $0.path == $1.path && $0.reuseKind == $1.reuseKind && sameContent($0, $1) }
  }

  /// streaming: a revealing plan shows more of a code block's text or more of a table's rows than the last one: those
  /// nodes apply again (`bind`), as frames alone don't add lines or cells.
  private static func sameContent(_ lhs: RichBlockLayoutPlan.Node, _ rhs: RichBlockLayoutPlan.Node) -> Bool {
    switch (lhs.kind, rhs.kind) {
      case let (.code(a), .code(b)): a.rangeLength == b.rangeLength
      case let (.table(a), .table(b)): a.cells.count == b.cells.count
      default: true
    }
  }

  func setContentVisible(_ visible: Bool) {
    guard isContentVisible != visible else { return }
    isContentVisible = visible
    if visible { startMathPreparation() } else { cancelMathPreparation() }
    for view in nodeViews.values {
      view.setContentVisible(visible)
    }
  }

  func consumeNestedHorizontalScroll(_ event: NSEvent) -> Bool {
    guard abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) else { return false }
    let point = convert(event.locationInWindow, from: nil)
    // NSView.hitTest receives a point in the receiver's superview coordinates.
    let pointInSuperview = convert(point, to: superview)
    guard bounds.contains(point),
          var candidate = hitTest(pointInSuperview) else { return false }
    while candidate !== self {
      // Native nested scroll views already applied AppKit's natural direction,
      // momentum, and edge behavior. If the event continues up the responder
      // chain, consume it here so message swipe-to-reply cannot also claim it.
      if candidate is NSScrollView {
        return true
      }
      if let surface = candidate as? RichBlockHorizontalScrollSurface {
        return surface.consumeHorizontalScroll(event)
      }
      guard let parent = candidate.superview else { return false }
      candidate = parent
    }
    return false
  }

  override func prepareForReuse() {
    cancelMathPreparation()
    mathSnapshot = nil
    mathMessageStableID = 0
    clearPreview()
    super.prepareForReuse()
    for view in nodeViews.values {
      recycle(view)
    }
    nodeViews.removeAll(keepingCapacity: true)
    // Their fade completions find nothing left to do.
    for view in fadingOutViews {
      view.prepareForReuse()
      view.removeFromSuperview()
    }
    fadingOutViews.removeAll()
    styleCache.removeAll()
    previousContent = nil
    previousSource = nil
    currentPlan = nil
    lastBind = nil
    messageIdentity = nil
  }

  /// Resets a node view for another message and keeps it, hidden, for a later node of its kind.
  private func recycle(_ view: RichBlockRenderableView) {
    view.prepareForReuse()
    guard Self.recycledKinds.contains(view.reuseKind),
          recycledViews[view.reuseKind, default: []].count < Self.recycledViewsPerKind
    else {
      view.removeFromSuperview()
      return
    }
    view.isHidden = true
    view.alphaValue = 1
    recycledViews[view.reuseKind, default: []].append(view)
  }

  private func takeRecycledView(_ kind: RichBlockRenderKind) -> RichBlockRenderableView? {
    guard let view = recycledViews[kind]?.popLast() else { return nil }
    view.isHidden = false
    return view
  }

  /// Nodes stack in plan order (a quote's fill under its text); a recycled view keeps its old place among the
  /// subviews, so the order is set again when it differs. Setting `subviews` reorders without leaving the window.
  private func restorePlanOrder(_ plan: RichBlockLayoutPlan) {
    var rank: [ObjectIdentifier: Int] = [:]
    for (index, node) in plan.nodes.enumerated() {
      if let view = nodeViews[node.path] { rank[ObjectIdentifier(view)] = index }
    }
    let ranks = subviews.compactMap { rank[ObjectIdentifier($0)] }
    guard zip(ranks, ranks.dropFirst()).contains(where: { $0 > $1 }) else { return }
    let others = subviews.filter { rank[ObjectIdentifier($0)] == nil }
    let nodes = subviews.filter { rank[ObjectIdentifier($0)] != nil }
      .sorted { rank[ObjectIdentifier($0)]! < rank[ObjectIdentifier($1)]! }
    subviews = others + nodes
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window == nil {
      clearPreview()
      cancelMathPreparation()
    } else {
      startMathPreparation()
    }
  }

  private func updateMathPreparation(_ snapshot: RichTextMath.Snapshot?, layoutSignature: Int) {
    if mathSnapshot?.requests != snapshot?.requests || mathSnapshot?.signature != snapshot?.signature
      || mathLayoutSignature != layoutSignature {
      cancelMathPreparation()
    }
    mathSnapshot = snapshot
    mathLayoutSignature = layoutSignature
    startMathPreparation()
  }

  private func cancelMathPreparation() {
    mathGeneration &+= 1
    mathPreparationTask?.cancel()
    mathPreparationTask = nil
    mathPrepared = false
  }

  /// The plan's formulas, or the same ones in this appearance's colors when the plan was made in another one: the theme
  /// changed while the chat was open, or the list kept the plan from before the change.
  private func currentMathSnapshot() -> RichTextMath.Snapshot? {
    guard let lastBind, let planned = currentPlan?.mathAppearance, planned != effectiveAppearance.richBlockName
    else { return mathSnapshot?.refreshed() }
    return RichBlockLayoutPlanner.mathSnapshot(
      content: lastBind.content,
      text: lastBind.attributedText,
      fontSize: lastBind.baseFontSize,
      primaryColor: lastBind.palette.primary,
      secondaryColor: lastBind.palette.secondary,
      includeInlineAttachments: AppSettings.shared.richTextInlineMathEnabled,
      appearance: effectiveAppearance
    )
  }

  private func startMathPreparation() {
    guard window != nil, isContentVisible, !mathPrepared, mathPreparationTask == nil,
          let snapshot = currentMathSnapshot(), !snapshot.requests.isEmpty else { return }
    guard snapshot.hasPending || snapshot.signature != mathLayoutSignature
      || snapshot.signature != mathSnapshot?.signature else {
      mathPrepared = true
      return
    }
    let generation = mathGeneration
    mathPreparationTask = Task { @MainActor [weak self] in
      _ = await RichTextMath.prepare(snapshot.requests)
      guard !Task.isCancelled, let self, self.window != nil,
            self.mathGeneration == generation else { return }
      self.mathPreparationTask = nil
      self.mathPrepared = true
      // Cached success alone is not a change. In particular, rebinding a ready
      // row must never trigger a notification/reload/rebind loop.
      let ready = snapshot.refreshed()
      guard ready.signature != self.mathLayoutSignature || ready.signature != self.mathSnapshot?.signature else { return }
      NotificationCenter.default.post(
        name: .richBlockLayoutStateDidChange, object: self,
        userInfo: ["messageStableID": self.mathMessageStableID]
      )
    }
  }

  /// Native selection/copy controls must consume message-level double clicks.
  /// Hit testing the outer (empty) MessageTextView cannot see rich descendants.
  func interactiveTextHitTest(_ point: NSPoint) -> NSView? {
    guard !isHidden, bounds.contains(point) else { return nil }
    func find(in view: NSView) -> NSView? {
      let local = view.convert(point, from: self)
      // visibleRect can extend outside a non-clipping view's bounds. Without
      // this check, an earlier paragraph steals clicks from following blocks.
      guard !view.isHidden, view.bounds.contains(local), view.visibleRect.contains(local) else { return nil }
      if let disclosure = view as? RichBlockDisclosureNodeView {
        return disclosure.interactiveHitTest(local)
      }
      if let prompts = view as? RichBlockPromptChipsNodeView { return prompts.chip(at: local) }
      if let text = view as? NSTextView, text.isSelectable { return text }
      // Text drawn in a layer (`RichBlockLayerText`) answers for its text as the native view does.
      if let text = view as? CoreTextMessageView, text.surfaceText.length > 0 { return text }
      if view is NSControl || view is RichBlockMathNodeView { return view }
      for child in view.subviews.reversed() {
        if let hit = find(in: child) { return hit }
      }
      return nil
    }
    for node in currentPlan?.nodes ?? [] {
      if let view = nodeViews[node.path], let hit = find(in: view) { return hit }
    }
    return nil
  }

  private struct SelectionTopologyItem: Equatable {
    let path: BlockContentPath
    let kind: RichBlockRenderKind
    let surfaceCount: Int
  }

  private struct SelectionProjection {
    var surfaces: [RichBlockTextSurface]
    var document: [RichTextMultiSurfaceSelection.DocumentItem]
    var literals: [NSAttributedString]
    var roles: [MessageClipboardDocument.SurfaceRole]
    var literalRoles: [MessageClipboardDocument.LiteralRole]
  }

  private func selectionTopology(for plan: RichBlockLayoutPlan?) -> [SelectionTopologyItem] {
    plan?.nodes.compactMap { node in
      let surfaceCount: Int
      switch node.kind {
      case let .text(text):
        if case .listMarker = text.role { return nil }
        surfaceCount = 1
      case .code:
        surfaceCount = 1
      case let .math(math):
        surfaceCount = math.imageSize == nil ? 1 : 0
      case let .table(table):
        surfaceCount = table.cells.count
      default:
        return nil
      }
      return SelectionTopologyItem(path: node.path, kind: node.reuseKind, surfaceCount: surfaceCount)
    } ?? []
  }

  /// Text views in reading order for the message list's selection across blocks and messages.
  func textSelectionProjection() -> MessageTextSelectionProjection? {
    guard let currentPlan, let projection = selectionProjection(for: currentPlan),
          !projection.surfaces.isEmpty
    else { return nil }
    return MessageTextSelectionProjection(
      textViews: projection.surfaces.map(\.selectionTextView),
      document: projection.document,
      literals: projection.literals,
      roles: projection.roles,
      literalRoles: projection.literalRoles
    )
  }

  private func selectionProjection(for plan: RichBlockLayoutPlan) -> SelectionProjection? {
    typealias Role = MessageClipboardDocument.SurfaceRole
    let surfacesByNode = plan.nodes.map { nodeViews[$0.path]?.orderedTextSurfaces ?? [] }
    let surfaces = surfacesByNode.flatMap { $0 }
    var surfaceIndices: [ObjectIdentifier: Int] = [:]
    for (index, surface) in surfaces.enumerated() {
      guard surfaceIndices.updateValue(index, forKey: ObjectIdentifier(surface)) == nil else { return nil }
    }
    var document: [RichTextMultiSurfaceSelection.DocumentItem] = []
    var literals: [NSAttributedString] = []
    var roles = Array(repeating: Role.body, count: surfaces.count)
    var literalRoles: [MessageClipboardDocument.LiteralRole] = []
    let quotePaths = plan.nodes.compactMap { node -> BlockContentPath? in
      if case .quote = node.kind { return node.path }
      return nil
    }

    func listDepth(_ path: BlockContentPath) -> Int {
      path.components.filter {
        if case .listItem = $0 { return true }
        return false
      }.count
    }

    /// What a text node reads as: a list item's text, a heading, quoted text or a paragraph.
    func textRole(_ node: RichBlockLayoutPlan.Node, role: RichBlockTextRole) -> Role {
      let depth = listDepth(node.path)
      if depth > 0 { return .listItem(depth: depth) }
      if case let .heading(level) = role { return .heading(level: level) }
      if quotePaths.contains(where: { node.path.isStrictDescendant(of: $0) }) { return .quote }
      return .body
    }

    func appendLiteral(
      _ source: NSAttributedString,
      role: MessageClipboardDocument.LiteralRole,
      leadingForSurface: Int? = nil,
      separatorAfter: String
    ) {
      guard source.length > 0 else { return }
      let index = literals.count
      literals.append(source)
      literalRoles.append(role)
      document.append(.init(
        content: .literal(index, leadingForSurface: leadingForSurface),
        separatorAfter: separatorAfter
      ))
    }

    func appendSurface(_ surface: RichBlockTextSurface, role: Role, separatorAfter: String) -> Bool {
      guard let index = surfaceIndices[ObjectIdentifier(surface)] else { return false }
      roles[index] = role
      document.append(.init(content: .surface(index), separatorAfter: separatorAfter))
      return true
    }

    for (nodeIndex, node) in plan.nodes.enumerated() {
      let nodeSurfaces = surfacesByNode[nodeIndex]
      switch node.kind {
      case let .text(text):
        if case .listMarker = text.role {
          guard let marker = nodeViews[node.path] as? RichBlockListMarkerNodeView else { continue }
          let markerRole = MessageClipboardDocument.LiteralRole.listMarker(.init(rendered: marker.selectionSource.string))
          for candidateIndex in plan.nodes.indices.dropFirst(nodeIndex + 1) {
            let candidate = plan.nodes[candidateIndex]
            guard candidate.path.isStrictDescendant(of: node.path) else { break }
            if let surface = surfacesByNode[candidateIndex].first,
               let target = surfaceIndices[ObjectIdentifier(surface)] {
              appendLiteral(marker.selectionSource, role: markerRole, leadingForSurface: target, separatorAfter: " ")
              break
            }
            if case .math = candidate.kind,
               let math = nodeViews[candidate.path] as? RichBlockMathNodeView,
               math.selectionSource.length > 0 {
              appendLiteral(marker.selectionSource, role: markerRole, separatorAfter: " ")
              break
            }
          }
        } else {
          for surface in nodeSurfaces {
            guard appendSurface(surface, role: textRole(node, role: text.role), separatorAfter: "\n") else { return nil }
          }
        }
      case let .code(code):
        for surface in nodeSurfaces {
          guard appendSurface(surface, role: .code(language: code.language), separatorAfter: "\n") else { return nil }
        }
      case .math:
        let depth = listDepth(node.path)
        if let surface = nodeSurfaces.first {
          let role: Role = depth > 0 ? .listItem(depth: depth) : .body
          guard nodeSurfaces.count == 1, appendSurface(surface, role: role, separatorAfter: "\n") else { return nil }
        } else if let math = nodeViews[node.path] as? RichBlockMathNodeView {
          appendLiteral(math.selectionSource, role: .block, separatorAfter: "\n")
        }
      case let .table(table):
        guard nodeSurfaces.count == table.cells.count else { return nil }
        var row = 0
        var column = 0
        for index in table.cells.indices {
          if index > 0, table.cells[index].frame.minY != table.cells[index - 1].frame.minY {
            row += 1
            column = 0
          }
          let sameRow = index + 1 < table.cells.count
            && table.cells[index].frame.minY == table.cells[index + 1].frame.minY
          let role = Role.tableCell(table: nodeIndex, row: row, column: column, isHeader: table.cells[index].isHeader)
          guard appendSurface(nodeSurfaces[index], role: role, separatorAfter: sameRow ? "\t" : "\n") else { return nil }
          column += 1
        }
      case .fields, .steps, .callout, .meter, .form, .agentCard, .review, .promptChips:
        for surface in nodeSurfaces {
          guard appendSurface(surface, role: .body, separatorAfter: "\n") else { return nil }
        }
      case .separator, .image, .album, .quote, .diff, .widget, .agentActions:
        guard nodeSurfaces.isEmpty else { return nil }
      }
    }
    guard surfaces.isEmpty || !document.isEmpty else { return nil }
    return SelectionProjection(
      surfaces: surfaces,
      document: document,
      literals: literals,
      roles: roles,
      literalRoles: literalRoles
    )
  }


  private var readyImageOccurrences: [BlockImageOccurrence] {
    (currentPlan?.nodes ?? []).flatMap { node -> [BlockImageOccurrence] in
      let images: [RichBlockLayoutPlan.ImageNode]
      switch node.kind {
      case let .image(image): images = [image]
      case let .album(album): images = album.items
      default: return []
      }
      return images.compactMap { image in
        guard case let .ready(photo) = image.state, photo.hasDisplayablePreview else { return nil }
        return BlockImageOccurrence(path: image.path, photo: photo)
      }
    }
  }

  private func imageView(at path: BlockContentPath, photoID: Int64) -> RichBlockImageNodeView? {
    if let image = nodeViews[path] as? RichBlockImageNodeView, image.matches(photoID: photoID) { return image }
    guard case .albumImage? = path.components.last else { return nil }
    let parent = BlockContentPath(Array(path.components.dropLast()))
    return (nodeViews[parent] as? RichBlockAlbumNodeView)?.imageView(at: path, photoID: photoID)
  }

  /// Receives a point in this view's coordinates. Clipping matters for scrolled
  /// albums; an offscreen occurrence must not claim a message gesture.
  func interactiveImageHitTest(_ point: NSPoint) -> NSView? {
    guard !isHidden, bounds.contains(point) else { return nil }
    // Hit testing does not construct a gallery or touch photo/cache metadata.
    for node in currentPlan?.nodes ?? [] {
      guard let view = nodeViews[node.path] else { continue }
      if let image = view as? RichBlockImageNodeView, !image.isHidden,
         image.canOpenPreview,
         image.bounds.contains(image.convert(point, from: self)),
         image.visibleRect.contains(image.convert(point, from: self))
      {
        return image
      }
      if let album = view as? RichBlockAlbumNodeView,
         let hit = album.interactiveImageHitTest(album.convert(point, from: self))
      {
        return hit
      }
    }
    return nil
  }

  private func openImage(_ image: BlockImageOccurrence) {
    guard window != nil, let gallery = BlockImageGallery(
      images: readyImageOccurrences, selectedPath: image.path, selectedPhotoID: image.photo.id,
      resolveURL: { photo in
        if let cached = FileCache.cachedLocalURL(photo: photo) { return cached }
        guard let size = photo.bestPhotoSize(), size.type != "s", let cdnURL = size.cdnUrl else { return nil }
        return URL(string: cdnURL)
      }
    ) else { return }
    clearPreview()
    previewGallery = gallery
    let generation = previewGeneration
    let selected = gallery.items[gallery.initialIndex]
    for item in gallery.items {
      if let url = FileCache.cachedLocalURL(photo: item.image.photo) { previewURLs[item.occurrenceID] = url }
    }
    if previewURLs[selected.occurrenceID] != nil {
      guard publishPreviewItems(generation: generation) else { return }
    } else {
      loadingPreviewView = imageView(at: image.path, photoID: image.photo.id)
      loadingPreviewView?.setPreviewLoading(true)
    }

    // Existing FileCache owns downloads and deduplicates requests. This task only
    // materializes the tap snapshot, selected first; it never holds a cell across await.
    let order = [selected] + gallery.items.filter { $0.occurrenceID != selected.occurrenceID }
    previewLoadTask = Task { [weak self] in
      for item in order {
        guard !Task.isCancelled, self?.previewGeneration == generation else { return }
        if self?.previewURLs[item.occurrenceID] != nil { continue }
        let photo = item.image.photo
        let url = await FileCache.shared.downloadAndWait(photo: photo)
        guard !Task.isCancelled, self?.previewGeneration == generation else { return }
        guard let url else {
          if item.occurrenceID == selected.occurrenceID {
            self?.previewFailed(generation: generation)
            return
          }
          continue
        }
        self?.previewURLs[item.occurrenceID] = url
        guard self?.publishPreviewItems(generation: generation) == true else { return }
      }
      if self?.previewGeneration == generation { self?.previewLoadTask = nil }
    }
  }

  @discardableResult
  private func publishPreviewItems(generation: UInt64) -> Bool {
    guard previewGeneration == generation, let gallery = previewGallery, let window else { return false }
    guard let panel = QLPreviewPanel.shared() else { clearPreview(); return false }
    let selectedID: Int64
    if previewWasPresented {
      guard controlsPreviewPanel(panel), panel.isVisible,
            let current = panel.currentPreviewItem as? RichBlockPreviewItem
      else { clearPreview(); return false }
      selectedID = current.occurrenceID
    } else {
      selectedID = gallery.items[gallery.initialIndex].occurrenceID
      // A delayed click cannot steal focus or open a recycled/removed occurrence.
      guard window.isKeyWindow,
            gallery.sourcePath(for: selectedID, in: readyImageOccurrences) != nil
      else { clearPreview(); return false }
    }
    guard let projection = gallery.localProjection(urlsByOccurrence: previewURLs, selectedOccurrenceID: selectedID)
    else { return false }
    previewItems = projection.items.map { RichBlockPreviewItem(occurrenceID: $0.occurrenceID, url: $0.url) }
    if !previewWasPresented {
      guard window.makeFirstResponder(self) else { clearPreview(); return false }
      panel.updateController()
      guard controlsPreviewPanel(panel) else { clearPreview(); return false }
    }
    panel.reloadData()
    panel.currentPreviewItemIndex = projection.selectedIndex
    if !previewWasPresented {
      previewWasPresented = true
      panel.makeKeyAndOrderFront(nil)
    }
    loadingPreviewView?.setPreviewLoading(false)
    loadingPreviewView = nil
    return true
  }

  private func previewFailed(generation: UInt64) {
    guard previewGeneration == generation else { return }
    let showError = window?.isKeyWindow == true
    clearPreview()
    if showError { ToastCenter.shared.showError(String(localized: "Unable to open image. Please try again.")) }
  }

  private func controlsPreviewPanel(_ panel: QLPreviewPanel) -> Bool {
    (panel.dataSource as AnyObject?) === self
  }

  private func clearPreview() {
    previewGeneration &+= 1
    previewLoadTask?.cancel()
    previewLoadTask = nil
    loadingPreviewView?.setPreviewLoading(false)
    loadingPreviewView = nil
    previewGallery = nil
    previewItems = []
    previewURLs = [:]
    previewWasPresented = false
    if QLPreviewPanel.sharedPreviewPanelExists(), let panel = QLPreviewPanel.shared(), controlsPreviewPanel(panel) {
      // Clear the delegate before orderOut to avoid reentrant teardown callbacks.
      panel.dataSource = nil
      panel.delegate = nil
      panel.orderOut(nil)
      // Relinquish the responder controller too, so a later click can begin
      // control again even when this view remains first responder.
      panel.updateController()
    }
  }

  override func acceptsPreviewPanelControl(_ panel: QLPreviewPanel!) -> Bool {
    window != nil && !previewItems.isEmpty
  }

  override func beginPreviewPanelControl(_ panel: QLPreviewPanel!) {
    panel.dataSource = self
    panel.delegate = self
    panel.reloadData()
  }

  override func endPreviewPanelControl(_ panel: QLPreviewPanel!) {
    if controlsPreviewPanel(panel) {
      panel.dataSource = nil
      panel.delegate = nil
    }
    clearPreview()
  }

  private func previewSource(for item: QLPreviewItem?) -> RichBlockImageNodeView? {
    guard let item = item as? RichBlockPreviewItem, let gallery = previewGallery,
          let image = gallery.items.first(where: { $0.occurrenceID == item.occurrenceID })?.image,
          let path = gallery.sourcePath(for: item.occurrenceID, in: readyImageOccurrences),
          let source = imageView(at: path, photoID: image.photo.id), source.window != nil,
          !source.visibleRect.isEmpty
    else { return nil }
    return source
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    mathPreparationTask?.cancel()
    clearPreview()
  }

  /// Callers only pass fades when the enclosing context animates (see `update`).
  private func animate(
    _ changes: [(RichBlockRenderableView, CGRect)],
    fadeIns: [RichBlockRenderableView] = [],
    fadeOuts: [RichBlockRenderableView] = []
  ) {
    guard !changes.isEmpty || !fadeIns.isEmpty || !fadeOuts.isEmpty else { return }
    // Honor the enclosing row's immediate layout for local disclosure clicks.
    guard NSAnimationContext.current.duration > 0 else {
      for (view, frame) in changes { view.frame = frame }
      for view in fadeIns { view.alphaValue = 1 }
      finishFadingOut(fadeOuts)
      return
    }
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.16
      context.timingFunction = CAMediaTimingFunction(name: .easeOut)
      for (view, frame) in changes {
        view.animator().frame = frame
      }
      for view in fadeIns {
        view.animator().alphaValue = 1
      }
      for view in fadeOuts {
        view.animator().alphaValue = 0
      }
    } completionHandler: { [weak self] in
      guard !fadeOuts.isEmpty else { return }
      self?.finishFadingOut(fadeOuts)
    }
  }

  /// Skips views a reset already removed.
  private func finishFadingOut(_ views: [RichBlockRenderableView]) {
    for view in views {
      guard let index = fadingOutViews.firstIndex(where: { $0 === view }) else { continue }
      fadingOutViews.remove(at: index)
      view.prepareForReuse()
      view.removeFromSuperview()
    }
  }

  // Fading views stay on screen but must not take clicks from the live nodes
  // underneath, so they are skipped here.
  override func hitTest(_ point: NSPoint) -> NSView? {
    guard !fadingOutViews.isEmpty else { return super.hitTest(point) }
    guard !isHidden, frame.contains(point) else { return nil }
    let local = convert(point, from: superview)
    for child in subviews.reversed() where !fadingOutViews.contains(where: { $0 === child }) {
      if let hit = child.hitTest(local) { return hit }
    }
    return self
  }
}

extension RichBlockContentView: QLPreviewPanelDataSource, QLPreviewPanelDelegate {
  func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int { previewItems.count }

  func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> QLPreviewItem! {
    previewItems.indices.contains(index) ? previewItems[index] : nil
  }

  func previewPanel(_ panel: QLPreviewPanel!, sourceFrameOnScreenFor item: QLPreviewItem!) -> NSRect {
    guard let source = previewSource(for: item), let window = source.window else { return .zero }
    return window.convertToScreen(source.convert(source.visibleRect, to: nil))
  }

  func previewPanel(_ panel: QLPreviewPanel!, transitionImageFor item: QLPreviewItem!,
                    contentRect: UnsafeMutablePointer<NSRect>!) -> Any! {
    previewSource(for: item)?.displayedImage
  }

  func windowWillClose(_ notification: Notification) {
    guard let panel = notification.object as? QLPreviewPanel, controlsPreviewPanel(panel) else { return }
    clearPreview()
  }
}

private final class RichBlockPreviewItem: NSObject, QLPreviewItem {
  let occurrenceID: Int64
  let previewItemURL: URL?
  var previewItemTitle: String? { String(localized: "Image") }

  init(occurrenceID: Int64, url: URL) {
    self.occurrenceID = occurrenceID
    previewItemURL = url
  }
}

private extension BlockContentPath {
  func isStrictDescendant(of ancestor: Self) -> Bool {
    components.count > ancestor.components.count
      && Array(components.prefix(ancestor.components.count)) == ancestor.components
  }
}
