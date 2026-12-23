import Auth
import GRDB
import InlineKit
import InlineProtocol
import InlineUI
import Logger
import SwiftUI
import UIKit

final class MessageBubbleView: UIView {
  static let cornerRadius = MessageBubbleGeometry.cornerRadius
  static let minimumBodyHeight = MessageBubbleGeometry.minimumBodyHeight

  static func tailWidth(for side: MessageBubbleTailSide) -> CGFloat {
    MessageBubbleGeometry.tailWidth(for: side)
  }

  let contentView = UIView()

  private let fillLayer = CAShapeLayer()
  private let lightingLayer = CAGradientLayer()
  private var highlightFillView: MessageBubbleFillView?
  private var lightingAlphas: (top: CGFloat, bottom: CGFloat)?
  private var lightingVector: (startY: CGFloat, endY: CGFloat)?
  private var colorTraitRegistration: UITraitChangeRegistration?
  private var contentLeadingConstraint: NSLayoutConstraint?
  private var contentTrailingConstraint: NSLayoutConstraint?

  private(set) var side: MessageBubbleTailSide = .none

  private var fillColor: UIColor = .clear

  override var backgroundColor: UIColor? {
    get { fillColor }
    set {
      fillColor = newValue ?? .clear
      super.backgroundColor = .clear
      updateShape()
    }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    super.backgroundColor = .clear
    isOpaque = false
    layer.cornerRadius = Self.cornerRadius
    fillLayer.contentsScale = max(traitCollection.displayScale, 1)
    fillLayer.fillRule = .nonZero
    fillLayer.fillColor = UIColor.black.cgColor

    lightingLayer.type = .axial
    lightingLayer.locations = [0, 1]
    lightingLayer.isHidden = true
    lightingLayer.mask = fillLayer
    layer.insertSublayer(lightingLayer, at: 0)

    contentView.translatesAutoresizingMaskIntoConstraints = false
    contentView.backgroundColor = .clear
    contentView.clipsToBounds = true
    contentView.layer.cornerRadius = Self.cornerRadius
    addSubview(contentView)

    let leading = contentView.leadingAnchor.constraint(equalTo: leadingAnchor)
    let trailing = contentView.trailingAnchor.constraint(equalTo: trailingAnchor)
    contentLeadingConstraint = leading
    contentTrailingConstraint = trailing
    NSLayoutConstraint.activate([
      contentView.topAnchor.constraint(equalTo: topAnchor),
      leading,
      trailing,
      contentView.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])

    colorTraitRegistration = registerForTraitChanges([UITraitUserInterfaceStyle.self]) {
      (view: MessageBubbleView, _: UITraitCollection) in
      view.updateShape()
    }
    registerForTraitChanges([UITraitDisplayScale.self]) { (view: MessageBubbleView, _: UITraitCollection) in
      view.fillLayer.contentsScale = max(view.traitCollection.displayScale, 1)
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    updateShape()
  }

  func highlight(color: UIColor, fadeIn: TimeInterval = 0.18, hold: TimeInterval = 1.0, fadeOut: TimeInterval = 0.5) {
    let fill: MessageBubbleFillView
    if let highlightFillView {
      fill = highlightFillView
    } else {
      fill = MessageBubbleFillView()
      fill.isUserInteractionEnabled = false
      fill.layer.opacity = 0
      insertSubview(fill, belowSubview: contentView)
      highlightFillView = fill
    }
    updateHighlightGeometry()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    let resolvedColor = color.resolvedColor(with: traitCollection).cgColor
    fill.gradient.colors = [resolvedColor, resolvedColor]
    CATransaction.commit()

    // The normal fill updates its gradient with actions disabled, so animating
    // backgroundColor cannot produce a pulse. Keep the highlight independent.
    let duration = fadeIn + hold + fadeOut
    guard duration > 0 else { return }
    let pulse = CAKeyframeAnimation(keyPath: "opacity")
    pulse.values = [fadeIn > 0 ? 0 : 1, 1, 1, 0]
    pulse.keyTimes = [0, fadeIn / duration, (fadeIn + hold) / duration, 1].map { NSNumber(value: $0) }
    pulse.duration = duration
    fill.layer.add(pulse, forKey: "messageHighlight")
  }

  func clearHighlight() {
    highlightFillView?.layer.removeAnimation(forKey: "messageHighlight")
  }

  private func updateHighlightGeometry() {
    guard let highlightFillView else { return }
    highlightFillView.configure(side: side, scale: traitCollection.displayScale)
    highlightFillView.frame = bounds
    highlightFillView.layoutIfNeeded()
  }

  func configure(side: MessageBubbleTailSide, animated: Bool = false) {
    guard self.side != side else { return }
    let removedTailPath = animated && side == .none
      ? MessageBubbleGeometry.tailPathOnly(for: self.side, in: bounds)
      : nil
    self.side = side
    updateContentInsets()
    updateShape()

    if let removedTailPath {
      animateRemovedTail(path: removedTailPath)
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func visiblePath() -> UIBezierPath {
    MessageBubbleGeometry.path(in: bounds, side: side)
  }

  var presentedAckWidth: CGFloat { lightingLayer.presentation()?.bounds.width ?? bounds.width }

  private static let ackWidthPrefix = "ack.width."
  var ackClipAnimations: (layer: CALayer, prefix: String) {
    (contentView.layer, Self.ackWidthPrefix)
  }

  /// The gradient and its mask normally update with actions disabled. Move both edges and the
  /// content clip on the same curve without stretching the text, corners or tail.
  func animateAckWidth(from width: CGFloat, rightAligned: Bool, pill: MessageAcknowledgementView) {
    let delta = bounds.width - width
    guard width > 0, abs(delta) > 0.5, !lightingLayer.isHidden, !UIAccessibility.isReduceMotionEnabled else { return }
    let start = CACurrentMediaTime()
    func animate(_ layer: CALayer, _ key: String, from value: Any) {
      let change = CABasicAnimation(keyPath: key)
      change.fromValue = value
      change.duration = 0.24
      change.beginTime = layer.convertTime(start, from: nil)
      change.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.7, 0.3, 1)
      layer.add(change, forKey: Self.ackWidthPrefix + key)
    }
    for surface in [lightingLayer, contentView.layer] {
      animate(surface, "bounds.size.width", from: surface.bounds.width - delta)
      animate(surface, "position.x", from: surface.position.x + (rightAligned ? delta : -delta) / 2)
    }
    let old = CGRect(x: 0, y: 0, width: width, height: bounds.height)
    animate(fillLayer, "path", from: MessageBubbleGeometry.path(in: old, side: side).cgPath)
    if !pill.isHidden {
      pill.openingSide = rightAligned ? 1 : 0
      if rightAligned, pill.isDescendant(of: contentView) {
        animate(pill.layer, "position.x", from: pill.layer.position.x - delta)
      }
    }
  }

  func configureContinuousGradient(topAlpha: CGFloat, bottomAlpha: CGFloat) {
    if let lightingAlphas,
       abs(lightingAlphas.top - topAlpha) <= 0.0001,
       abs(lightingAlphas.bottom - bottomAlpha) <= 0.0001 {
      return
    }

    lightingAlphas = (topAlpha, bottomAlpha)
    updateGradientColors()
  }

  /// The layer drawing the continuous gradient, when the bubble has one.
  var continuousGradientLayer: CALayer? { lightingAlphas != nil ? lightingLayer : nil }

  func updateContinuousGradient(startY: CGFloat, endY: CGFloat) {
    guard lightingAlphas != nil else { return }
    if let lightingVector,
       abs(lightingVector.startY - startY) <= 0.0001,
       abs(lightingVector.endY - endY) <= 0.0001 {
      return
    }

    lightingVector = (startY, endY)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    lightingLayer.startPoint = CGPoint(x: 0.5, y: startY)
    lightingLayer.endPoint = CGPoint(x: 0.5, y: endY)
    lightingLayer.isHidden = resolvedFillColor.cgColor.alpha <= 0.01
    CATransaction.commit()
  }

  func clearContinuousGradient() {
    guard lightingAlphas != nil || lightingVector != nil else { return }
    lightingAlphas = nil
    lightingVector = nil
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    lightingLayer.startPoint = CGPoint(x: 0.5, y: 0)
    lightingLayer.endPoint = CGPoint(x: 0.5, y: 1)
    CATransaction.commit()
    updateGradientColors()
  }

  private var resolvedFillColor: UIColor {
    fillColor.resolvedColor(with: traitCollection)
  }

  private var tailWidth: CGFloat {
    Self.tailWidth(for: side)
  }

  private var contentRect: CGRect {
    MessageBubbleGeometry.contentRect(for: side, in: bounds)
  }

  private func updateContentInsets() {
    contentLeadingConstraint?.constant = side == .leading ? tailWidth : 0
    contentTrailingConstraint?.constant = side == .trailing ? -tailWidth : 0
  }

  private func updateShape() {
    updateHighlightGeometry()
    let color = resolvedFillColor
    let path = visiblePath().cgPath

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    lightingLayer.frame = bounds
    fillLayer.frame = bounds
    fillLayer.path = path
    lightingLayer.isHidden = color.cgColor.alpha <= 0.01
    CATransaction.commit()
    updateGradientColors()
  }

  private func updateGradientColors() {
    let color = resolvedFillColor
    let top = color.mixedWithWhite(alpha: lightingAlphas?.top ?? 0)
    let bottom = color.mixedWithWhite(alpha: lightingAlphas?.bottom ?? 0)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    lightingLayer.colors = [top.cgColor, bottom.cgColor]
    lightingLayer.isHidden = color.cgColor.alpha <= 0.01
    CATransaction.commit()
  }

  private func animateRemovedTail(path: UIBezierPath) {
    let color = resolvedFillColor
    guard color.cgColor.alpha > 0.01 else { return }

    let fadeLayer: CALayer
    if lightingAlphas != nil {
      let gradient = CAGradientLayer()
      gradient.type = .axial
      gradient.colors = lightingLayer.colors
      gradient.locations = lightingLayer.locations
      gradient.startPoint = lightingLayer.startPoint
      gradient.endPoint = lightingLayer.endPoint

      let tailMask = CAShapeLayer()
      tailMask.contentsScale = max(traitCollection.displayScale, 1)
      tailMask.fillColor = UIColor.black.cgColor
      tailMask.frame = bounds
      tailMask.path = path.cgPath
      gradient.mask = tailMask
      fadeLayer = gradient
    } else {
      let shape = CAShapeLayer()
      shape.contentsScale = max(traitCollection.displayScale, 1)
      shape.fillColor = color.cgColor
      shape.path = path.cgPath
      fadeLayer = shape
    }
    fadeLayer.opacity = 1

    if let superview {
      let origin = convert(bounds.origin, to: superview)
      fadeLayer.frame = CGRect(origin: origin, size: bounds.size)
      superview.layer.insertSublayer(fadeLayer, above: layer)
    } else {
      fadeLayer.frame = bounds
      layer.insertSublayer(fadeLayer, above: lightingLayer)
    }

    let animation = CABasicAnimation(keyPath: "opacity")
    animation.fromValue = 1
    animation.toValue = 0
    animation.duration = 0.16
    animation.timingFunction = CAMediaTimingFunction(name: .easeOut)
    fadeLayer.add(animation, forKey: "bubbleTailRemoval")

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    fadeLayer.opacity = 0
    CATransaction.commit()

    DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) { [weak fadeLayer] in
      fadeLayer?.removeFromSuperlayer()
    }
  }
}

/// A nine-slice alpha mask keeps corners and the tail fixed while UIKit interpolates
/// the fill's bounds. No path construction or bitmap rendering occurs during a resize.
final class MessageBubbleFillView: UIView {
  override class var layerClass: AnyClass { CAGradientLayer.self }

  var gradient: CAGradientLayer { layer as! CAGradientLayer }

  private static let masks: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 12
    return cache
  }()

  private let imageMask = UIImageView()
  private var maskKey: NSString?

  override init(frame: CGRect) {
    super.init(frame: frame)
    gradient.locations = [0, 1]
    mask = imageMask
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func layoutSubviews() {
    super.layoutSubviews()
    imageMask.frame = bounds
  }

  func configure(side: MessageBubbleTailSide, scale: CGFloat) {
    let scale = max(1, scale)
    let key = "\(side)-\(scale)" as NSString
    guard maskKey != key else { return }
    maskKey = key
    if let image = Self.masks.object(forKey: key) {
      imageMask.image = image
      return
    }
    let radius = MessageBubbleGeometry.cornerRadius
    let tail = MessageBubbleGeometry.tailWidth(for: side)
    let size = CGSize(width: radius * 2 + tail + 1, height: radius * 2 + 1)
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
      UIColor.white.setFill()
      MessageBubbleGeometry.path(in: CGRect(origin: .zero, size: size), side: side).fill()
    }.resizableImage(withCapInsets: UIEdgeInsets(
      top: radius,
      left: radius + (side == .leading ? tail : 0),
      bottom: radius,
      right: radius + (side == .trailing ? tail : 0)
    ), resizingMode: .stretch)
    Self.masks.setObject(image, forKey: key)
    imageMask.image = image
  }
}

extension UIColor {
  func mixedWithWhite(alpha: CGFloat) -> UIColor {
    let fraction = min(max(alpha, 0), 1)
    guard fraction > 0 else { return self }
    var red: CGFloat = 0
    var green: CGFloat = 0
    var blue: CGFloat = 0
    var colorAlpha: CGFloat = 0
    guard getRed(&red, green: &green, blue: &blue, alpha: &colorAlpha) else { return self }
    return UIColor(
      red: red + (1 - red) * fraction,
      green: green + (1 - green) * fraction,
      blue: blue + (1 - blue) * fraction,
      alpha: colorAlpha
    )
  }
}

// MARK: - UI

extension UIMessageView {
  static func createBubbleView() -> MessageBubbleView {
    let view = MessageBubbleView()
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }

  func createContainerStack() -> UIStackView {
    let stack = UIStackView()
    stack.axis = .vertical
    stack.spacing = 4
    stack.alignment = .fill
    stack.distribution = .fill
    stack.translatesAutoresizingMaskIntoConstraints = false
    return stack
  }

  func createSingleLineStack() -> UIStackView {
    let stack = UIStackView()
    stack.axis = .horizontal
    stack.spacing = StackPadding.inlineTextMetadataSpacing
    stack.alignment = .center
    stack.distribution = .fill
    stack.isUserInteractionEnabled = true
    stack.translatesAutoresizingMaskIntoConstraints = false
    return stack
  }

  func createMultiLineStack() -> UIStackView {
    let stack = UIStackView()
    stack.axis = .vertical
    stack.spacing = 10
    stack.alignment = .fill
    stack.distribution = .fill
    stack.isUserInteractionEnabled = true
    stack.translatesAutoresizingMaskIntoConstraints = false
    return stack
  }

  func createMessageLabel(usingTextLayoutManager: Bool = true) -> UITextView {
    let textView = CodeBlockTextView(usingTextLayoutManager: usingTextLayoutManager)
    textView.backgroundColor = .clear
    textView.textAlignment = .natural
    textView.font = messageBodyFont
    textView.textColor = textColor
    textView.isEditable = false
    textView.isSelectable = false
    textView.isScrollEnabled = false
    textView.dataDetectorTypes = []
    textView.textContainer.lineFragmentPadding = 0
    textView.textContainerInset = .zero
    textView.linkTextAttributes = [:]
    return textView
  }

  func createUnsupportedLabel() -> UILabel {
    let label = UILabel()
    label.text = String(localized: "Unsupported message")
    label.backgroundColor = .clear
    label.textAlignment = .natural
    label.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .italicSystemFont(ofSize: 18))
    label.adjustsFontForContentSizeCategory = true
    label.textColor = textColor.withAlphaComponent(0.9)
    label.numberOfLines = 0

    return label
  }

  func createEmbedView() -> EmbedMessageView {
    let view = EmbedMessageView()
    return view
  }

  func createForwardHeaderLabel() -> UILabel {
    let label = UILabel()
    label.font = .preferredFont(forTextStyle: .caption1)
    label.adjustsFontForContentSizeCategory = true
    label.textColor = theme.primary.uiColor
    label.numberOfLines = 1
    label.lineBreakMode = .byTruncatingTail
    label.setContentCompressionResistancePriority(.required, for: .vertical)
    label.isUserInteractionEnabled = true
    let tapGesture = UITapGestureRecognizer(target: self, action: #selector(handleForwardHeaderTap))
    label.addGestureRecognizer(tapGesture)
    return label
  }

  func createPhotoView() -> PhotoView {
    let view = PhotoView(fullMessage)
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }

  func createNewPhotoView() -> NewPhotoView {
    let view = NewPhotoView(fullMessage)
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }

  func createVideoView() -> NewVideoView {
    let view = NewVideoView(fullMessage)
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }

  func createFloatingMetadataView() -> FloatingMetadataView {
    let view = FloatingMetadataView(
      fullMessage: fullMessage,
      initiallyDisplaying: initialMetadataStatus
    )
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }

  func createDocumentView() -> DocumentView {
    let view = DocumentView(fullMessage: fullMessage, outgoing: outgoing)
    view.translatesAutoresizingMaskIntoConstraints = false

    return view
  }

  func createVoiceMessageView() -> VoiceMessageView {
    let view = VoiceMessageView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.configure(message: fullMessage.message, outgoing: outgoing)

    // Propose the standalone width without preventing the parent stack from
    // stretching the voice surface to match a wider text or preview child.
    let preferredWidth = view.widthAnchor.constraint(
      equalToConstant: VoiceMessageView.preferredWidth(duration: fullMessage.message.voiceContent?.duration ?? 0)
    )
    preferredWidth.priority = .defaultHigh

    NSLayoutConstraint.activate([
      view.widthAnchor.constraint(greaterThanOrEqualToConstant: 120),
      preferredWidth,
      view.heightAnchor.constraint(equalToConstant: VoiceMessageView.rowHeight),
    ])
    return view
  }

  func createMessageAttachmentEmbed() -> MessageAttachmentEmbed {
    let view = MessageAttachmentEmbed()
    view.translatesAutoresizingMaskIntoConstraints = false

    return view
  }

  func createMessageTimeAndStatus() -> MessageTimeAndStatus {
    let view = MessageTimeAndStatus(
      fullMessage,
      initiallyDisplaying: initialMetadataStatus
    )
    view.translatesAutoresizingMaskIntoConstraints = false

    return view
  }

  func createMessageActionsContainer() -> UIStackView {
    let stack = UIStackView()
    stack.axis = .vertical
    stack.spacing = 4
    stack.alignment = .fill
    stack.distribution = .fill
    stack.translatesAutoresizingMaskIntoConstraints = false
    return stack
  }

  func createReplyThreadSummaryView() -> ReplyThreadSummaryView {
    let view = ReplyThreadSummaryView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.setContentCompressionResistancePriority(.required, for: .vertical)
    return view
  }

  func createServiceContainerView() -> UIView {
    let view = UIView()
    view.translatesAutoresizingMaskIntoConstraints = false
    if case .pinnedMessage = message.serviceMessage?.event {
      view.backgroundColor = .clear
      return view
    }
    view.backgroundColor = .tertiarySystemFill
    view.layer.cornerRadius = 11
    view.layer.masksToBounds = true
    return view
  }

  func createServiceLabel() -> UILabel {
    let label = UILabel()
    label.translatesAutoresizingMaskIntoConstraints = false
    label.font = .preferredFont(forTextStyle: .caption1)
    label.adjustsFontForContentSizeCategory = true
    label.textColor = .secondaryLabel
    label.textAlignment = .center
    label.numberOfLines = 0
    label.lineBreakMode = .byWordWrapping
    label.adjustsFontForContentSizeCategory = true
    return label
  }

  func createMessageActionRowStack() -> UIStackView {
    let stack = UIStackView()
    stack.axis = .horizontal
    stack.spacing = 4
    stack.alignment = .fill
    stack.distribution = .fillEqually
    stack.translatesAutoresizingMaskIntoConstraints = false
    return stack
  }

  func createMessageActionButton(for action: InlineProtocol.MessageAction) -> MessageActionButton {
    let button = MessageActionButton(type: .system)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.configure(
      action: action,
      outgoing: outgoing,
      presentation: MessageActionPerformer.presentation(for: action, message: message)
    )
    button.addTarget(self, action: #selector(handleMessageActionButtonTap), for: .touchUpInside)
    return button
  }
}

// MARK: - UIGestureRecognizerDelegate

extension UIMessageView: UIGestureRecognizerDelegate {
  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    // Allow simultaneous recognition with context menu interaction
    if otherGestureRecognizer is UILongPressGestureRecognizer, gestureRecognizer is UITapGestureRecognizer {
      let tapGesture = gestureRecognizer as! UITapGestureRecognizer
      return tapGesture.numberOfTapsRequired == 2
    }
    return false
  }
}

// MARK: - UIColor

extension UIColor {
  static let adaptiveBackground = UIColor { traitCollection in
    traitCollection.userInterfaceStyle == .dark ?
      UIColor(hex: "#6E242D")! : UIColor(hex: "#FFC4CB")!
  }

  static let adaptiveTitle = UIColor { traitCollection in
    traitCollection.userInterfaceStyle == .dark ?
      UIColor(hex: "#FFC2C0")! : UIColor(hex: "#D5312B")!
  }
}

// MARK: - Emoji detection

extension String {
  var containsEmoji: Bool {
    contains { $0.isEmoji }
  }

  var containsOnlyEmojis: Bool {
    let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed.allSatisfy(\.isEmoji)
  }
}

extension Character {
  /// A simple emoji is one scalar and presented to the user as an Emoji
  var isSimpleEmoji: Bool {
    guard let firstScalar = unicodeScalars.first else { return false }
    return firstScalar.properties.isEmoji && firstScalar.value > 0x238C
  }

  /// Checks if the scalars will be merged into an emoji
  var isCombinedIntoEmoji: Bool { unicodeScalars.count > 1 && unicodeScalars.first?.properties.isEmoji ?? false }

  var isEmoji: Bool { isSimpleEmoji || isCombinedIntoEmoji }
}

// MARK: - Other

extension NSLayoutConstraint {
  func withPriority(_ priority: UILayoutPriority) -> NSLayoutConstraint {
    self.priority = priority
    return self
  }
}
