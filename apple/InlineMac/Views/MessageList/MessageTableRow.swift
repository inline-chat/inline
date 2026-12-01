import AppKit
import InlineKit
import Logger

typealias MessageAvatarSwipeProvider = (NSView) -> NSView?

protocol MessageTableRenderableView: AnyObject {
  func updateTextAndSize(fullMessage: FullMessage, props: MessageViewProps, animate: Bool)
  func updateSize(props: MessageViewProps)
  func reflectBoundsChange(fraction: CGFloat)
  func setScrollState(_ state: MessageListScrollState)
  func setListHoverState(_ isHovered: Bool)
  func containsListHoverPoint(_ point: NSPoint, from coordinateView: NSView) -> Bool
  func avatarOverlayItem(in coordinateView: NSView) -> MessageAvatarOverlayItem?
  func setAvatarSwipeProvider(_ provider: MessageAvatarSwipeProvider?)
  /// Shows or hides what waits for a streaming body to finish (the time and status). Cheap: the end of a stream
  /// can re-plan a row to the plan it already shows, which configures nothing else.
  func syncStreamingState()
  func reset()
}

extension MessageTableRenderableView where Self: NSView {
  func setListHoverState(_: Bool) {}

  func containsListHoverPoint(_: NSPoint, from _: NSView) -> Bool {
    false
  }

  func avatarOverlayItem(in coordinateView: NSView) -> MessageAvatarOverlayItem? {
    nil
  }

  func setAvatarSwipeProvider(_: MessageAvatarSwipeProvider?) {}

  func syncStreamingState() {}
}

extension MessageViewAppKit: MessageTableRenderableView {}
extension MinimalMessageViewAppKit: MessageTableRenderableView {}

class MessageTableCell: NSView {
  private var messageView: (NSView & MessageTableRenderableView)?
  private var currentContent: (message: FullMessage, props: MessageViewProps)?
  private let log = Log.scoped("MessageTableCell", enableTracing: false)
  private var dependencies: AppDependencies?
  private var avatarSwipeProvider: MessageAvatarSwipeProvider?
  /// Trailing room for the selection checkbox; the message narrows so leading content and avatars stay put.
  static let forwardSelectionInset: CGFloat = 36
  /// The checkbox keeps the message side padding from the trailing edge.
  private static let forwardSelectionCheckmarkCenterInset =
    Theme.messageSidePadding + ForwardMessageSelectionCheckmark.size / 2
  private var forwardSelectionCheckmark: ForwardMessageSelectionCheckmark?
  private var forwardSelectionActive = false

  /// The rendered message's text, for the list's selection across blocks and messages.
  var textSelectionSource: MessageTextSelectionSource? {
    messageView as? MessageTextSelectionSource
  }

  /// - Parameter animated: animates entering and leaving selection mode (checkbox slides in from the
  ///   trailing edge while trailing-aligned messages slide aside) and per-row checkbox changes.
  func setForwardSelection(
    active: Bool,
    selectable: Bool,
    selected: Bool,
    animated: Bool = false,
    onToggle: @escaping () -> Void
  ) {
    let wasActive = forwardSelectionActive
    let checkmarkWasVisible = forwardSelectionCheckmark.map { !$0.isHidden } ?? false
    let modeChanged = wasActive != active
    forwardSelectionActive = active
    layoutMessageView()

    let showsCheckmark = active && selectable
    if showsCheckmark {
      let checkmark = forwardSelectionCheckmark ?? makeCheckmark()
      checkmark.setSelected(selected, animated: animated && !modeChanged)
      checkmark.onToggle = onToggle
      if animated, modeChanged {
        SelectionMotion.fade(checkmark, in: true, slideX: Self.forwardSelectionInset)
      } else if !checkmarkWasVisible || !animated {
        checkmark.layer?.removeAllAnimations()
        checkmark.isHidden = false
      }
    } else if let checkmark = forwardSelectionCheckmark {
      checkmark.onToggle = nil
      if animated, modeChanged, checkmarkWasVisible {
        SelectionMotion.fade(checkmark, in: false, slideX: Self.forwardSelectionInset) { [weak self] in
          self?.forwardSelectionActive == false
        }
      } else {
        checkmark.layer?.removeAllAnimations()
        checkmark.isHidden = true
      }
    }

    if animated, modeChanged {
      SelectionMotion.slide(messageView?.layer, fromX: active ? selectionSlideDistance : -selectionSlideDistance)
    }
  }

  /// How far left the visible message moves when the checkbox column opens: leading-aligned
  /// messages stay put, outgoing bubbles keep their gap to the checkbox, and centered service rows move by half.
  private var selectionSlideDistance: CGFloat {
    guard let content = currentContent else { return 0 }
    if content.message.message.isServiceMessage { return Self.forwardSelectionInset / 2 }
    if content.props.renderStyle == .bubble, content.message.message.out == true { return Self.forwardSelectionInset }
    return 0
  }

  private func makeCheckmark() -> ForwardMessageSelectionCheckmark {
    let checkmark = ForwardMessageSelectionCheckmark()
    // Placed by frame (`layoutMessageView`), centered near the trailing edge.
    checkmark.translatesAutoresizingMaskIntoConstraints = true
    checkmark.isHidden = true
    addSubview(checkmark)
    forwardSelectionCheckmark = checkmark
    layoutMessageView()
    return checkmark
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    let hit = super.hitTest(point)
    MessageGestureTrace.trace("MessageTableCell.hitTest messageId=\(currentContent?.message.message.messageId ?? 0) parentPoint=\(MessageGestureTrace.point(point)) local=\(MessageGestureTrace.point(convert(point, from: superview))) cell=\(MessageGestureTrace.view(self)) rendered=\(MessageGestureTrace.view(messageView)) hit=\(MessageGestureTrace.view(hit))")
    return hit
  }

  override func mouseDown(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.mouseDown messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.mouseDown(with: event)
  }

  override func mouseUp(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.mouseUp messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.mouseUp(with: event)
  }

  override func mouseDragged(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.mouseDragged messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.mouseDragged(with: event)
  }

  override func rightMouseDown(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.rightMouseDown messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.rightMouseDown(with: event)
  }

  override func rightMouseUp(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.rightMouseUp messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.rightMouseUp(with: event)
  }

  override func rightMouseDragged(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.rightMouseDragged messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.rightMouseDragged(with: event)
  }

  override func otherMouseDragged(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.otherMouseDragged messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.otherMouseDragged(with: event)
  }

  override func otherMouseDown(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.otherMouseDown messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.otherMouseDown(with: event)
  }

  override func otherMouseUp(with event: NSEvent) {
    MessageGestureTrace.trace("MessageTableCell.otherMouseUp messageId=\(currentContent?.message.message.messageId ?? 0) \(MessageGestureTrace.eventDescription(event))")
    super.otherMouseUp(with: event)
  }

  override init(frame: NSRect) {
    super.init(frame: frame)
    setupView()
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    setupView()
  }

  private func setupView() {
    wantsLayer = true
    // Swipe-to-reply translates the message and its reply arrow outside the cell.
    clipsToBounds = false
    layer?.backgroundColor = .clear
    layerContentsRedrawPolicy = .onSetNeedsDisplay
  }

  private var wasTranslated: Bool? = nil

  func setDependencies(_ dependencies: AppDependencies) {
    self.dependencies = dependencies
    (messageView as? ServiceMessageViewAppKit)?.setDependencies(dependencies)
  }

  func setAvatarSwipeProvider(_ provider: MessageAvatarSwipeProvider?) {
    avatarSwipeProvider = provider
    messageView?.setAvatarSwipeProvider(provider)
  }

  func configure(with message: FullMessage, props: MessageViewProps, animate: Bool = true) {
    defer { wasTranslated = message.isTranslated }

    if message == currentContent?.message,
       props == currentContent?.props,
       // And same translation
       wasTranslated == message.isTranslated
    {
      // layoutSubtreeIfNeeded()
      // added this to solve the clipping issue in scroll view on last message when it was multiline and initial height
      // was calculated with a wider width during the table view setup
      // Update: commented when I was debugging slow message sending
      PerformanceTrace.event("CellUnchanged", category: .messages)
      #if DEBUG
      MessageListPerfCounters.noteCell(.unchanged)
      #endif
      // A stream's end re-plans its row; the plan can be the one already shown.
      messageView?.syncStreamingState()
      return
    }

    // ONLY SIZE CHANGE
    if let currentContent,
       // has view
       messageView != nil,
       // same message
       currentContent.message == message,
       // and translate not changed
       wasTranslated == message.isTranslated,
       // different width and height (ie. window resized)
       currentContent.props.equalExceptSize(props),
       currentContent.props.layout.hasSameRichBlockTopology(as: props.layout),
       currentContent.props.layout.hasSameConstraintTopology(as: props.layout)
    {
      let span = PerformanceTrace.begin("CellResize", category: .messages)
      defer { span.end() }
      #if DEBUG
      MessageListPerfCounters.noteCell(.resized)
      #endif
      self.currentContent = (message, props)
      log.trace("updating message size \(currentContent.message.message.id ?? 0)")
      updateSize()
      return
    }

    // RE-USE
    // Minimal rows keep their view across senders and group positions: the update path adds, fills or removes the
    // name label and avatar and sets the spacing. Bot action rows are excluded, since their observation captures the
    // sender.
    let reusesAcrossSenders = !message.message.isServiceMessage
      && currentContent.map { Self.reusesAcrossSenders(from: $0.props, to: props) } ?? false
    if let currentContent,
       // has view
       messageView != nil,
       // same sender
       currentContent.message.message.fromId == message.message.fromId || reusesAcrossSenders,
       // same message layout
       currentContent.message.message.out == message.message.out || reusesAcrossSenders,
       currentContent.message.message.isServiceMessage == message.message.isServiceMessage,
       // another reply target: the update path fills the reply preview when the target is loaded
       currentContent.message.message.repliedToMessageId == message.message.repliedToMessageId
         || Self.fillsReplyPreview(message),
       // the same file, photo, video or document, or none: the update path removes media, never swaps it
       Self.keepsOrDropsMedia(from: currentContent.message, to: message),
       // Reactions: the update path rebuilds the chips (unanimated for another message).
       currentContent.message.repliedToMessage?.id == message.repliedToMessage?.id || Self.fillsReplyPreview(message),
       // same message-level layout flags and same constraint graph; bubble rows lay out from the plan on every
       // pass and sync what group position decides (tail, "Sent via", upload bar) on update
       reusesAcrossSenders
         ? currentContent.props.equalExceptSizeAndAnyGroupPosition(props)
         : props.renderStyle == .bubble && !message.message.isServiceMessage
         ? currentContent.props.equalExceptSizeAndAnyGroupPosition(props)
         : currentContent.props.equalExceptSize(props),
       Self.reusesShape(from: currentContent.props.layout, to: props.layout)
    // For now, recreate if moving from single line to multi line
    // , currentContent.props.layout.isSingleLine == props.layout.isSingleLine
    // different text
    // currentContent.message.message.text != message.message.text
    {
      let span = PerformanceTrace.begin("CellReconfigure", category: .messages)
      defer { span.end() }
      #if DEBUG
      MessageListPerfCounters.noteCell(.reconfigured)
      log.trace("updating message text and size")
      log.trace("transforming cell from \(currentContent.message.message.id) to \(message.message.id)")
      #endif
      self.currentContent = (message, props)
      // Only animate if same message
      let animateForReal = animate && currentContent.message.message.id == message.message.id
      updateTextAndSize(animate: animateForReal)

      return
    }

    // Too expensive.
//    log.trace("""
//    recreating message view for \(message.message.id)
//
//    previous: \(currentContent?.message.debugDescription ?? "nil")
//    new: \(message.debugDescription)
//    """)

    let span = PerformanceTrace.begin("CellBuild", category: .messages)
    defer { span.end() }
    #if DEBUG
    MessageListPerfCounters.noteRebuild(
      messageView == nil ? "fresh" : Self.rebuildReasons(from: currentContent, to: (message, props))
    )
    #endif
    currentContent = (message, props)
    updateContent()
    #if DEBUG
    MessageListPerfCounters.noteCell(.built)
    if let messageView {
      MessageListPerfCounters.noteBuiltRow(messageView)
    }
    #endif
  }

  /// The reply preview can show `message`'s reply target in place of another one (a preview without a sender keeps
  /// the previous name).
  private static func fillsReplyPreview(_ message: FullMessage) -> Bool {
    message.repliedToMessage?.from != nil
  }

  private static func keepsOrDropsMedia(from old: FullMessage, to new: FullMessage) -> Bool {
    func keepsOrDrops<ID: Equatable>(_ old: ID?, _ new: ID?) -> Bool { new == nil || old == new }
    return keepsOrDrops(old.file?.id, new.file?.id)
      && keepsOrDrops(old.photoInfo?.id, new.photoInfo?.id)
      && keepsOrDrops(old.videoInfo?.id, new.videoInfo?.id)
      && keepsOrDrops(old.documentInfo?.id, new.documentInfo?.id)
  }

  /// Shape changes the message views make in place on update (frames come from the plan on every pass): the name
  /// label, inline avatar, forward header, reply preview, text and reactions come and go, the time and reactions
  /// move, and media can leave. The rest keeps its views and must match.
  private static func reusesShape(
    from old: MessageSizeCalculator.LayoutPlans, to new: MessageSizeCalculator.LayoutPlans
  ) -> Bool {
    (old.hasPhoto == new.hasPhoto || !new.hasPhoto)
      && (old.hasVideo == new.hasVideo || !new.hasVideo)
      && (old.hasDocument == new.hasDocument || !new.hasDocument)
      && old.hasReplyThreadSummary == new.hasReplyThreadSummary
      && old.hasActionsRows == new.hasActionsRows
      && old.hasAttachments == new.hasAttachments
      && old.attachmentItems.map(\.size.height) == new.attachmentItems.map(\.size.height)
      && old.attachmentItems.elementsEqual(new.attachmentItems) {
        $0.urlPreview?.mode == $1.urlPreview?.mode && $0.urlPreview?.largeStyle == $1.urlPreview?.largeStyle
      }
  }

  private static func reusesAcrossSenders(from old: MessageViewProps, to new: MessageViewProps) -> Bool {
    old.renderStyle == .minimal && new.renderStyle == .minimal
      && !old.layout.hasActionsRows && !new.layout.hasActionsRows
  }

  #if DEBUG
  /// Every reuse check in `configure` that failed, for the perf counters.
  private static func rebuildReasons(
    from previous: (message: FullMessage, props: MessageViewProps)?,
    to next: (message: FullMessage, props: MessageViewProps)
  ) -> String {
    guard let previous else { return "nocontent" }
    let a = previous.message, b = next.message
    let ap = previous.props, bp = next.props
    let al = ap.layout, bl = bp.layout
    var r: [String] = []
    func check(_ name: String, _ same: Bool) { if !same { r.append(name) } }
    check("samemsg", a.message.id != b.message.id)
    let acrossSenders = !b.message.isServiceMessage && reusesAcrossSenders(from: ap, to: bp)
    check("sender", acrossSenders || a.message.fromId == b.message.fromId)
    check("out", acrossSenders || a.message.out == b.message.out)
    check("service", a.message.isServiceMessage == b.message.isServiceMessage)
    check("replyid", a.message.repliedToMessageId == b.message.repliedToMessageId || fillsReplyPreview(b))
    check("media", keepsOrDropsMedia(from: a, to: b))
    check("replied", a.repliedToMessage?.id == b.repliedToMessage?.id || fillsReplyPreview(b))
    check("typo", ap.typographyRevision == bp.typographyRevision)
    let anyGroupPosition = acrossSenders || (bp.renderStyle == .bubble && !b.message.isServiceMessage)
    check("gfirst", anyGroupPosition || ap.firstInGroup == bp.firstInGroup)
    check("glast", anyGroupPosition || ap.lastInGroup == bp.lastInGroup)
    check("gday", anyGroupPosition || ap.renderStyle == .bubble || ap.startsAfterDaySeparator == bp.startsAfterDaySeparator)
    check("gedge", anyGroupPosition || (ap.isLastMessage == bp.isLastMessage && ap.isFirstMessage == bp.isFirstMessage))
    check("pother", ap.isRtl == bp.isRtl && ap.isDM == bp.isDM && ap.renderStyle == bp.renderStyle
      && ap.interactionMode == bp.interactionMode && ap.replyThreadTitle == bp.replyThreadTitle
      && ap.usesAvatarOverlay == bp.usesAvatarOverlay
      && ap.richBlockCodePresentation == bp.richBlockCodePresentation && ap.translated == bp.translated
      && ap.album == bp.album)
    check("shmedia", (al.hasPhoto == bl.hasPhoto || !bl.hasPhoto) && (al.hasVideo == bl.hasVideo || !bl.hasVideo)
      && (al.hasDocument == bl.hasDocument || !bl.hasDocument))
    check("shattach", al.hasAttachments == bl.hasAttachments
      && al.attachmentItems.map(\.size.height) == bl.attachmentItems.map(\.size.height))
    check("shother", al.hasReplyThreadSummary == bl.hasReplyThreadSummary && al.hasActionsRows == bl.hasActionsRows)
    if r.isEmpty { r.append("constraintshape") }
    return r.joined(separator: "_")
  }
  #endif

  func updateTextAndSize(animate: Bool = true) {
    guard let content = currentContent else { return }
    guard let messageView else { return }

    messageView.updateTextAndSize(fullMessage: content.0, props: content.1, animate: animate)
  }

  func updateSizeWithProps(props: MessageViewProps) {
    guard let messageView else { return }
    currentContent?.props = props
    messageView.updateSize(props: props)
  }

  func updateSize() {
    guard let content = currentContent else { return }
    guard let messageView else { return }

    messageView.updateSize(props: content.1)
  }

  private func updateContent() {
    guard let content = currentContent else { return }
    // Update subviews with new content

    messageView?.removeFromSuperview()

    let newMessageView: (NSView & MessageTableRenderableView)
    switch (content.0.message.isServiceMessage, content.1.renderStyle) {
    case (true, _):
      newMessageView = ServiceMessageViewAppKit(fullMessage: content.0, dependencies: dependencies)
    case (false, .bubble):
      newMessageView = MessageViewAppKit(
        fullMessage: content.0,
        props: content.1,
        dependencies: dependencies,
        isScrolling: scrollState.isScrolling
      )
    case (false, .minimal):
      newMessageView = MinimalMessageViewAppKit(
        fullMessage: content.0,
        props: content.1,
        dependencies: dependencies,
        isScrolling: scrollState.isScrolling
      )
    }

    newMessageView.setAvatarSwipeProvider(avatarSwipeProvider)

    // Placed by frame (`layoutMessageView`): rows run no constraints.
    newMessageView.translatesAutoresizingMaskIntoConstraints = true
    addSubview(newMessageView)
    messageView = newMessageView
    layoutMessageView()
  }

  override func setFrameSize(_ newSize: NSSize) {
    let changed = newSize != frame.size
    super.setFrameSize(newSize)
    if changed { needsLayout = true }
  }

  /// The message fills the row, less the selection checkbox's column on the trailing side.
  private func layoutMessageView() {
    let mirrored = userInterfaceLayoutDirection == .rightToLeft
    guard let messageView else {
      layoutCheckmark(mirrored: mirrored)
      return
    }
    let inset = forwardSelectionActive ? Self.forwardSelectionInset : 0
    let frame = NSRect(
      x: mirrored ? inset : 0,
      y: 0,
      width: max(0, bounds.width - inset),
      height: bounds.height
    )
    if messageView.frame != frame { messageView.frame = frame }
    layoutCheckmark(mirrored: mirrored)
  }

  private func layoutCheckmark(mirrored: Bool) {
    guard let checkmark = forwardSelectionCheckmark else { return }
    let size = ForwardMessageSelectionCheckmark.size
    let centerX = mirrored
      ? Self.forwardSelectionCheckmarkCenterInset
      : bounds.width - Self.forwardSelectionCheckmarkCenterInset
    let alignmentRect = NSRect(x: centerX - size / 2, y: (bounds.height - size) / 2, width: size, height: size)
    let frame = backingAlignedRect(checkmark.frame(forAlignmentRect: alignmentRect), options: .alignAllEdgesNearest)
    if checkmark.frame != frame { checkmark.frame = frame }
  }

  func reflectBoundsChange(fraction: CGFloat) {
    messageView?.reflectBoundsChange(fraction: fraction)
  }

  func avatarOverlayItem(in coordinateView: NSView) -> MessageAvatarOverlayItem? {
    messageView?.avatarOverlayItem(in: coordinateView)
  }

  func setMessageHoverState(_ isHovered: Bool) {
    messageView?.setListHoverState(isHovered)
  }

  var quickActionsMessageView: MinimalMessageViewAppKit? {
    messageView as? MinimalMessageViewAppKit
  }

  func containsMessageHoverPoint(_ point: NSPoint, from coordinateView: NSView) -> Bool {
    messageView?.containsListHoverPoint(point, from: coordinateView) ?? false
  }

  private var scrollState: MessageListScrollState = .idle
  func setScrollState(_ state: MessageListScrollState) {
    scrollState = state
    messageView?.setScrollState(state)
  }

  private var highlightGeneration = 0

  /// Flashes the row, or with `quote`, tints the quoted text when the message shows it.
  /// `flashesRow` flashes the row as well, held longer, so a search match is easy to spot.
  /// `messageId` is the message the jump was for: on an album, its tile flashes too.
  func highlight(quote: String? = nil, flashesRow: Bool = false, messageId: Int64? = nil) {
    if let quote, let messageView {
      // A shade of the message's own bubble; minimal rows have none and get a faint gray.
      let color = (messageView as? MessageViewAppKit)?.quoteHighlightColor
        ?? NSColor.labelColor.withAlphaComponent(0.1).cgColor
      if messageView.highlightQuote(quote, color: color), !flashesRow { return }
    }
    let currentMsgId = currentContent?.message.message.messageId
    let holdDuration: TimeInterval = flashesRow ? 1.2 : 0.4
    // An album item a reply leads to is marked on its own tile, as Telegram does.
    if let messageId {
      if let messageView = messageView as? MessageViewAppKit {
        messageView.highlightAlbumItem(messageId: messageId, fadeIn: 0.2, hold: holdDuration + 0.2, fadeOut: 0.35)
      } else if let messageView = messageView as? MinimalMessageViewAppKit {
        messageView.highlightAlbumItem(messageId: messageId, fadeIn: 0.2, hold: holdDuration + 0.2, fadeOut: 0.35)
      }
    }
    // A newer flash on this row (stepping through matches quickly) owns the fade-out.
    highlightGeneration &+= 1
    let generation = highlightGeneration
    layer?.removeAnimation(forKey: "fadeOutAnimation")

    // Create animation
    let fadeIn = CABasicAnimation(keyPath: "backgroundColor")
    fadeIn.fromValue = NSColor.clear.cgColor
    fadeIn.toValue = NSColor.systemGray.withAlphaComponent(0.2).cgColor
    fadeIn.duration = 0.2
    fadeIn.fillMode = .forwards
    fadeIn.isRemovedOnCompletion = false

    // Apply animation
    layer?.add(fadeIn, forKey: "fadeInAnimation")

    // Schedule fade out animation
    DispatchQueue.main.asyncAfter(deadline: .now() + holdDuration) {
      if self.currentContent?.message.message.messageId != currentMsgId {
        // cell was reused
        return
      }
      guard self.highlightGeneration == generation else { return }

      let fadeOut = CABasicAnimation(keyPath: "backgroundColor")
      fadeOut.fromValue = NSColor.systemGray.withAlphaComponent(0.2).cgColor
      fadeOut.toValue = NSColor.clear.cgColor
      fadeOut.duration = 0.25
      fadeOut.fillMode = .forwards
      fadeOut.isRemovedOnCompletion = false

      self.layer?.add(fadeOut, forKey: "fadeOutAnimation")

      // Clean up after animation completes
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
        guard self.highlightGeneration == generation else { return }
        self.layer?.removeAllAnimations()
      }
    }
  }

  // MARK: - Reply thread source

  private var replyThreadSourceLayer: CALayer?
  private var isReplyThreadSource = false

  /// Tints the row while the reply thread it opened is showing in the side pane.
  /// Uses its own sublayer so flash highlights on the cell layer keep working on top.
  func setReplyThreadSourceHighlighted(_ highlighted: Bool, animated: Bool) {
    guard highlighted != isReplyThreadSource else { return }
    isReplyThreadSource = highlighted

    if highlighted, replyThreadSourceLayer == nil, let layer {
      let sourceLayer = CALayer()
      sourceLayer.opacity = 0
      sourceLayer.actions = ["bounds": NSNull(), "position": NSNull()]
      sourceLayer.frame = bounds
      layer.insertSublayer(sourceLayer, at: 0)
      replyThreadSourceLayer = sourceLayer
    }
    updateReplyThreadSourceColor()

    guard let replyThreadSourceLayer else { return }
    let fromOpacity = replyThreadSourceLayer.presentation()?.opacity ?? replyThreadSourceLayer.opacity
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    replyThreadSourceLayer.opacity = highlighted ? 1 : 0
    CATransaction.commit()
    guard animated else {
      replyThreadSourceLayer.removeAnimation(forKey: "opacity")
      return
    }
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = fromOpacity
    fade.duration = 0.2
    replyThreadSourceLayer.add(fade, forKey: "opacity")
  }

  private func updateReplyThreadSourceColor() {
    guard let replyThreadSourceLayer else { return }
    effectiveAppearance.performAsCurrentDrawingAppearance {
      replyThreadSourceLayer.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.08).cgColor
    }
  }

  override func layout() {
    super.layout()
    layoutMessageView()
    replyThreadSourceLayer?.frame = bounds
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateReplyThreadSourceColor()
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    layer?.removeAllAnimations()
    if isReplyThreadSource {
      isReplyThreadSource = false
      replyThreadSourceLayer?.removeAllAnimations()
      replyThreadSourceLayer?.opacity = 0
    }
    wasTranslated = nil
    messageView?.reset()
    forwardSelectionCheckmark?.layer?.removeAllAnimations()
    forwardSelectionCheckmark?.isHidden = true
    forwardSelectionCheckmark?.onToggle = nil
  }
}
