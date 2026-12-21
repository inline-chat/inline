import Auth
import InlineKit
import InlineUI
import UIKit

/// Who acked a message: one check and their faces in a quiet pill after the time. It never sends a read receipt or an
/// emoji reaction.
final class MessageAcknowledgementView: UIView {
  /// What the pill sits on; it tints that, never with the accent.
  enum Surface {
    case incomingBubble
    case outgoingBubble
    /// Beside a time drawn over a photo, a video, large emoji or the chat's background.
    case overlay
  }

  static let height: CGFloat = 16
  private static let checkSide: CGFloat = 10
  /// The gap cut into a face by the one stacked over it.
  private static let faceCut: CGFloat = 1.5

  private let check = CAShapeLayer()
  private let countLabel = UILabel()
  private var avatars: [UserAvatarLayerView] = []
  private var actors: [FullAcknowledgement] = []
  private var avatarActors: [FullAcknowledgement] = []
  private var surface = Surface.incomingBubble

  /// What arrived with the last `configure`, until `playArrival` shows it.
  private var enters = false
  private var arrivingFaces: Set<Int64> = []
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
    countLabel.font = UIFontMetrics(forTextStyle: .caption2).scaledFont(
      for: .monospacedDigitSystemFont(ofSize: 10, weight: .semibold),
      maximumPointSize: 11
    )
    countLabel.adjustsFontForContentSizeCategory = true
    countLabel.textAlignment = .center
    countLabel.adjustsFontSizeToFitWidth = true
    countLabel.minimumScaleFactor = 0.75
    addSubview(countLabel)
    isAccessibilityElement = true
    accessibilityTraits = .staticText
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
    let previousFaces = appears || showsOtherMessage ? [] : Set(avatarActors.map(\.acknowledgement.userId))
    if appears || showsOtherMessage {
      stopMotion()
      enters = false
      arrivingFaces = []
    }
    isLeaving = false
    isHidden = false
    if surface != self.surface {
      self.surface = surface
      updateColors()
    }

    actors = message.acknowledgementActors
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

    // Another message replaces this one in place, without motion.
    if animated, window != nil, !showsOtherMessage {
      enters = enters || appears
      arrivingFaces.formUnion(Set(avatarActors.map(\.acknowledgement.userId)).subtracting(previousFaces))
    } else {
      enters = false
      arrivingFaces = []
    }
    setNeedsLayout()
  }

  func hide(animated: Bool) {
    enters = false
    arrivingFaces = []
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

  private func updateAccessibility(_ message: FullMessage) {
    accessibilityLabel = message.acknowledgementLabel
    if let action = message.acknowledgementAction(currentUserId: Auth.shared.getCurrentUserId()), onToggle != nil {
      accessibilityCustomActions = [
        UIAccessibilityCustomAction(
          name: action.clear ? "Remove Ack" : "Ack",
          target: self,
          selector: #selector(performToggleAccessibilityAction)
        ),
      ]
    } else {
      accessibilityCustomActions = nil
    }
  }

  @objc private func performToggleAccessibilityAction() -> Bool {
    guard let onToggle else { return false }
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
    let remaining = max(0, actors.count - shown)
    countLabel.text = remaining > 0 ? (shown == 0 ? "\(remaining)" : "+\(remaining)") : nil
    countLabel.isHidden = remaining == 0
    let countX = AcknowledgementLayout.countOriginX(visibleAvatarCount: shown)
    countLabel.frame = CGRect(x: countX, y: 1, width: max(0, bounds.width - countX - 2), height: 14)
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
    let mark: UIColor = surface == .incomingBubble ? .secondaryLabel : .white
    countLabel.textColor = mark
    check.strokeColor = mark.resolvedColor(with: traitCollection).cgColor
    backgroundColor = switch surface {
    case .incomingBubble: .label.withAlphaComponent(0.09)
    case .outgoingBubble: .white.withAlphaComponent(0.24)
    // As the time's own backdrop.
    case .overlay: .black.withAlphaComponent(0.6)
    }
  }

  // MARK: - Motion

  private enum Motion {
    static let pill = Spring(response: 0.28, damping: 0.62)
    static let face = Spring(response: 0.3, damping: 0.6)
    /// The time or the bubble's edge starts out of the way first, so the opening pill never touches it.
    static let pillDelay = 0.04
    static let newRowPillDelay = 0.09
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
  private static let showKey = "ack.show"

  /// The pill springs open with a small nod, its check draws, and the face pops a beat later. Someone joining only pops
  /// their face. Call it once the pill has its frame, after the row's own animation is set up, so the nod adds to it.
  func playArrival() {
    let enters = enters
    let faces = arrivingFaces
    self.enters = false
    arrivingFaces = []
    guard enters || !faces.isEmpty else { return }
    UIView.performWithoutAnimation { layoutIfNeeded() }
    let arriving = zip(avatarActors, avatars).compactMap { actor, avatar in
      faces.contains(actor.acknowledgement.userId) && !avatar.isHidden ? avatar.layer : nil
    }
    // The row's animation may still be open, and its curve must not replace the one of these.
    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    defer { CATransaction.commit() }

    guard !UIAccessibility.isReduceMotionEnabled else {
      for target in enters ? [layer] : arriving {
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.duration = Motion.reducedFade
        target.add(fade, forKey: Self.motionKey)
      }
      return
    }

    let pillDelay = !enters ? 0 : waitsForNewRow ? Motion.newRowPillDelay : Motion.pillDelay
    if enters {
      pop(layer, from: 0.1, side: openingSide, spring: Motion.pill, delay: pillDelay)
      nod(delay: pillDelay)
      // Out of sight until it opens.
      let show = CABasicAnimation(keyPath: "opacity")
      show.fromValue = 0
      show.duration = 0.02
      show.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + pillDelay
      show.fillMode = .backwards
      layer.add(show, forKey: Self.showKey)
      let draw = CABasicAnimation(keyPath: "strokeEnd")
      draw.fromValue = 0
      draw.duration = Motion.checkDraw
      draw.timingFunction = CAMediaTimingFunction(name: .easeOut)
      draw.beginTime = check.convertTime(CACurrentMediaTime(), from: nil) + pillDelay + Motion.checkDelay
      draw.fillMode = .backwards
      check.add(draw, forKey: Self.motionKey)
    }
    for (index, face) in arriving.enumerated() {
      let delay = enters ? pillDelay + Motion.faceDelay + Double(index) * Motion.faceStagger : 0
      pop(face, from: 0.01, side: 0.5, spring: Motion.face, delay: delay)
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
    shrink.toValue = NSValue(caTransform3D: scale(0.4, of: layer, side: openingSide))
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
    layer.removeAnimation(forKey: Self.nodKey)
    layer.removeAnimation(forKey: Self.showKey)
    check.removeAnimation(forKey: Self.motionKey)
    for avatar in avatars { avatar.layer.removeAnimation(forKey: Self.motionKey) }
  }

  private func pop(_ layer: CALayer, from scale: CGFloat, side: CGFloat, spring: Motion.Spring, delay: Double) {
    let animation = CASpringAnimation(keyPath: "transform")
    let frequency = 2 * Double.pi / spring.response
    animation.mass = 1
    animation.stiffness = frequency * frequency
    animation.damping = 2 * spring.damping * frequency
    animation.duration = animation.settlingDuration
    animation.fromValue = NSValue(caTransform3D: self.scale(scale, of: layer, side: side))
    animation.toValue = NSValue(caTransform3D: CATransform3DIdentity)
    animation.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + delay
    animation.fillMode = .backwards
    layer.add(animation, forKey: Self.motionKey)
  }

  /// Moves the layer's position, which the pop leaves alone, on top of the row's own move.
  private func nod(delay: Double) {
    let animation = CAKeyframeAnimation(keyPath: "position.y")
    animation.values = Motion.nod
    animation.keyTimes = Motion.nodTimes
    animation.timingFunctions = [
      CAMediaTimingFunction(controlPoints: 0.2, 0.6, 0.4, 1),
      CAMediaTimingFunction(name: .easeInEaseOut),
      CAMediaTimingFunction(name: .easeInEaseOut),
    ]
    animation.duration = Motion.nodDuration
    animation.isAdditive = true
    animation.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + delay
    layer.add(animation, forKey: Self.nodKey)
  }

  /// Scales about a point on the layer's middle line.
  private func scale(_ scale: CGFloat, of layer: CALayer, side: CGFloat) -> CATransform3D {
    let x = (side - layer.anchorPoint.x) * layer.bounds.width
    return CATransform3DScale(CATransform3DMakeTranslation(x * (1 - scale), 0, 0), scale, scale, 1)
  }
}
