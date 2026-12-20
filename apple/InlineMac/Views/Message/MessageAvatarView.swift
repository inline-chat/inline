import AppKit
import InlineKit
import InlineUI
import SwiftUI

class UserAvatarView: NSView {
  var onClick: (() -> Void)?
  var acceptsMouseInteraction = true

  private var userInfo: UserInfo?
  private var size: CGFloat
  private var currentRenderSignature: RenderSignature?
  private var isPressed = false

  /// Plain layers, not a hosted `UserAvatar`: avatars move on every frame of a message list scroll, and
  /// a hosting view that moves re-runs SwiftUI's graph and the window's drag-margin pass each time.
  private let avatarLayerView = UserAvatarLayerView(frame: .zero)
  /// Agent badge for a message an agent sent for this user.
  private var viaMark: MessageViaPresentation.Mark?

  private struct RenderSignature: Equatable {
    let userId: Int64
    let firstName: String?
    let lastName: String?
    let username: String?
    let phoneNumber: String?
    let email: String?
    let avatarIdentity: String?
    let remoteURL: URL?
    let localPath: String?
    let viaMark: MessageViaPresentation.Mark?
  }

  init(userInfo: UserInfo, size: CGFloat = Theme.messageAvatarSize, viaMark: MessageViaPresentation.Mark? = nil) {
    self.userInfo = userInfo
    self.size = size
    self.viaMark = viaMark
    currentRenderSignature = Self.renderSignature(for: userInfo, viaMark: viaMark)

    super.init(frame: NSRect(
      x: 0,
      y: 0,
      width: size,
      height: size
    ))

    setupView()
    updateAvatar()
  }

  func setupView() {
    // Layer optimization
    wantsLayer = true
    layerContentsRedrawPolicy = .never
    layer?.drawsAsynchronously = true

    // Only enable if content rarely changes
    layer?.shouldRasterize = true
    layer?.rasterizationScale = window?.backingScaleFactor ?? 2.0

    // 3. For manual layout, set this to true
    translatesAutoresizingMaskIntoConstraints = true
    PressScaleAnimator.prepare(self)
  }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
    true
  }

  /// `point` is in the superview's coordinates (AppKit's contract; the new list's row hosts pass it so).
  override func hitTest(_ point: NSPoint) -> NSView? {
    let local = superview.map { convert(point, from: $0) } ?? point
    let hit = acceptsMouseInteraction && bounds.contains(local) ? self : nil
    MessageGestureTrace.trace(
      "MessageAvatarView.hitTest point=\(MessageGestureTrace.point(point)) accepts=\(acceptsMouseInteraction) hit=\(hit != nil)"
    )
    return hit
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(userInfo: UserInfo, size nextSize: CGFloat? = nil, viaMark nextViaMark: MessageViaPresentation.Mark? = nil) {
    let nextRenderSignature = Self.renderSignature(for: userInfo, viaMark: nextViaMark)
    let resolvedSize = nextSize ?? size
    let sizeChanged = size != resolvedSize
    guard currentRenderSignature != nextRenderSignature || sizeChanged else { return }
    self.userInfo = userInfo
    viaMark = nextViaMark
    currentRenderSignature = nextRenderSignature
    if sizeChanged {
      size = resolvedSize
      invalidateIntrinsicContentSize()
    }
    updateAvatar()
  }

  private func updateAvatar() {
    guard let userInfo else { return }
    if avatarLayerView.superview == nil {
      avatarLayerView.frame = bounds
      addSubview(avatarLayerView)
      applyPressedTransform()
    }
    avatarLayerView.configure(with: userInfo, size: size, viaMark: viaMark)
  }

  private static func renderSignature(for userInfo: UserInfo, viaMark: MessageViaPresentation.Mark?) -> RenderSignature {
    let user = userInfo.user
    return RenderSignature(
      userId: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      username: user.username,
      phoneNumber: user.phoneNumber,
      email: user.email,
      avatarIdentity: userInfo.stableAvatarIdentity,
      remoteURL: user.getRemoteURL(),
      localPath: user.profileLocalPath,
      viaMark: viaMark
    )
  }

  override var intrinsicContentSize: NSSize {
    // 6. Provide intrinsic size
    NSSize(
      width: size,
      height: size
    )
  }

  override func layout() {
    super.layout()

    avatarLayerView.frame = bounds
  }

  override func mouseDown(with event: NSEvent) {
    MessageGestureTrace.debug(
      "MessageAvatarView.mouseDown type=\(event.type.rawValue) clicks=\(event.clickCount) point=\(MessageGestureTrace.point(convert(event.locationInWindow, from: nil))) accepts=\(acceptsMouseInteraction)"
    )
    guard acceptsMouseInteraction else {
      MessageGestureTrace.debug("MessageAvatarView.mouseDown forwardingToSuper reason=disabled")
      super.mouseDown(with: event)
      return
    }
    guard event.type == .leftMouseDown else {
      MessageGestureTrace.debug("MessageAvatarView.mouseDown forwardingToSuper reason=eventType")
      super.mouseDown(with: event)
      return
    }

    setPressed(true)
    guard let window else {
      MessageGestureTrace.debug("MessageAvatarView.mouseDown noWindow")
      setPressed(false)
      return
    }

    while let next = window.nextEvent(
      matching: [.leftMouseDragged, .leftMouseUp],
      until: .distantFuture,
      inMode: .eventTracking,
      dequeue: true
    ) {
      let isInside = bounds.contains(convert(next.locationInWindow, from: nil))
      switch next.type {
      case .leftMouseDragged:
        MessageGestureTrace.trace(
          "MessageAvatarView.mouseDragged inside=\(isInside) point=\(MessageGestureTrace.point(convert(next.locationInWindow, from: nil)))"
        )
        setPressed(isInside)
      case .leftMouseUp:
        setPressed(false)
        if isInside {
          MessageGestureTrace.debug("MessageAvatarView.mouseUp action=onClick")
          onClick?()
        } else {
          MessageGestureTrace.debug("MessageAvatarView.mouseUp cancelledOutside")
        }
        return
      default:
        break
      }
    }

    MessageGestureTrace.debug("MessageAvatarView.mouseDown trackingEndedWithoutMouseUp")
    setPressed(false)
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window == nil {
      setPressed(false)
    } else {
      layer?.rasterizationScale = window?.backingScaleFactor ?? 2.0
      PressScaleAnimator.prepare(self)
    }
  }

  private func setPressed(_ pressed: Bool) {
    guard isPressed != pressed else { return }
    isPressed = pressed

    applyPressedTransform()
  }

  private func applyPressedTransform() {
    PressScaleAnimator.setPressed(isPressed, on: self)
  }
}

/// Explicit acknowledgement status. This leaf never sends a read receipt or an emoji reaction.
///
/// One check, the faces of who acked, and a quiet pill. The same mark follows the time in a bubble and sits at the
/// trailing edge of a minimal row.
final class MessageAcknowledgementView: NSView {
  /// What the pill sits on; it tints that, never with the accent.
  enum Surface {
    /// An incoming bubble or a minimal row.
    case plain
    case outgoingBubble
    /// Beside a time drawn over a photo, a video or bare emoji.
    case overlay
  }

  static let height: CGFloat = 16
  private static let checkSide: CGFloat = 10
  /// The gap cut into a face by the one stacked over it.
  private static let faceCut: CGFloat = 1.5

  private let check = CAShapeLayer()
  private var surface: Surface = .plain
  private let countLabel = NSTextField(labelWithString: "")
  private var avatars: [UserAvatarView] = []
  private var actors: [FullAcknowledgement] = []
  private var avatarActors: [FullAcknowledgement] = []
  private var animationGeneration: UInt = 0
  private(set) var isAnimatingRemoval = false
  private(set) var isRTL = false
  /// Whether `place` has put the pill somewhere since it last appeared.
  private var hasPlacement = false
  /// Faces that arrived with the last update and pop once the pill is in place.
  private var arrivingFaces: Set<Int64> = []
  private var entersOnPlacement = false
  /// The side the pill opens from, 0 left and 1 right: the one that stays put while the bubble makes room.
  var openingSide: CGFloat = 0.5
  var onToggle: (() -> Void)?
  override var isFlipped: Bool { true }

  init() {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = Self.height / 2
    check.path = Self.checkPath
    check.fillColor = nil
    check.lineWidth = 1.5
    check.lineCap = .round
    check.lineJoin = .round
    check.actions = ["position": NSNull(), "bounds": NSNull(), "strokeColor": NSNull()]
    countLabel.font = .monospacedDigitSystemFont(ofSize: 10, weight: .semibold)
    countLabel.alignment = .center
    countLabel.lineBreakMode = .byClipping
    layer?.addSublayer(check)
    addSubview(countLabel)
    setAccessibilityElement(true)
    setAccessibilityRole(.staticText)
    isHidden = true
    updateColors()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func hitTest(_: NSPoint) -> NSView? {
    // The pill is status, not a separate mouse target. The message owns double-click.
    nil
  }

  func configure(
    _ message: FullMessage,
    surface: Surface,
    fallbackRTL: Bool,
    action: AcknowledgementAction?,
    animated: Bool = false
  ) {
    if surface != self.surface {
      self.surface = surface
      updateColors()
    }
    updateAccessibility(message, action: action)
    // The server confirms a taken-back Ack while its pill still leaves.
    if animated, isAnimatingRemoval, message.acknowledgementActors.isEmpty { return }

    animationGeneration &+= 1
    let generation = animationGeneration
    let wasVisible = !isHidden
    let nextActors = message.acknowledgementActors
    let nextAvatarActors = nextActors.count <= 3 ? nextActors.filter { $0.userInfo != nil } : []
    let isVisible = !nextActors.isEmpty
    let shouldAnimate = animated && window != nil
    let shouldAnimateRemoval = shouldAnimate && wasVisible && !isVisible
    // An unchanged pill keeps what is playing: the server confirms an Ack while its pill still pops.
    if isAnimatingRemoval || wasVisible != isVisible { stopMotion() }
    let previousFaces = wasVisible && !isAnimatingRemoval ? Set(avatarActors.map(\.acknowledgement.userId)) : []

    if !shouldAnimateRemoval {
      actors = nextActors
      avatarActors = nextAvatarActors
    }
    isRTL = AcknowledgementLayout.isRTL(message.displayText, fallback: fallbackRTL)

    for (index, actor) in avatarActors.prefix(3).enumerated() {
      guard let userInfo = actor.userInfo else { continue }
      while avatars.count <= index {
        let avatar = UserAvatarView(userInfo: userInfo, size: AcknowledgementLayout.avatarSize)
        avatar.acceptsMouseInteraction = false
        avatar.setAccessibilityElement(false)
        avatars.append(avatar)
        addSubview(avatar)
      }
      avatars[index].update(userInfo: userInfo, size: AcknowledgementLayout.avatarSize)
    }
    for avatar in avatars.dropFirst(min(3, avatarActors.count)) {
      avatar.isHidden = true
    }

    if shouldAnimateRemoval {
      isAnimatingRemoval = true
      isHidden = false
      alphaValue = 1
      playRemoval()
      NSAnimationContext.runAnimationGroup { context in
        context.duration = Motion.removal
        context.timingFunction = CAMediaTimingFunction(name: .easeOut)
        animator().alphaValue = 0
      } completionHandler: { [weak self] in
        guard let self, self.animationGeneration == generation else { return }
        self.actors = nextActors
        self.avatarActors = nextAvatarActors
        self.isAnimatingRemoval = false
        self.isHidden = true
        self.alphaValue = 1
        self.stopMotion()
        self.needsLayout = true
      }
      return
    }

    let appears = isVisible && (!wasVisible || isAnimatingRemoval)
    isAnimatingRemoval = false
    isHidden = !isVisible
    if appears { hasPlacement = false }
    alphaValue = 1
    entersOnPlacement = shouldAnimate && appears
    arrivingFaces = shouldAnimate && isVisible
      ? Set(nextAvatarActors.map(\.acknowledgement.userId)).subtracting(previousFaces)
      : []
    needsLayout = true
  }

  private func updateAccessibility(_ message: FullMessage, action: AcknowledgementAction?) {
    let label = message.acknowledgementActors.isEmpty ? nil : message.acknowledgementLabel
    setAccessibilityLabel(label)
    toolTip = label

    if let action, onToggle != nil {
      setAccessibilityCustomActions([
        NSAccessibilityCustomAction(
          name: action.clear ? "Remove Ack" : "Ack"
        ) { [weak self] in
          guard let onToggle = self?.onToggle else { return false }
          onToggle()
          return true
        },
      ])
    } else {
      setAccessibilityCustomActions(nil)
    }
  }

  /// Moves with the bubble while it stays, but appears in place: a row animates its layout when an Ack arrives.
  func place(_ rect: CGRect) {
    if hasPlacement {
      frame = rect
      layoutSubtreeIfNeeded()
    } else {
      hasPlacement = true
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0
        context.allowsImplicitAnimation = false
        frame = rect
        layoutSubtreeIfNeeded()
      }
    }
    playArrival()
  }

  // MARK: Motion

  private enum Motion {
    static let pill = Spring(response: 0.28, damping: 0.62)
    static let face = Spring(response: 0.3, damping: 0.6)
    /// The check starts once the pill has opened far enough to hold it, and the face follows.
    static let checkDelay = 0.05
    static let checkDraw = 0.19
    static let faceDelay = 0.09
    static let faceStagger = 0.03
    /// The nod, in points down: the pill rises as it opens, dips once and settles.
    static let nod: [CGFloat] = [0, -1.4, 1, 0]
    static let nodTimes: [NSNumber] = [0, 0.26, 0.58, 1]
    static let nodDuration = 0.42
    static let removal = 0.14
    static let reducedFade = 0.16

    struct Spring {
      let response: Double
      let damping: Double
    }
  }

  private static let motionKey = "ack.motion"
  private static let nodKey = "ack.nod"

  /// The pill springs open with a small nod, its check draws, and the face pops a beat later. Someone joining only
  /// pops their face.
  private func playArrival() {
    let enters = entersOnPlacement
    let faces = arrivingFaces
    entersOnPlacement = false
    arrivingFaces = []
    guard enters || !faces.isEmpty, let layer else { return }
    // A row animates its layout as an Ack arrives, and that animation's curve replaces the one of any animation added
    // in it, which would rush the spring and the nod.
    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    defer { CATransaction.commit() }
    let arriving = zip(avatarActors, avatars).compactMap { actor, avatar in
      faces.contains(actor.acknowledgement.userId) && !avatar.isHidden ? avatar.layer : nil
    }

    guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
      for target in enters ? [layer] : arriving {
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.duration = Motion.reducedFade
        target.add(fade, forKey: Self.motionKey)
      }
      return
    }

    if enters {
      pop(layer, from: 0.1, side: openingSide, spring: Motion.pill, delay: 0)
      nod(layer)
      let draw = CABasicAnimation(keyPath: "strokeEnd")
      draw.fromValue = 0
      draw.duration = Motion.checkDraw
      draw.timingFunction = CAMediaTimingFunction(name: .easeOut)
      draw.beginTime = check.convertTime(CACurrentMediaTime(), from: nil) + Motion.checkDelay
      draw.fillMode = .backwards
      check.add(draw, forKey: Self.motionKey)
    }
    for (index, face) in arriving.enumerated() {
      let delay = enters ? Motion.faceDelay + Double(index) * Motion.faceStagger : 0
      pop(face, from: 0.01, side: 0.5, spring: Motion.face, delay: delay)
    }
  }

  private func playRemoval() {
    guard let layer, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
    let shrink = CABasicAnimation(keyPath: "transform")
    shrink.toValue = NSValue(caTransform3D: Self.scale(0.4, of: layer, side: openingSide))
    shrink.duration = Motion.removal
    shrink.timingFunction = CAMediaTimingFunction(name: .easeOut)
    shrink.fillMode = .forwards
    shrink.isRemovedOnCompletion = false
    layer.add(shrink, forKey: Self.motionKey)
  }

  private func stopMotion() {
    layer?.removeAllAnimations()
    check.removeAllAnimations()
    for avatar in avatars { avatar.layer?.removeAnimation(forKey: Self.motionKey) }
  }

  private func pop(_ layer: CALayer, from scale: CGFloat, side: CGFloat, spring: Motion.Spring, delay: Double) {
    let animation = CASpringAnimation(keyPath: "transform")
    let frequency = 2 * Double.pi / spring.response
    animation.mass = 1
    animation.stiffness = frequency * frequency
    animation.damping = 2 * spring.damping * frequency
    animation.duration = animation.settlingDuration
    animation.fromValue = NSValue(caTransform3D: Self.scale(scale, of: layer, side: side))
    animation.toValue = NSValue(caTransform3D: CATransform3DIdentity)
    animation.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + delay
    animation.fillMode = .backwards
    layer.add(animation, forKey: Self.motionKey)
  }

  /// Moves the layer's position, which the pop leaves alone, so neither restarts or cuts the other.
  private func nod(_ layer: CALayer) {
    let down: CGFloat = superview?.isFlipped == false ? -1 : 1
    let animation = CAKeyframeAnimation(keyPath: "position.y")
    animation.values = Motion.nod.map { $0 * down }
    animation.keyTimes = Motion.nodTimes
    animation.timingFunctions = [
      CAMediaTimingFunction(controlPoints: 0.2, 0.6, 0.4, 1),
      CAMediaTimingFunction(name: .easeInEaseOut),
      CAMediaTimingFunction(name: .easeInEaseOut),
    ]
    animation.duration = Motion.nodDuration
    animation.isAdditive = true
    animation.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil)
    layer.add(animation, forKey: Self.nodKey)
  }

  /// Scales about a point on the layer's middle line, whatever its anchor: AppKit keeps a view's layer anchored at a corner.
  private static func scale(_ scale: CGFloat, of layer: CALayer, side: CGFloat) -> CATransform3D {
    let x = (side - layer.anchorPoint.x) * layer.bounds.width
    let y = (0.5 - layer.anchorPoint.y) * layer.bounds.height
    let move = CATransform3DMakeTranslation(x * (1 - scale), y * (1 - scale), 0)
    return CATransform3DScale(move, scale, scale, 1)
  }

  /// The check in its 10 pt box, in this view's flipped coordinates.
  private static let checkPath: CGPath = {
    let path = CGMutablePath()
    path.move(to: CGPoint(x: 1.7, y: 5.2))
    path.addLine(to: CGPoint(x: 4, y: 7.5))
    path.addLine(to: CGPoint(x: 8.4, y: 2.6))
    return path
  }()

  /// Cuts the next face's outline out of the one under it, so stacked faces read apart on any pill.
  private static let coveredFaceMask: CGPath = {
    let size = AcknowledgementLayout.avatarSize
    let path = CGMutablePath()
    path.addRect(CGRect(x: 0, y: 0, width: size, height: size))
    path.addEllipse(in: CGRect(x: AcknowledgementLayout.avatarStride, y: 0, width: size, height: size)
      .insetBy(dx: -faceCut, dy: -faceCut))
    return path
  }()

  private func maskFace(_ avatar: UserAvatarView, covered: Bool) {
    guard covered != (avatar.layer?.mask != nil) else { return }
    guard covered else {
      avatar.layer?.mask = nil
      return
    }
    let mask = CAShapeLayer()
    mask.path = Self.coveredFaceMask
    mask.fillRule = .evenOdd
    avatar.layer?.mask = mask
  }

  override func layout() {
    super.layout()
    check.frame = CGRect(
      x: 3,
      y: (Self.height - Self.checkSide) / 2,
      width: Self.checkSide,
      height: Self.checkSide
    )
    check.contentsScale = window?.backingScaleFactor ?? 2
    let shown = AcknowledgementLayout.visibleAvatarCount(
      actorCount: actors.count,
      width: bounds.width,
      availableAvatarCount: avatarActors.count
    )
    for (index, avatar) in avatars.enumerated() {
      avatar.isHidden = index >= shown
      avatar.frame = CGRect(
        x: AcknowledgementLayout.avatarOriginX(at: index),
        y: 2,
        width: AcknowledgementLayout.avatarSize,
        height: AcknowledgementLayout.avatarSize
      )
      maskFace(avatar, covered: index < shown - 1)
    }
    let remaining = max(0, actors.count - shown)
    countLabel.stringValue = remaining > 0 ? (shown == 0 ? "\(remaining)" : "+\(remaining)") : ""
    countLabel.isHidden = remaining == 0
    let countX = AcknowledgementLayout.countOriginX(visibleAvatarCount: shown)
    countLabel.frame = CGRect(
      x: countX,
      y: 1,
      width: max(0, bounds.width - countX - 2),
      height: 14
    )
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateColors()
  }

  private func updateColors() {
    let mark: NSColor = surface == .plain ? .secondaryLabelColor : .white
    countLabel.textColor = mark
    // A system color with an alpha resolves where it is made, so it is made under this view's appearance.
    effectiveAppearance.performAsCurrentDrawingAppearance {
      let fill: NSColor = switch surface {
      case .plain: .labelColor.withAlphaComponent(0.09)
      case .outgoingBubble: .white.withAlphaComponent(0.24)
      case .overlay: .black.withAlphaComponent(0.5)
      }
      layer?.backgroundColor = fill.cgColor
      check.strokeColor = mark.cgColor
    }
  }
}

extension MessageAcknowledgementView: AppThemeRefreshable {
  func refreshAppTheme() {
    updateColors()
  }
}
