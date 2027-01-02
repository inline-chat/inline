import AppKit
import InlineKit
import InlineUI
import SwiftUI
import Translation

class EmbeddedMessageView: NSView, NSGestureRecognizerDelegate {
  // MARK: - Constants

  private enum Constants {
    static let rectangleWidth: CGFloat = 3
    static let contentSpacing: CGFloat = 6
    static let verticalPadding: CGFloat = 4
    static let horizontalPadding: CGFloat = 6
    static let photoSize: CGFloat = 32
    static let messageReplyPhotoSize: CGFloat = 28
  }

  // MARK: - Properties

  enum Kind {
    case replyInMessage
    case replyingInCompose
    case editingInCompose
    case forwardingInCompose
    case pinnedInHeader
  }

  private var kind: Kind = .replyInMessage
  private var style: EmbeddedMessageStyle

  private var message: Message?
  private var relatedMessage: Message?
  private var senderNameForColor: String?
  private var pressed = false
  private var simplePhotoView: SimplePhotoView?
  private var textLeadingConstraint: NSLayoutConstraint?
  private var nameTrailingConstraint: NSLayoutConstraint?
  private var messageTrailingConstraint: NSLayoutConstraint?
  private var rectangleWidthConstraint: NSLayoutConstraint?
  private var rectangleTopConstraint: NSLayoutConstraint?
  private var rectangleBottomConstraint: NSLayoutConstraint?
  private var heightConstraint: NSLayoutConstraint?
  private var nameLabelHeightConstraint: NSLayoutConstraint?
  private var nameLabelTopConstraint: NSLayoutConstraint?
  private var messageLabelBottomConstraint: NSLayoutConstraint?
  private var photoConstraints: [NSLayoutConstraint] = []

  /// How many messages a forward in the composer holds; the preview shows the first.
  var forwardCount = 1

  private var forwardTitle: String {
    forwardCount == 1 ? String(localized: "Forward Message") : String(localized: "Forward \(forwardCount) Messages")
  }

  /// Header for `.pinnedInHeader`, such as "Pinned Message #2" when a chat has several pins.
  var pinnedHeaderTitle = "Pinned Message" {
    didSet {
      guard kind == .pinnedInHeader, pinnedHeaderTitle != oldValue else { return }
      nameLabel.stringValue = pinnedHeaderTitle
    }
  }

  /// Replaces the default jump-to-message click, for hosts that decide where a click goes.
  var onTap: (() -> Void)?

  var showsBackground: Bool = true {
    didSet {
      applyBackgroundAppearance()
    }
  }

  var showsLeadingBar: Bool = true {
    didSet {
      applyLeadingBarAppearance()
    }
  }

  var textHorizontalPadding: CGFloat = Constants.horizontalPadding {
    didSet {
      textLeadingPadding = textHorizontalPadding
      textTrailingPadding = textHorizontalPadding
    }
  }

  var textLeadingPadding: CGFloat = Constants.horizontalPadding {
    didSet {
      applyTextPadding()
    }
  }

  var textTrailingPadding: CGFloat = Constants.horizontalPadding {
    didSet {
      applyTextPadding()
    }
  }

  private var cornerRadius: CGFloat {
    switch kind {
      case .replyInMessage, .pinnedInHeader:
        isReplyPill ? 7 : 8
      default:
        0
    }
  }

  private var photoSize: CGFloat {
    isReplyPill ? Constants.messageReplyPhotoSize : Constants.photoSize
  }

  private var senderFont: NSFont {
    let weight: NSFont.Weight = kind == .pinnedInHeader ? .medium : .semibold
    let size: CGFloat = kind == .pinnedInHeader
      ? max(10, Theme.messageTextFont.pointSize - 1)
      : 12
    return .systemFont(ofSize: size, weight: weight)
  }

  /// Reply previews read in the chat font at the chat size; the pinned header
  /// keeps its own compact text.
  private var messageFont: NSFont {
    if kind == .pinnedInHeader {
      return .systemFont(ofSize: max(10, Theme.messageTextFont.pointSize - 1))
    }
    return ChatTypography.current.font
  }

  private var expandedHeight: CGFloat {
    if isReplyPill { return Theme.messageReplyHeight }
    return kind == .pinnedInHeader ? Theme.pinnedMessageHeight : Theme.embeddedMessageHeight
  }

  private var isCollapsed = false

  /// The height this view takes when a parent places it by frame (`usesFrameLayout()`).
  var preferredHeight: CGFloat {
    isCollapsed ? 0 : expandedHeight
  }

  /// Set by `usesFrameLayout()`: the bar, thumbnail and labels are placed in `layout()` and no constraint is active,
  /// so a message row holding this view stays out of the window's layout engine. The constraints serve the composer
  /// and the chat header.
  private var usesFrames = false

  /// The reply in a message row, tighter than the previews in the composer and the chat header. `kind` alone doesn't
  /// tell: it is `.replyInMessage` in every view until its first update.
  private var isReplyPill: Bool { usesFrames && kind == .replyInMessage }

  /// Lets a parent place this view by frame, as message rows do.
  func usesFrameLayout() {
    guard !usesFrames else { return }
    usesFrames = true
    translatesAutoresizingMaskIntoConstraints = true
    // Setup's constraints: those between this view and its parts are held here; the bar's width and the name's
    // height by those views.
    NSLayoutConstraint.deactivate(constraints.filter { type(of: $0) == NSLayoutConstraint.self })
    NSLayoutConstraint.deactivate([rectangleWidthConstraint, nameLabelHeightConstraint].compactMap { $0 })
    NSLayoutConstraint.deactivate(photoConstraints)
    rectangleView.translatesAutoresizingMaskIntoConstraints = true
    nameLabel.translatesAutoresizingMaskIntoConstraints = true
    messageLabel.translatesAutoresizingMaskIntoConstraints = true
    simplePhotoView?.translatesAutoresizingMaskIntoConstraints = true
    applyBackgroundAppearance()
    needsLayout = true
  }

  override func layout() {
    super.layout()
    if usesFrames { layoutByFrames() }
  }

  /// Bar at the leading edge (inset vertically in compose kinds), thumbnail centered after
  /// it, then the name over the message, both up to the trailing padding.
  private func layoutByFrames() {
    let size = bounds.size
    guard size.width > 0, size.height > 0 else { return }
    let mirrored = userInterfaceLayoutDirection == .rightToLeft
    func place(_ view: NSView, x: CGFloat, top: CGFloat, width: CGFloat, height: CGFloat) {
      let width = max(0, width), height = max(0, height)
      let alignmentRect = NSRect(
        x: mirrored ? size.width - x - width : x,
        y: size.height - top - height,
        width: width,
        height: height
      )
      let frame = backingAlignedRect(view.frame(forAlignmentRect: alignmentRect), options: .alignAllEdgesNearest)
      if view.frame != frame { view.frame = frame }
    }

    let barWidth = showsLeadingBar ? Constants.rectangleWidth : 0
    let barInset = barVerticalInset
    place(rectangleView, x: 0, top: barInset, width: barWidth, height: size.height - 2 * barInset)

    let textX: CGFloat
    if let simplePhotoView {
      let photoX = barWidth + Constants.contentSpacing
      place(
        simplePhotoView,
        x: photoX,
        top: (size.height - photoSize) / 2,
        width: photoSize,
        height: photoSize
      )
      textX = photoX + photoSize + Constants.contentSpacing
    } else {
      textX = barWidth + (showsLeadingBar ? Constants.contentSpacing : textLeadingPadding)
    }
    let textWidth = size.width - textX - textTrailingPadding
    let verticalPadding = isCollapsed ? 0
      : isReplyPill ? Theme.messageReplyVerticalPadding : Constants.verticalPadding
    let nameHeight = isCollapsed ? 0 : nameLabelHeight
    // In the reply pill the text starts inside the name label's empty bottom; the label keeps its height, so
    // letters that hang below the line aren't cut.
    let nameLineHeight = isReplyPill ? min(nameHeight, Theme.messageReplyNameLineHeight) : nameHeight
    place(nameLabel, x: textX, top: verticalPadding, width: textWidth, height: nameHeight)
    place(
      messageLabel,
      x: textX,
      top: verticalPadding + nameLineHeight,
      width: textWidth,
      height: size.height - 2 * verticalPadding - nameLineHeight
    )
  }

  private var textColor: NSColor {
    if style == .colored {
      .labelColor
    } else {
      .white
    }
  }

  private var senderColor: NSColor {
    guard let senderNameForColor else {
      return NSColor.controlAccentColor
    }
    let swiftUIColor = AvatarColorUtility.colorFor(name: senderNameForColor)
    return NSColor(swiftUIColor)
  }

  private var shouldUseSenderColor: Bool {
    style == .colored && kind == .replyInMessage
  }

  private var isTappable: Bool {
    guard let message else { return false }
    return message.status != .sending && message.status != .failed
  }

  private var rectangleColor: NSColor {
    if style == .colored {
      return shouldUseSenderColor ? senderColor : NSColor.controlAccentColor
    } else {
      return NSColor.white
    }
  }

  private var nameLabelColor: NSColor {
    if style == .colored {
      if kind == .pinnedInHeader {
        return textColor
      }
      return shouldUseSenderColor ? senderColor : NSColor.controlAccentColor
    } else {
      return NSColor.white
    }
  }

  private var backgroundColor: NSColor? {
    guard kind == .replyInMessage || kind == .pinnedInHeader else { return nil }

    if style == .colored {
      let baseColor = shouldUseSenderColor ? senderColor : NSColor.controlAccentColor
      return baseColor.withAlphaComponent(0.08)
    } else {
      return NSColor.white.withAlphaComponent(0.09)
    }
  }

  // MARK: - Views

  override var wantsUpdateLayer: Bool {
    true
  }

  private lazy var rectangleView: NSView = {
    let view = NSView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.wantsLayer = true
    view.layer?.masksToBounds = true
    view.layer?.backgroundColor = rectangleColor.cgColor
    return view
  }()

  private lazy var nameLabel: NSTextField = {
    let label = NSTextField(labelWithString: "")
    label.translatesAutoresizingMaskIntoConstraints = false
    label.font = senderFont
    label.lineBreakMode = .byTruncatingTail
    label.textColor = textColor
    return label
  }()

  private lazy var messageLabel: NSTextField = {
    let label = NSTextField(labelWithString: "")
    label.translatesAutoresizingMaskIntoConstraints = false
    label.font = messageFont
    label.lineBreakMode = .byTruncatingTail
    label.textColor = textColor
    label.maximumNumberOfLines = 1
    label.cell?.usesSingleLineMode = true
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    return label
  }()

  enum EmbeddedMessageStyle {
    case colored
    case white
  }

  // MARK: - Initialization

  init(style: EmbeddedMessageStyle) {
    self.style = style
    super.init(frame: .zero)
    setupView()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func setupView() {
    wantsLayer = true
    layer?.masksToBounds = true
    PressScaleAnimator.prepare(self)

    translatesAutoresizingMaskIntoConstraints = false

    addSubview(rectangleView)
    addSubview(nameLabel)
    addSubview(messageLabel)

    textLeadingConstraint = nameLabel.leadingAnchor.constraint(
      equalTo: rectangleView.trailingAnchor, constant: Constants.contentSpacing
    )
    rectangleWidthConstraint = rectangleView.widthAnchor.constraint(equalToConstant: Constants.rectangleWidth)
    rectangleTopConstraint = rectangleView.topAnchor.constraint(equalTo: topAnchor)
    rectangleBottomConstraint = rectangleView.bottomAnchor.constraint(equalTo: bottomAnchor)

    heightConstraint = heightAnchor.constraint(equalToConstant: expandedHeight)
    nameLabelHeightConstraint = nameLabel.heightAnchor.constraint(equalToConstant: Theme.messageNameLabelHeight)
    nameLabelTopConstraint = nameLabel.topAnchor.constraint(equalTo: topAnchor, constant: Constants.verticalPadding)
    messageLabelBottomConstraint = messageLabel.bottomAnchor.constraint(
      equalTo: bottomAnchor, constant: -Constants.verticalPadding
    )

    nameTrailingConstraint = nameLabel.trailingAnchor.constraint(
      equalTo: trailingAnchor, constant: -Constants.horizontalPadding
    )
    messageTrailingConstraint = messageLabel.trailingAnchor.constraint(
      equalTo: trailingAnchor, constant: -Constants.horizontalPadding
    )

    NSLayoutConstraint.activate([
      // Height
      heightConstraint!,

      // Rectangle view
      rectangleView.leadingAnchor.constraint(equalTo: leadingAnchor),
      rectangleWidthConstraint!,
      rectangleTopConstraint!,
      rectangleBottomConstraint!,

      // Name label
      textLeadingConstraint!,
      nameTrailingConstraint!,
      nameLabelTopConstraint!,
      nameLabelHeightConstraint!,

      // Message label
      messageLabel.leadingAnchor.constraint(equalTo: nameLabel.leadingAnchor),
      messageTrailingConstraint!,
      messageLabel.topAnchor.constraint(equalTo: nameLabel.bottomAnchor),
      messageLabelBottomConstraint!,
    ])

    let clickGesture = NSClickGestureRecognizer(
      target: self,
      action: #selector(handleTap)
    )
    clickGesture.delegate = self
    addGestureRecognizer(clickGesture)

    let pressGesture = NSPressGestureRecognizer(
      target: self,
      action: #selector(handlePress)
    )
    pressGesture.minimumPressDuration = 0
    pressGesture.allowableMovement = .greatestFiniteMagnitude
    pressGesture.delaysPrimaryMouseButtonEvents = false
    pressGesture.delegate = self
    addGestureRecognizer(pressGesture)

    applyBackgroundAppearance()
    applyLeadingBarAppearance()
    applyTextPadding()
  }

  func setCollapsed(_ collapsed: Bool) {
    isCollapsed = collapsed
    let height = collapsed ? 0 : expandedHeight
    let nameHeight = collapsed ? 0 : Theme.messageNameLabelHeight
    let verticalPadding = collapsed ? 0 : Constants.verticalPadding

    heightConstraint?.constant = height
    nameLabelHeightConstraint?.constant = nameHeight
    nameLabelTopConstraint?.constant = verticalPadding
    messageLabelBottomConstraint?.constant = -verticalPadding
    if usesFrames { needsLayout = true }
  }

  func setRelatedMessage(_ message: Message) {
    relatedMessage = message
  }

  func setStyle(_ style: EmbeddedMessageStyle) {
    guard self.style != style else { return }
    self.style = style
    applyResolvedStyle()
  }

  @objc func handleTap(_ gesture: NSClickGestureRecognizer) {
    if let onTap {
      onTap()
      return
    }
    guard let message else { return }
    guard message.status != .sending, message.status != .failed else { return }

    let messageId = message.messageId
    let chatState = ChatsManager.shared.get(for: message.peerId, chatId: message.chatId)
    let reason: ScrollToMessageReason = switch kind {
      case .replyInMessage, .replyingInCompose, .editingInCompose:
        .reply
      case .pinnedInHeader:
        .pinned
      case .forwardingInCompose:
        .unknown
    }
    chatState.scrollTo(
      msgId: messageId, reason: reason, fromReply: kind == .replyInMessage ? relatedMessage?.messageId : nil
    )
  }

  @objc private func handlePress(_ gesture: NSPressGestureRecognizer) {
    switch gesture.state {
    case .began, .changed:
      let inside = bounds.contains(gesture.location(in: self))
      setPressed(isTappable && inside)
    case .ended, .cancelled, .failed:
      setPressed(false)
    default:
      break
    }
  }

  func update(with embeddedMessage: EmbeddedMessage, kind: Kind) {
    guard let from = embeddedMessage.from else {
      self.kind = kind
      applyLeadingBarVerticalInsets()
      messageLabel.stringValue = String(localized: "Unknown sender")
      return
    }

    let messageContent: String = if let displayText = embeddedMessage.displayTextForLastMessage, !displayText.isEmpty {
      displayText
    } else {
      getMessageContentText(
        from: embeddedMessage.message,
        documentFileName: embeddedMessage.document?.fileName,
        documentMimeType: embeddedMessage.document?.mimeType,
        videoInfo: embeddedMessage.videoInfo
      )
    }

    updateView(
      message: embeddedMessage.message,
      from: from,
      kind: kind,
      photoInfo: embeddedMessage.photoInfo,
      videoInfo: embeddedMessage.videoInfo,
      messageContent: messageContent
    )
  }

  func update(with fullMessage: FullMessage, kind: Kind) {
    guard let from = fullMessage.from else {
      self.kind = kind
      applyLeadingBarVerticalInsets()
      messageLabel.stringValue = String(localized: "Unknown sender")
      return
    }

    let messageContent: String = if let displayText = fullMessage.displayTextForLastMessage, !displayText.isEmpty {
      displayText
    } else {
      getMessageContentText(
        from: fullMessage.message,
        documentFileName: fullMessage.documentInfo?.document.fileName,
        documentMimeType: fullMessage.documentInfo?.document.mimeType,
        videoInfo: fullMessage.videoInfo
      )
    }

    updateView(
      message: fullMessage.message,
      from: from,
      kind: kind,
      photoInfo: fullMessage.photoInfo,
      videoInfo: fullMessage.videoInfo,
      messageContent: messageContent
    )
  }

  private func updateView(
    message: Message,
    from: User,
    kind: Kind,
    photoInfo: PhotoInfo?,
    videoInfo: VideoInfo?,
    messageContent: String
  ) {
    self.kind = kind
    self.message = message

    let senderName = from.fullName

    // Set sender name for color calculation
    senderNameForColor = AvatarColorUtility.formatNameForHashing(
      firstName: from.firstName,
      lastName: from.lastName,
      email: from.email
    )

    nameLabel.stringValue = switch kind {
      case .replyInMessage:
        "\(senderName)"

      case .replyingInCompose:
        "Reply to \(senderName)"

      case .editingInCompose:
        "Edit Message"

      case .forwardingInCompose:
        forwardTitle

      case .pinnedInHeader:
        pinnedHeaderTitle
    }

    // Update visuals after setting senderNameForColor
    nameLabel.font = senderFont
    messageLabel.font = messageFont
    if !isCollapsed {
      heightConstraint?.constant = expandedHeight
    }
    updateLabelLayout()
    applyResolvedStyle()

    // Handle photo if available
    let previewPhoto = photoInfo ?? videoInfo?.thumbnail
    let overlaySymbol = videoInfo.map(\.video.isShownAsGif) == false ? "play.circle.fill" : nil
    updatePhotoView(photoInfo: previewPhoto, overlaySymbol: overlaySymbol)

    if kind == .forwardingInCompose {
      messageLabel.stringValue = forwardDescription(for: senderName, messageText: messageContent)
    } else if kind == .pinnedInHeader {
      messageLabel.stringValue = messageContent
    } else {
      messageLabel.stringValue = messageContent
    }
  }

  func showNotLoaded(
    kind: Kind,
    senderName: String? = nil,
    outgoing _: Bool = false,
    isOnlyEmoji _: Bool = false,
    style _: Style? = nil,
    messageText: String
  ) {
    self.kind = kind
    self.message = nil
    senderNameForColor = senderName

    let resolvedSender = senderName ?? "User"

    nameLabel.stringValue = switch kind {
      case .replyInMessage:
        resolvedSender
      case .replyingInCompose:
        "Reply to \(resolvedSender)"
      case .editingInCompose:
        "Edit Message"
      case .forwardingInCompose:
        forwardTitle
      case .pinnedInHeader:
        pinnedHeaderTitle
    }

    if kind == .forwardingInCompose {
      messageLabel.stringValue = forwardDescription(for: resolvedSender, messageText: messageText)
    } else {
      messageLabel.stringValue = messageText
    }

    updatePhotoView(photoInfo: nil, overlaySymbol: nil)

    nameLabel.font = senderFont
    messageLabel.font = messageFont
    updateLabelLayout()
    applyResolvedStyle()
  }

  private var nameLabelHeight: CGFloat {
    if kind == .pinnedInHeader {
      ceil(senderFont.ascender - senderFont.descender + senderFont.leading)
    } else {
      Theme.messageNameLabelHeight
    }
  }

  private func updateLabelLayout() {
    nameLabelHeightConstraint?.constant = nameLabelHeight
    if usesFrames { needsLayout = true }
  }

  private func applyBackgroundAppearance() {
    layer?.backgroundColor = showsBackground ? backgroundColor?.cgColor : nil
    layer?.cornerRadius = showsBackground ? cornerRadius : 0
  }

  private func applyLeadingBarAppearance() {
    let leadingPadding = showsLeadingBar ? Constants.contentSpacing : textLeadingPadding
    rectangleView.isHidden = !showsLeadingBar
    rectangleWidthConstraint?.constant = showsLeadingBar ? Constants.rectangleWidth : 0
    textLeadingConstraint?.constant = leadingPadding
    if usesFrames { needsLayout = true }
  }

  private var barVerticalInset: CGFloat {
    switch kind {
      case .replyingInCompose, .editingInCompose, .forwardingInCompose:
        Constants.verticalPadding
      case .replyInMessage, .pinnedInHeader:
        0
    }
  }

  private func applyLeadingBarVerticalInsets() {
    let verticalInset = barVerticalInset
    rectangleTopConstraint?.constant = verticalInset
    rectangleBottomConstraint?.constant = -verticalInset
    if usesFrames { needsLayout = true }
  }

  private func applyTextPadding() {
    nameTrailingConstraint?.constant = -textTrailingPadding
    messageTrailingConstraint?.constant = -textTrailingPadding
    if !showsLeadingBar {
      textLeadingConstraint?.constant = textLeadingPadding
    }
    if usesFrames { needsLayout = true }
  }

  private func applyResolvedStyle() {
    rectangleView.layer?.backgroundColor = rectangleColor.cgColor
    nameLabel.textColor = nameLabelColor
    messageLabel.textColor = textColor
    applyBackgroundAppearance()
    applyLeadingBarVerticalInsets()
  }

  private func setPressed(_ pressed: Bool) {
    guard self.pressed != pressed else { return }
    self.pressed = pressed
    alphaValue = pressed ? 0.92 : 1
    PressScaleAnimator.setPressed(pressed, on: self)
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window == nil {
      setPressed(false)
    } else {
      PressScaleAnimator.prepare(self)
    }
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    applyResolvedStyle()
  }

  func gestureRecognizer(
    _ gestureRecognizer: NSGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: NSGestureRecognizer
  ) -> Bool {
    true
  }

  private func forwardDescription(for senderName: String, messageText: String) -> String {
    "\(senderName): \(messageText)"
  }

  private func getMessageContentText(
    from message: Message,
    documentFileName: String?,
    documentMimeType: String?,
    videoInfo: VideoInfo?
  ) -> String {
    if message.isSticker == true {
      [message.sticker?.emojis.first, String(localized: "Sticker")].compactMap(\.self).joined(separator: " ")
    } else if let remoteVideo = message.remoteVideo {
      MessagePreviewText.video(isAnimated: remoteVideo.isAnimated)
    } else if let _ = message.photoId {
      String(localized: "Photo")
    } else if let _ = message.videoId {
      videoInfo?.video.isShownAsGif == true ? MessagePreviewText.video(isAnimated: true) : String(localized: "🎥 Video")
    } else if let _ = message.documentId {
      MessagePreviewText.document(fileName: documentFileName, mimeType: documentMimeType)
    } else {
      String(localized: "Message")
    }
  }

  private func updatePhotoView(photoInfo: PhotoInfo?, overlaySymbol: String?) {
    if let photoInfo {
      if let existingPhotoView = simplePhotoView {
        existingPhotoView.update(with: photoInfo, overlaySymbol: overlaySymbol)
      } else {
        let photoView = SimplePhotoView(
          photoInfo: photoInfo,
          width: photoSize,
          height: photoSize,
          relatedMessage: relatedMessage,
          overlaySymbol: overlaySymbol
        )
        simplePhotoView = photoView
        addSubview(photoView)
        if usesFrames {
          // Its own size constraints stay (the frame's size); the frame places it.
          photoView.translatesAutoresizingMaskIntoConstraints = true
          needsLayout = true
          return
        }

        photoConstraints = [
          photoView.leadingAnchor.constraint(
            equalTo: rectangleView.trailingAnchor, constant: Constants.contentSpacing
          ),
          photoView.centerYAnchor.constraint(equalTo: centerYAnchor),
        ]
        NSLayoutConstraint.activate(photoConstraints)

        // Update text leading constraint to be after photo
        textLeadingConstraint?.isActive = false
        textLeadingConstraint = nameLabel.leadingAnchor.constraint(
          equalTo: photoView.trailingAnchor, constant: Constants.contentSpacing
        )
        textLeadingConstraint?.isActive = true
      }
    } else {
      if let photoView = simplePhotoView {
        photoView.removeFromSuperview()
        simplePhotoView = nil
        if usesFrames {
          needsLayout = true
          return
        }

        NSLayoutConstraint.deactivate(photoConstraints)
        photoConstraints = []

        // Restore original text leading constraint
        textLeadingConstraint?.isActive = false
        textLeadingConstraint = nameLabel.leadingAnchor.constraint(
          equalTo: rectangleView.trailingAnchor, constant: Constants.contentSpacing
        )
        textLeadingConstraint?.isActive = true
      }
    }
  }
}

extension EmbeddedMessageView {
  enum Style {
    case replyBubble
    case compose
  }

  static var height: CGFloat { Theme.embeddedMessageHeight }

  convenience init() {
    self.init(style: .colored)
  }

  func configure(
    embeddedMessage: EmbeddedMessage,
    kind: Kind = .replyInMessage,
    outgoing _: Bool = false,
    isOnlyEmoji _: Bool = false,
    style _: Style? = nil,
    senderNameOverride _: String? = nil
  ) {
    update(with: embeddedMessage, kind: kind)
  }

  func configure(
    fullMessage: FullMessage,
    kind: Kind,
    outgoing _: Bool = false,
    isOnlyEmoji _: Bool = false,
    style _: Style? = nil,
    senderNameOverride _: String? = nil
  ) {
    update(with: fullMessage, kind: kind)
  }
}

typealias EmbedMessageView = EmbeddedMessageView
