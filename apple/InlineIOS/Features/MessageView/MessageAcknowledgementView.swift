import Auth
import InlineKit
import InlineUI
import UIKit

/// Who acked a message: one check and their faces in a quiet pill after the time. It never sends a read receipt or an
/// emoji reaction.
final class MessageAcknowledgementView: UIView {
  /// The resting pill is neutral. A white stamp uses the bubble's own color for its mark.
  enum Surface: Equatable {
    case incomingBubble
    case outgoingBubble(UIColor)
    /// Beside a time with a backdrop of its own, and in the same color: dark over a photo or a video, as an incoming
    /// bubble with large emoji.
    case overlay(UIColor, isDark: Bool)
  }

  static let height: CGFloat = 16
  private static let checkSide: CGFloat = 10
  /// The gap cut into a face by the one stacked over it.
  private static let faceCut: CGFloat = 1.5

  private let check = CAShapeLayer()
  private let count = AcknowledgementCount()
  private var countFont = UIFont.monospacedDigitSystemFont(ofSize: 10, weight: .semibold)
  private var avatars: [UserAvatarLayerView] = []
  private var actors: [FullAcknowledgement] = []
  private var avatarActors: [FullAcknowledgement] = []
  private var surface = Surface.incomingBubble

  private var arrival = AcknowledgementArrival()
  /// The message shown, so a row reused for another one never finishes the last one's motion.
  private var messageId: FullMessage.ID?
  private var leaveID: UInt = 0
  private(set) var isLeaving = false
  /// The side the pill opens from and closes to, 0 left and 1 right: the one that stays put while the time or the
  /// bubble makes room.
  var openingSide: CGFloat = 0.5
  /// The time is moving to a new row, farther than along its line, so the pill waits for it longer.
  var waitsForNewRow = false

  var onToggle: (() -> Void)?

  init() {
    super.init(frame: .zero)
    layer.cornerRadius = Self.height / 2
    check.path = Self.checkPath
    check.fillColor = nil
    check.lineWidth = 1.5
    check.lineCap = .round
    check.lineJoin = .round
    check.actions = ["position": NSNull(), "bounds": NSNull(), "strokeColor": NSNull(), "contentsScale": NSNull()]
    layer.addSublayer(check)
    layer.addSublayer(count.layer)
    updateCountFont()
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) {
      (view: MessageAcknowledgementView, _: UITraitCollection) in
      view.updateCountFont()
    }
    isAccessibilityElement = true
    accessibilityTraits = .staticText
    addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(toggle)))
    isHidden = true
    updateColors()
    registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitAccessibilityContrast.self]) {
      (view: MessageAcknowledgementView, _: UITraitCollection) in
      view.updateColors()
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  /// Shows the message's Acks, or hides when it has none. With `animated`, what arrived waits for `playArrival`.
  func configure(_ message: FullMessage, surface: Surface, animated: Bool = false) {
    let showsOtherMessage = messageId != message.id
    messageId = message.id
    guard !message.acknowledgementActors.isEmpty else { return hide(animated: animated && !showsOtherMessage) }
    let appears = isHidden || isLeaving
    if appears || showsOtherMessage { stopMotion() }
    // The row supplies animated only for a live update to the same visible message, including
    // the first Ack when the newly created pill itself has no previous message ID.
    let next = message.acknowledgementActors
    arrival.update(from: appears || showsOtherMessage ? [] : actors, to: next, animated: animated && window != nil)
    isLeaving = false
    isHidden = false
    if surface != self.surface {
      self.surface = surface
      updateColors()
    }

    actors = next
    avatarActors = actors.count <= 3 ? actors.filter { $0.userInfo != nil } : []
    for (index, actor) in avatarActors.enumerated() {
      guard let userInfo = actor.userInfo else { continue }
      if avatars.count <= index {
        let avatar = UserAvatarLayerView()
        avatar.isUserInteractionEnabled = false
        avatar.isAccessibilityElement = false
        avatars.append(avatar)
        addSubview(avatar)
      }
      avatars[index].configure(with: userInfo, size: AcknowledgementLayout.avatarSize)
    }
    updateAccessibility(message)

    setNeedsLayout()
  }

  func hide(animated: Bool) {
    arrival = AcknowledgementArrival()
    guard !isHidden, animated, window != nil else {
      isLeaving = false
      isHidden = true
      stopMotion()
      return
    }
    guard !isLeaving else { return }
    isLeaving = true
    playRemoval()
  }

  /// Older rows rebuild the pill when its width changes. Recover who joined from the previous
  /// visible message, then play once the new constraints have positioned it.
  func prepareArrival(from previous: FullMessage) {
    guard window != nil, !isHidden, previous.id == messageId else { return }
    arrival.update(from: previous.acknowledgementActors, to: actors, animated: true)
  }

  private func updateAccessibility(_ message: FullMessage) {
    accessibilityLabel = message.acknowledgementLabel
    let action = message.acknowledgementAction(currentUserId: Auth.shared.getCurrentUserId())
    let enabled = action != nil && onToggle != nil
    accessibilityTraits = enabled ? .button : .staticText
    accessibilityHint = enabled ? (action?.clear == true ? "Remove Ack" : "Ack") : nil
  }

  @objc private func toggle() {
    guard !isLeaving else { return }
    onToggle?()
  }

  override func accessibilityActivate() -> Bool {
    guard !isLeaving, accessibilityTraits.contains(.button), let onToggle else { return false }
    onToggle()
    return true
  }

  // MARK: - Layout

  override func layoutSubviews() {
    super.layoutSubviews()
    check.frame = CGRect(
      x: 3,
      y: (Self.height - Self.checkSide) / 2,
      width: Self.checkSide,
      height: Self.checkSide
    )
    check.contentsScale = traitCollection.displayScale
    let size = AcknowledgementLayout.avatarSize
    let shown = AcknowledgementLayout.visibleAvatarCount(
      actorCount: actors.count,
      // Frames rounded to pixels can land a hair under the width the faces ask for.
      width: bounds.width + 0.5,
      availableAvatarCount: avatarActors.count
    )
    for (index, avatar) in avatars.enumerated() {
      avatar.isHidden = index >= shown
      avatar.frame = CGRect(
        x: AcknowledgementLayout.avatarOriginX(at: index),
        y: (Self.height - size) / 2,
        width: size,
        height: size
      )
      maskFace(avatar, covered: index < shown - 1)
    }
    count.layout(total: actors.count, faces: shown, width: bounds.width, font: countFont, scale: check.contentsScale)
  }

  private func updateCountFont() {
    countFont = UIFontMetrics(forTextStyle: .caption2).scaledFont(
      for: .monospacedDigitSystemFont(ofSize: 10, weight: .semibold),
      maximumPointSize: 11, compatibleWith: traitCollection
    )
    setNeedsLayout()
  }

  /// The check in its 10 pt box.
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

  private func maskFace(_ avatar: UIView, covered: Bool) {
    guard covered != (avatar.layer.mask != nil) else { return }
    guard covered else {
      avatar.layer.mask = nil
      return
    }
    let mask = CAShapeLayer()
    mask.path = Self.coveredFaceMask
    mask.fillRule = .evenOdd
    avatar.layer.mask = mask
  }

  private func updateColors() {
    let mark: UIColor = switch surface {
    case .incomingBubble, .overlay(_, isDark: false): .secondaryLabel
    case .outgoingBubble, .overlay: .white
    }
    check.strokeColor = mark.resolvedColor(with: traitCollection).cgColor
    count.layer.foregroundColor = check.strokeColor
    backgroundColor = switch surface {
    case .incomingBubble: .label.withAlphaComponent(0.09)
    case .outgoingBubble: .white.withAlphaComponent(0.24)
    case let .overlay(backdrop, _): backdrop
    }
  }

  // MARK: - Motion

  private enum Motion {
    /// The time or the bubble's edge starts out of the way first, so the opening pill never touches it.
    static let pillDelay = 0.04
    static let newRowPillDelay = 0.09
    static let faceDelay = 0.09
    static let faceStagger = 0.03
    static let removal = 0.14
  }

  private static let motionKey = AcknowledgementArrival.motionKey
  private static let showKey = "ack.show"

  /// Called after the row has put the pill in place and started its own animation.
  func playArrival() {
    let arrival = arrival
    self.arrival = AcknowledgementArrival()
    guard !arrival.userIds.isEmpty else { return }
    UIView.performWithoutAnimation { layoutIfNeeded() }

    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    defer { CATransaction.commit() }
    let reduceMotion = UIAccessibility.isReduceMotionEnabled
    let delay = !arrival.enters || reduceMotion ? 0 : waitsForNewRow ? Motion.newRowPillDelay : Motion.pillDelay
    let (fill, ink): (UIColor, UIColor) = switch surface {
    case .incomingBubble, .overlay(_, isDark: false): (.label, .systemBackground)
    case let .outgoingBubble(bubble): (.white, bubble)
    case .overlay: (.white, .black)
    }
    arrival.play(
      on: layer, check: check, count: count.layer,
      fill: fill.resolvedColor(with: traitCollection).cgColor, ink: ink.resolvedColor(with: traitCollection).cgColor,
      openingSide: openingSide,
      delay: delay, reduceMotion: reduceMotion
    )
    guard !reduceMotion else { return }
    if arrival.enters {
      // Out of sight until the time has made room for it.
      let show = CABasicAnimation(keyPath: "opacity")
      show.fromValue = 0
      show.duration = 0.02
      show.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + delay
      show.fillMode = .backwards
      layer.add(show, forKey: Self.showKey)
    }
    var faceDelay = arrival.enters ? delay + Motion.faceDelay : 0
    for (actor, avatar) in zip(avatarActors, avatars) {
      guard arrival.userIds.contains(actor.acknowledgement.userId), !avatar.isHidden else { continue }
      SpringPop.add(to: avatar.layer, from: 0.01, spring: .face, delay: faceDelay, key: Self.motionKey)
      faceDelay += Motion.faceStagger
    }
  }

  private func playRemoval() {
    leaveID &+= 1
    let id = leaveID
    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    CATransaction.setCompletionBlock { [weak self] in
      guard let self, isLeaving, leaveID == id else { return }
      isLeaving = false
      isHidden = true
      stopMotion()
    }
    let group = CAAnimationGroup()
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.toValue = 0
    let shrink = CABasicAnimation(keyPath: "transform")
    // From where it is: an Ack can be taken back while its pill still pops.
    shrink.fromValue = layer.presentation().map { NSValue(caTransform3D: $0.transform) }
    shrink.toValue = NSValue(caTransform3D: SpringPop.transform(0.4, of: layer, side: openingSide))
    group.animations = UIAccessibility.isReduceMotionEnabled ? [fade] : [fade, shrink]
    group.duration = Motion.removal
    group.timingFunction = CAMediaTimingFunction(name: .easeOut)
    group.fillMode = .forwards
    group.isRemovedOnCompletion = false
    layer.add(group, forKey: Self.motionKey)
    CATransaction.commit()
  }

  private func stopMotion() {
    layer.removeAnimation(forKey: Self.motionKey)
    arrival = AcknowledgementArrival()
    layer.removeAnimation(forKey: AcknowledgementArrival.nodKey)
    layer.removeAnimation(forKey: AcknowledgementArrival.highlightKey)
    check.removeAnimation(forKey: AcknowledgementArrival.highlightKey)
    count.layer.removeAnimation(forKey: AcknowledgementArrival.highlightKey)
    layer.removeAnimation(forKey: Self.showKey)
    check.removeAnimation(forKey: Self.motionKey)
    for avatar in avatars { avatar.layer.removeAnimation(forKey: Self.motionKey) }
  }
}
