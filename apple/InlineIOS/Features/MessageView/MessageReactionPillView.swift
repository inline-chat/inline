import InlineKit
import InlineMessageLayout
import InlineUI
import UIKit

/// One reaction: the emoji, then up to three reactor avatars or a count. Its size is computed
/// from the model before any view exists, so the planner can place it.
final class MessageReactionPillView: UIControl {
  struct Model: Equatable {
    var emoji: String
    var count: Int
    var byCurrentUser: Bool
    /// Shown when at most `maximumAvatars` people reacted.
    var avatars: [UserInfo]
    /// Everyone who reacted, for the long-press list.
    var users: [ReactionUser]
    var emojiLayout: TextLayout
    var countLayout: TextLayout?
    var background: UIColor
    var pressedBackground: UIColor

    static func == (lhs: Model, rhs: Model) -> Bool {
      lhs.emoji == rhs.emoji && lhs.count == rhs.count && lhs.byCurrentUser == rhs.byCurrentUser
        && lhs.avatars.map(\.user.id) == rhs.avatars.map(\.user.id)
        && lhs.users.map(\.userId) == rhs.users.map(\.userId)
        && lhs.background == rhs.background
        && lhs.emojiLayout.drawsIdentically(to: rhs.emojiLayout)
    }
  }

  enum Metrics {
    static let height: CGFloat = 32
    static let padding: CGFloat = 7
    static let spacing: CGFloat = 4
    static let avatarSize: CGFloat = 26
    static let avatarStride: CGFloat = 18
    static let maximumAvatars = 3
    /// How far the old and new count travel when the number rolls.
    static let rollDistance: CGFloat = 12
    /// A new pill or avatar grows from this scale and a leaving one shrinks to it, as in
    /// Telegram: from almost nothing, on the row's critically damped spring, without overshoot.
    static let appearScale: CGFloat = 0.01
    /// How long a new pill fades in and a leaving one fades and shrinks out.
    static let fadeDuration: TimeInterval = 0.2
  }

  /// Fades a pill in or out the way Telegram does: 0.2 s, ease in and out, apart from the row's
  /// spring that moves and scales it.
  static func fade(_ changes: @escaping () -> Void, completion: ((Bool) -> Void)? = nil) {
    UIView.animate(
      withDuration: Metrics.fadeDuration,
      delay: 0,
      options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseInOut],
      animations: changes,
      completion: completion
    )
  }

  static func size(for model: Model) -> CGSize {
    var width = Metrics.padding + model.emojiLayout.size.width
    if !model.avatars.isEmpty {
      width += Metrics.spacing + Metrics.avatarSize + CGFloat(model.avatars.count - 1) * Metrics.avatarStride
    } else if let countLayout = model.countLayout {
      width += Metrics.spacing + countLayout.size.width
    }
    return CGSize(width: ceil(width + Metrics.padding), height: Metrics.height)
  }

  private let background = UIView()
  private let emojiView = MessageTextView()
  private(set) var countView = MessageTextView()
  /// Numbers rolling or fading out, with where they end. Each roll brings a fresh view in: an animation that
  /// begins from the current state would start a reused view from what is on screen, not from its
  /// starting state.
  private(set) var leavingCountViews: [(view: MessageTextView, target: CGRect)] = []
  /// Avatars by reactor, so a reactor's avatar moves instead of another one taking its place.
  private(set) var avatarViews: [Int64: UserAvatarLayerView] = [:]
  private var leavingAvatars: [Int64: UserAvatarLayerView] = [:]
  private var pendingBackground: UIColor?
  /// Faces added by the last animated update, which pop in as their reactors join.
  private var joiningAvatars: [UserAvatarLayerView] = []
  private(set) var model: Model?

  var onTap: ((String) -> Void)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    // Children take no touches, so a tap anywhere on the pill reaches the control.
    background.isUserInteractionEnabled = false
    emojiView.isUserInteractionEnabled = false
    countView.isUserInteractionEnabled = false
    addSubview(background)
    addSubview(emojiView)
    addSubview(countView)
    isAccessibilityElement = true
    accessibilityTraits = .button
    addTarget(self, action: #selector(handleTap), for: .touchUpInside)
    addTarget(self, action: #selector(handlePressDown), for: [.touchDown, .touchDragEnter])
    addTarget(self, action: #selector(handlePressUp), for: [.touchUpInside, .touchUpOutside, .touchCancel, .touchDragExit])
    addInteraction(UIContextMenuInteraction(delegate: self))
  }

  override func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    configurationForMenuAtLocation location: CGPoint
  ) -> UIContextMenuConfiguration? {
    guard let users = model?.users, !users.isEmpty else { return nil }
    // Photos the pill already shows go into the menu as they are, without waiting for a load.
    let shown = avatarViews.compactMapValues(\.displayedImage)
    let scale = traitCollection.displayScale
    return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
      MessageReactionView.reactorsMenu(for: users, shownImages: shown, scale: scale)
    }
  }

  override func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    previewForHighlightingMenuWithConfiguration configuration: UIContextMenuConfiguration
  ) -> UITargetedPreview? {
    capsulePreview()
  }

  override func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    previewForDismissingMenuWithConfiguration configuration: UIContextMenuConfiguration
  ) -> UITargetedPreview? {
    capsulePreview()
  }

  private func capsulePreview() -> UITargetedPreview {
    let parameters = UIPreviewParameters()
    parameters.backgroundColor = background.backgroundColor ?? .secondarySystemFill
    parameters.visiblePath = UIBezierPath(roundedRect: bounds, cornerRadius: bounds.height / 2)
    return UITargetedPreview(view: self, parameters: parameters)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Installs `model`. With `animated`, the caller sets starting states without animation and
  /// then runs `layoutIfNeeded()` inside the row's motion: avatars slide, the count rolls and the
  /// color crossfades on that one curve, and new avatars grow from `appearScale` on it.
  func configure(_ model: Model, animated: Bool = false) {
    guard model != self.model else { return }
    let previous = self.model
    self.model = model
    let animated = animated && previous != nil
    emojiView.setLayout(model.emojiLayout)

    // The number rolls up when it grows and down when it shrinks: the shown number leaves and a
    // fresh view arrives.
    if !animated {
      leavingCountViews.forEach { $0.view.removeFromSuperview() }
      leavingCountViews.removeAll()
    }
    if animated, let previous, Self.showsCount(previous), Self.showsCount(model), previous.count != model.count,
       let oldFrame = Self.countFrame(for: previous), let newFrame = Self.countFrame(for: model)
    {
      let direction: CGFloat = model.count > previous.count ? 1 : -1
      leavingCountViews.append((countView, oldFrame.offsetBy(dx: 0, dy: -direction * Metrics.rollDistance)))
      countView = makeCountView()
      countView.setLayout(model.countLayout ?? .empty)
      countView.textFrame = newFrame.offsetBy(dx: 0, dy: direction * Metrics.rollDistance)
    } else if animated, let previous, Self.showsCount(previous), !Self.showsCount(model),
              let oldFrame = Self.countFrame(for: previous)
    {
      // Faces take the number's place: it fades under them, so the pill is never empty.
      leavingCountViews.append((countView, oldFrame))
      countView = makeCountView()
    } else {
      countView.setLayout(model.countLayout ?? .empty)
      if animated, !Self.showsCount(previous ?? model), let frame = Self.countFrame(for: model) {
        countView.textFrame = frame
        countView.alpha = 0
      }
    }

    // Avatars keep their reactor: leaving ones shrink out where they are, new ones pop in their slot.
    let ids = Set(model.avatars.map(\.user.id))
    for (id, avatar) in avatarViews where !ids.contains(id) {
      avatarViews[id] = nil
      if animated {
        leavingAvatars[id] = avatar
      } else {
        avatar.removeFromSuperview()
      }
    }
    if !animated {
      leavingAvatars.values.forEach { $0.removeFromSuperview() }
      leavingAvatars.removeAll()
    }
    joiningAvatars = []
    for (index, info) in model.avatars.enumerated() {
      let id = info.user.id
      // A reactor who comes back mid-fade keeps their avatar; layout brings it back.
      if let returning = leavingAvatars.removeValue(forKey: id) {
        SpringPop.holdScale(of: returning)
        avatarViews[id] = returning
      }
      if let avatar = avatarViews[id] {
        avatar.configure(with: info, size: Metrics.avatarSize)
        continue
      }
      let avatar = UserAvatarLayerView()
      avatar.isUserInteractionEnabled = false
      addSubview(avatar)
      avatar.configure(with: info, size: Metrics.avatarSize)
      avatar.untransformedFrame = avatarFrame(at: index, of: model)
      // Its insides are laid out here, or the row's motion would grow them from the avatar's corner.
      avatar.layoutIfNeeded()
      if animated {
        // One who was in the number comes out with the opening pill, not ahead of its end.
        if let previous, previous.users.contains(where: { $0.userId == id }) {
          avatar.center.x = min(avatar.center.x, Self.lastAvatarCenter(inWidth: Self.size(for: previous).width))
        }
        avatar.alpha = 0
        avatar.transform = CGAffineTransform(scaleX: Metrics.appearScale, y: Metrics.appearScale)
        joiningAvatars.append(avatar)
      }
      avatarViews[id] = avatar
    }
    // Earlier reactors draw on top, as in the current pill.
    for info in model.avatars.reversed() {
      if let avatar = avatarViews[info.user.id] { bringSubviewToFront(avatar) }
    }

    if animated {
      pendingBackground = model.background
    } else {
      background.backgroundColor = model.background
    }
    accessibilityLabel = "\(model.emoji) \(model.count)"
    accessibilityTraits = model.byCurrentUser ? [.button, .selected] : .button
    setNeedsLayout()
  }

  /// Drops avatars that finished leaving. Interrupted ones keep animating and stay.
  func removeFinishedTransitions() {
    for (id, avatar) in leavingAvatars where avatar.layer.animationKeys()?.isEmpty ?? true {
      avatar.removeFromSuperview()
      leavingAvatars[id] = nil
    }
    leavingCountViews.removeAll { leaving in
      guard leaving.view.layer.animationKeys()?.isEmpty ?? true else { return false }
      leaving.view.removeFromSuperview()
      return true
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    // The background scales while pressed.
    background.untransformedFrame = bounds
    background.layer.cornerRadius = bounds.height / 2
    guard let model else { return }
    let emoji = model.emojiLayout.size
    emojiView.textFrame = CGRect(
      x: Metrics.padding,
      y: (Metrics.height - emoji.height) / 2,
      width: emoji.width,
      height: emoji.height
    )
    for (index, info) in model.avatars.enumerated() {
      guard let avatar = avatarViews[info.user.id] else { continue }
      avatar.untransformedFrame = avatarFrame(at: index, of: model)
      avatar.alpha = 1
      avatar.transform = .identity
    }
    for avatar in leavingAvatars.values {
      // Shrinks inside the closing pill instead of hanging past its end.
      avatar.center.x = min(avatar.center.x, Self.lastAvatarCenter(inWidth: bounds.width))
      avatar.alpha = 0
      avatar.transform = CGAffineTransform(scaleX: Metrics.appearScale, y: Metrics.appearScale)
    }
    if let frame = Self.countFrame(for: model) {
      countView.textFrame = frame
    }
    countView.alpha = Self.showsCount(model) ? 1 : 0
    for leaving in leavingCountViews {
      leaving.view.textFrame = leaving.target
      leaving.view.alpha = 0
    }
    if let pendingBackground {
      background.backgroundColor = pendingBackground
      self.pendingBackground = nil
    }
  }

  /// A number view that has not arrived yet.
  private func makeCountView() -> MessageTextView {
    let view = MessageTextView()
    view.isUserInteractionEnabled = false
    view.alpha = 0
    addSubview(view)
    return view
  }

  private static func showsCount(_ model: Model) -> Bool {
    model.avatars.isEmpty && model.countLayout != nil
  }

  private static func countFrame(for model: Model) -> CGRect? {
    guard let size = model.countLayout?.size else { return nil }
    return CGRect(x: trailingX(for: model), y: (Metrics.height - size.height) / 2, width: size.width, height: size.height)
  }

  private static func trailingX(for model: Model) -> CGFloat {
    Metrics.padding + model.emojiLayout.size.width + Metrics.spacing
  }

  private static func lastAvatarCenter(inWidth width: CGFloat) -> CGFloat {
    width - Metrics.padding - Metrics.avatarSize / 2
  }

  /// Avatars stack from the trailing end, earlier reactors on top.
  private func avatarFrame(at index: Int, of model: Model) -> CGRect {
    CGRect(
      x: Self.trailingX(for: model) + CGFloat(model.avatars.count - 1 - index) * Metrics.avatarStride,
      y: (Metrics.height - Metrics.avatarSize) / 2,
      width: Metrics.avatarSize,
      height: Metrics.avatarSize
    )
  }

  // MARK: Arrival

  enum Arrival {
    /// The first of its emoji on the message.
    case new
    /// Someone joined a reaction that was there.
    case joined
    /// The reader jumped to it.
    case landed
  }

  private static let motionKey = "reaction.motion"

  private static let landingKey = "reaction.landing"
  private var landings = 0

  /// The emoji's middle, where a spark starts.
  var emojiCenter: CGPoint { CGPoint(x: emojiView.frame.midX, y: bounds.midY) }
  var emojiWidth: CGFloat { model?.emojiLayout.size.width ?? 0 }

  /// A new reaction springs open around its emoji and its face follows. A reaction someone joins bumps its emoji and
  /// pops the new face. Call it once the pill has its frame, after the row's own animation is set up.
  /// `landing`: seconds until the emoji itself arrives, tapped in the text. Until then a new pill has none.
  func playArrival(_ arrival: Arrival, landing: TimeInterval? = nil) {
    let faces: [CALayer] = switch arrival {
    case .new: model.map(Self.showsCount) == true ? [countView.layer] : avatarViews.values.map(\.layer)
    case .joined: joiningAvatars.map(\.layer)
    case .landed: []
    }
    joiningAvatars = []
    // The row's animation may still be open, and its curve must not replace the ones of these.
    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    defer { CATransaction.commit() }

    // With Reduce Motion the row applies without motion and calls nothing here; a jump's landing only stays still.
    guard !UIAccessibility.isReduceMotionEnabled else { return }

    if case .new = arrival {
      // The bubble makes room first.
      let side = bounds.width > 0 ? emojiCenter.x / bounds.width : 0.5
      SpringPop.add(to: layer, from: 0.01, side: side, spring: .pill, delay: 0.05, key: Self.motionKey)
      if let landing {
        let wait = CABasicAnimation(keyPath: "opacity")
        wait.fromValue = 0
        wait.toValue = 0
        wait.beginTime = emojiView.layer.convertTime(CACurrentMediaTime(), from: nil)
        wait.duration = landing
        wait.fillMode = .backwards
        emojiView.layer.add(wait, forKey: Self.landingKey)
      } else {
        SpringPop.add(to: emojiView.layer, from: 0.2, spring: .face, delay: 0.08, key: Self.motionKey)
      }
      for face in faces { SpringPop.add(to: face, from: 0.01, spring: .face, delay: 0.14, key: Self.motionKey) }
      return
    }
    for face in faces { SpringPop.add(to: face, from: 0.01, spring: .face, delay: 0.06, key: Self.motionKey) }
    // Its landing bumps the pill.
    guard landing == nil else { return }

    let bump = CAKeyframeAnimation(keyPath: "transform")
    bump.values = [1, 0.82, 1.28, 0.96, 1].map { NSValue(caTransform3D: SpringPop.transform($0, of: emojiView.layer)) }
    bump.keyTimes = [0, 0.18, 0.48, 0.76, 1]
    bump.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    bump.duration = 0.38
    emojiView.layer.add(bump, forKey: Self.motionKey)
  }

  /// The pill takes the hit of an emoji that lands on it in `delay` seconds. Several can be on their way.
  func playLanding(after delay: TimeInterval) {
    landings += 1
    SpringPop.add(
      to: layer, from: 1.12, spring: .pill, delay: delay, waits: true, key: "\(Self.landingKey).\(landings)"
    )
  }

  /// Ends any arrival, for a pill that now shows another message.
  func stopMotion() {
    joiningAvatars = []
    for target in [layer, emojiView.layer, countView.layer] + avatarViews.values.map(\.layer) {
      for key in target.animationKeys() ?? [] where key.hasPrefix(Self.motionKey) || key.hasPrefix(Self.landingKey) {
        target.removeAnimation(forKey: key)
      }
    }
  }

  @objc private func handleTap() {
    guard let model else { return }
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
    onTap?(model.emoji)
  }

  @objc private func handlePressDown() {
    setPressed(true)
  }

  @objc private func handlePressUp() {
    setPressed(false)
  }

  private func setPressed(_ pressed: Bool) {
    guard let model else { return }
    let updates = {
      self.background.transform = pressed ? CGAffineTransform(scaleX: 0.96, y: 0.96) : .identity
      self.background.backgroundColor = pressed ? model.pressedBackground : model.background
    }
    guard !UIAccessibility.isReduceMotionEnabled else {
      UIView.performWithoutAnimation(updates)
      return
    }
    UIView.animate(
      withDuration: pressed ? 0.1 : 0.18,
      delay: 0,
      options: [.allowUserInteraction, .beginFromCurrentState],
      animations: updates
    )
  }
}
