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
    /// Beside a time drawn over a photo or a video.
    case overlay
    /// Beside the time under bare emoji.
    case chat
  }

  static let height: CGFloat = 16
  private static let checkSide: CGFloat = 10
  /// The gap cut into a face by the one stacked over it.
  private static let faceCut: CGFloat = 1.5

  private let check = CAShapeLayer()
  private var surface: Surface = .plain
  private let count = AcknowledgementCount()
  private static let countFont = NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .semibold)
  private var avatars: [UserAvatarView] = []
  private var actors: [FullAcknowledgement] = []
  private var avatarActors: [FullAcknowledgement] = []
  private var animationGeneration: UInt = 0
  private(set) var isAnimatingRemoval = false
  /// The message shown, so a row reused for another one never finishes the last one's motion.
  private var messageId: FullMessage.ID?
  private(set) var isRTL = false
  /// Whether `place` has put the pill somewhere since it last appeared.
  private var hasPlacement = false
  private var arrival = AcknowledgementArrival()
  /// The side the pill opens from, 0 left and 1 right: the one that stays put while the bubble makes room.
  var openingSide: CGFloat = 0.5
  var onToggle: (() -> Void)?
  private var canToggle = false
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
    layer?.addSublayer(check)
    layer?.addSublayer(count.layer)
    addGestureRecognizer(NSClickGestureRecognizer(target: self, action: #selector(toggle)))
    setAccessibilityElement(true)
    setAccessibilityRole(.staticText)
    isHidden = true
    updateColors()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard canToggle, !isHidden, !isAnimatingRemoval, frame.insetBy(dx: -2, dy: -3).contains(point) else { return nil }
    return self
  }

  override func resetCursorRects() {
    super.resetCursorRects()
    if canToggle { addCursorRect(bounds, cursor: .pointingHand) }
  }

  @objc private func toggle() {
    guard canToggle, !isAnimatingRemoval, (NSApp.currentEvent?.clickCount ?? 1) == 1 else { return }
    onToggle?()
  }

  override func accessibilityPerformPress() -> Bool {
    guard canToggle, !isAnimatingRemoval, let onToggle else { return false }
    onToggle()
    return true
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
    // A pill made for a message's first Ack has shown nothing yet, so it is not switching messages.
    let showsOtherMessage = messageId != nil && messageId != message.id
    messageId = message.id
    // The server confirms a taken-back Ack while its pill still leaves.
    if animated, !showsOtherMessage, isAnimatingRemoval, message.acknowledgementActors.isEmpty { return }

    animationGeneration &+= 1
    let generation = animationGeneration
    let wasVisible = !isHidden
    let nextActors = message.acknowledgementActors
    let nextAvatarActors = nextActors.count <= 3 ? nextActors.filter { $0.userInfo != nil } : []
    let isVisible = !nextActors.isEmpty
    // Another message replaces this one in place: whatever was playing, even a removal, ends at once.
    let shouldAnimate = animated && window != nil && !showsOtherMessage
    let shouldAnimateRemoval = shouldAnimate && wasVisible && !isVisible
    // An unchanged pill keeps what is playing: the server confirms an Ack while its pill still pops.
    if isAnimatingRemoval || wasVisible != isVisible || showsOtherMessage { stopMotion() }
    arrival.update(
      from: wasVisible && !isAnimatingRemoval && !showsOtherMessage ? actors : [],
      to: nextActors,
      animated: shouldAnimate
    )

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
      // The list updates its rows with layer actions off, which ends this fade at once.
      CATransaction.begin()
      CATransaction.setDisableActions(false)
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
      CATransaction.commit()
      return
    }

    let appears = isVisible && (!wasVisible || isAnimatingRemoval)
    isAnimatingRemoval = false
    isHidden = !isVisible
    if appears { hasPlacement = false }
    alphaValue = 1
    needsLayout = true
  }

  private func updateAccessibility(_ message: FullMessage, action: AcknowledgementAction?) {
    let label = message.acknowledgementActors.isEmpty ? nil : message.acknowledgementLabel
    setAccessibilityLabel(label)
    toolTip = label

    let enabled = label != nil && action != nil && onToggle != nil
    if canToggle != enabled {
      canToggle = enabled
      setAccessibilityRole(enabled ? .button : .staticText)
      window?.invalidateCursorRects(for: self)
    }
    setAccessibilityHelp(enabled ? (action?.clear == true ? "Remove Ack" : "Ack") : nil)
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
    static let faceDelay = 0.09
    static let faceStagger = 0.03
    static let removal = 0.14
  }

  private static let motionKey = AcknowledgementArrival.motionKey

  private func playArrival() {
    let arrival = arrival
    self.arrival = AcknowledgementArrival()
    guard !arrival.userIds.isEmpty, let layer else { return }
    // The animation group resizing the row must not override the pill's timing.
    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    defer { CATransaction.commit() }
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    effectiveAppearance.performAsCurrentDrawingAppearance {
      let (fill, ink): (NSColor, NSColor) = switch surface {
      case .plain, .chat: (.labelColor, .textBackgroundColor)
      case .outgoingBubble: (.white, Theme.messageBubblePrimaryBgColor)
      case .overlay: (.white, .black)
      }
      arrival.play(
        on: layer, check: check, count: count.layer, fill: fill.cgColor, ink: ink.cgColor,
        openingSide: openingSide, down: superview?.isFlipped == false ? -1 : 1, reduceMotion: reduceMotion
      )
    }
    guard !reduceMotion else { return }
    var delay = arrival.enters ? Motion.faceDelay : 0
    for (actor, avatar) in zip(avatarActors, avatars) {
      guard arrival.userIds.contains(actor.acknowledgement.userId), !avatar.isHidden, let face = avatar.layer else { continue }
      SpringPop.add(to: face, from: 0.01, spring: .face, delay: delay, key: Self.motionKey)
      delay += Motion.faceStagger
    }
  }

  private func playRemoval() {
    guard let layer, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
    let shrink = CABasicAnimation(keyPath: "transform")
    shrink.toValue = NSValue(caTransform3D: SpringPop.transform(0.4, of: layer, side: openingSide))
    shrink.duration = Motion.removal
    shrink.timingFunction = CAMediaTimingFunction(name: .easeOut)
    shrink.fillMode = .forwards
    shrink.isRemovedOnCompletion = false
    layer.add(shrink, forKey: Self.motionKey)
  }

  private func stopMotion() {
    arrival = AcknowledgementArrival()
    layer?.removeAllAnimations()
    check.removeAllAnimations()
    count.layer.removeAnimation(forKey: AcknowledgementArrival.highlightKey)
    for avatar in avatars { avatar.layer?.removeAnimation(forKey: Self.motionKey) }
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
    count.layout(
      total: actors.count, faces: shown, width: bounds.width, font: Self.countFont, scale: check.contentsScale
    )
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateColors()
  }

  private func updateColors() {
    let mark: NSColor = surface == .plain || surface == .chat ? .secondaryLabelColor : .white
    // A system color with an alpha resolves where it is made, so it is made under this view's appearance.
    effectiveAppearance.performAsCurrentDrawingAppearance {
      let fill: NSColor = switch surface {
      case .plain: .labelColor.withAlphaComponent(0.09)
      case .outgoingBubble: .white.withAlphaComponent(0.24)
      case .overlay: .black.withAlphaComponent(0.5)
      case .chat: Theme.messageBubbleSecondaryBgColor
      }
      layer?.backgroundColor = fill.cgColor
      check.strokeColor = mark.cgColor
      count.layer.foregroundColor = mark.cgColor
    }
  }
}

extension MessageAcknowledgementView: AppThemeRefreshable {
  func refreshAppTheme() {
    updateColors()
  }
}
