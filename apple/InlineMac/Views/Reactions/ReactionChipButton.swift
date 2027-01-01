import AppKit
import Combine
import InlineKit
import TimelineAppKit
import TimelineCore

final class ReactionChipButton: NSButton {
  private(set) var emoji: String

  var group: GroupedReaction? {
    didSet {
      if oldValue != group {
        updateContent()
      }
    }
  }

  var isOutgoing: Bool = false {
    didSet { updateColors() }
  }

  var forceIncomingStyle: Bool = false {
    didSet { updateColors() }
  }

  var neutralStyle: Bool = false {
    didSet { updateColors() }
  }

  var backgroundOverride: (primary: NSColor, secondary: NSColor)? {
    didSet { updateColors() }
  }

  var foregroundOverride: NSColor? {
    didSet { updateColors() }
  }

  var currentUserId: Int64? {
    didSet { updateColors() }
  }

  var contextMenuProvider: (() -> NSMenu?)?

  private struct Face {
    var userId: Int64
    let view: UserAvatarView
  }

  private var faces: [Face] = []
  private var isPressed = false

  private let emojiLabel: NSTextField = {
    let label = NSTextField(labelWithString: "")
    label.translatesAutoresizingMaskIntoConstraints = true
    label.isEditable = false
    label.isBordered = false
    label.backgroundColor = .clear
    label.font = .systemFont(ofSize: ReactionChipMetrics.emojiFontSize)
    label.lineBreakMode = .byClipping
    return label
  }()

  private var countLabel = ReactionChipButton.makeCountLabel()

  private static func makeCountLabel() -> NSTextField {
    let label = NSTextField(labelWithString: "")
    label.translatesAutoresizingMaskIntoConstraints = true
    label.isEditable = false
    label.isBordered = false
    label.backgroundColor = .clear
    label.font = .systemFont(ofSize: ReactionChipMetrics.textFontSize)
    label.lineBreakMode = .byClipping
    label.alignment = .center
    // Its own layer from the start: a number moves before AppKit would make one.
    label.wantsLayer = true
    label.isHidden = true
    return label
  }

  static let transparentOutgoingBackgrounds: (primary: NSColor, secondary: NSColor) = {
    let primary = NSColor(name: "transparentOutgoingReactionPrimary") { appearance in
      appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        ? NSColor(calibratedRed: 39 / 255, green: 38 / 255, blue: 46 / 255, alpha: 1.0)
        : NSColor(calibratedRed: 205 / 255, green: 208 / 255, blue: 208 / 255, alpha: 1.0)
    }
    let secondary = NSColor(name: "transparentOutgoingReactionSecondary") { appearance in
      appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        ? NSColor(calibratedRed: 49 / 255, green: 48 / 255, blue: 57 / 255, alpha: 1.0)
        : NSColor(calibratedRed: 215 / 255, green: 218 / 255, blue: 218 / 255, alpha: 1.0)
    }
    return (primary: primary, secondary: secondary)
  }()
  static let transparentOutgoingForeground: NSColor = .labelColor

  init(emoji: String) {
    self.emoji = emoji
    super.init(frame: .zero)

    wantsLayer = true
    layer?.masksToBounds = true

    isBordered = false
    title = ""
    setButtonType(.momentaryChange)
    focusRingType = .none

    // Its own layer from the start: a new reaction springs open before AppKit would make it.
    emojiLabel.wantsLayer = true
    addSubview(emojiLabel)
    addSubview(countLabel)

    emojiLabel.stringValue = emoji
    updateContent()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Shows another emoji: a reactions view hands a chip it no longer needs to the next emoji instead of building one.
  func setEmoji(_ next: String) {
    guard next != emoji else { return }
    emoji = next
    emojiLabel.stringValue = next
    needsLayout = true
  }

  override func layout() {
    super.layout()

    layer?.cornerRadius = bounds.height / 2

    emojiLabel.sizeToFit()
    let emojiSize = emojiLabel.intrinsicContentSize
    let emojiY = floor((bounds.height - emojiSize.height) / 2)
    emojiLabel.frame = CGRect(
      x: ReactionChipMetrics.padding,
      y: emojiY,
      width: ceil(emojiSize.width),
      height: ceil(emojiSize.height)
    )

    if countLabel.isHidden {
      let x = ReactionChipMetrics.padding + ceil(emojiSize.width) + ReactionChipMetrics.spacing

      for (index, face) in faces.enumerated() {
        let avatarX = x + CGFloat(index) * (ReactionChipMetrics.avatarSize - ReactionChipMetrics.avatarOverlap)
        let avatarY = floor((bounds.height - ReactionChipMetrics.avatarSize) / 2)
        face.view.frame = CGRect(
          x: avatarX,
          y: avatarY,
          width: ReactionChipMetrics.avatarSize,
          height: ReactionChipMetrics.avatarSize
        )
      }
    } else {
      countLabel.sizeToFit()
      let countSize = countLabel.intrinsicContentSize
      let count = group?.reactions.count ?? Int(countLabel.stringValue) ?? 0
      let countWidth = max(ceil(countSize.width), ReactionChipMetrics.countWidth(for: count))
      let countY = floor((bounds.height - countSize.height) / 2)
      let countX = ReactionChipMetrics.padding + ceil(emojiSize.width) + ReactionChipMetrics.countSpacing
      countLabel.frame = CGRect(
        x: countX,
        y: countY,
        width: countWidth,
        height: ceil(countSize.height)
      )
    }
  }

  override func menu(for event: NSEvent) -> NSMenu? {
    contextMenuProvider?() ?? super.menu(for: event)
  }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
    true
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    bounds.contains(point) ? self : nil
  }

  override func highlight(_ flag: Bool) {
    super.highlight(flag)
    setPressed(flag)
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window == nil {
      setPressed(false)
    } else {
      layer?.rasterizationScale = window?.backingScaleFactor ?? 2.0
    }
  }

  override func mouseDown(with event: NSEvent) {
    guard event.type == .leftMouseDown else {
      super.mouseDown(with: event)
      return
    }

    setPressed(true)
    guard let window else {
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
        setPressed(isInside)
      case .leftMouseUp:
        setPressed(false)
        if isInside {
          sendAction(action, to: target)
        }
        return
      default:
        break
      }
    }

    setPressed(false)
  }

  private var weReacted: Bool {
    guard let group, let currentUserId else { return false }
    return group.reactions.contains { $0.reaction.userId == currentUserId }
  }

  // MARK: Motion

  enum Arrival {
    /// The first of its emoji on the message.
    case new
    /// These people joined a reaction that was there.
    case joined(Set<Int64>)
    /// The reader jumped to it.
    case landed
  }

  private static let motionKey = "reaction.motion"
  private static let landingKey = "reaction.landing"
  private var landings = 0
  /// Changes when the chip goes to another message, which ends the landings still on their way.
  private var landingGeneration = 0

  /// The emoji's middle, where a spark starts.
  var emojiCenter: CGPoint { CGPoint(x: emojiLabel.frame.midX, y: bounds.midY) }
  var emojiWidth: CGFloat { emojiLabel.attributedStringValue.size().width }

  /// On a bubble in the accent color, where an emoji's own colors are hard to see.
  var sitsOnOutgoingBubble: Bool {
    isOutgoing && !forceIncomingStyle && !neutralStyle && backgroundOverride == nil
  }

  /// A new reaction springs open around its emoji and its face follows. A reaction someone joins bumps its emoji and
  /// pops only what changed.
  /// `landing`: seconds until the emoji itself arrives, clicked in the text. Until then a new chip has none.
  func playArrival(_ arrival: Arrival, reduceMotion: Bool, landing: TimeInterval? = nil) {
    guard let layer, let emojiLayer = emojiLabel.layer else { return }
    let number = [countLabel.isHidden ? nil : countLabel.layer].compactMap(\.self)
    let changed: [CALayer] = switch arrival {
    case .new: number + faces.compactMap(\.view.layer)
    // A number rolls by itself (`move`), unless Reduce Motion keeps it still.
    case let .joined(users):
      (reduceMotion ? number : []) + faces.filter { users.contains($0.userId) }.compactMap(\.view.layer)
    case .landed: []
    }

    guard !reduceMotion else {
      let targets: [CALayer] = if case .new = arrival { [layer] } else { changed }
      for target in targets {
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.duration = 0.16
        target.add(fade, forKey: Self.motionKey)
      }
      return
    }

    if case .new = arrival {
      // The bubble makes room first.
      let side = bounds.width > 0 ? emojiCenter.x / bounds.width : 0.5
      SpringPop.add(to: layer, from: 0.01, side: side, spring: .pill, delay: 0.05, key: Self.motionKey)
      if let landing {
        let wait = CABasicAnimation(keyPath: "opacity")
        wait.fromValue = 0
        wait.toValue = 0
        wait.beginTime = emojiLayer.convertTime(CACurrentMediaTime(), from: nil)
        wait.duration = landing
        wait.fillMode = .backwards
        emojiLayer.add(wait, forKey: Self.landingKey)
      } else {
        SpringPop.add(to: emojiLayer, from: 0.2, spring: .face, delay: 0.08, key: Self.motionKey)
      }
      for target in changed { SpringPop.add(to: target, from: 0.01, spring: .face, delay: 0.14, key: Self.motionKey) }
      return
    }
    for target in changed { SpringPop.add(to: target, from: 0.01, spring: .face, delay: 0.06, key: Self.motionKey) }
    // Its landing bumps the chip.
    guard landing == nil else { return }

    let bump = CAKeyframeAnimation(keyPath: "transform")
    bump.values = [1, 0.82, 1.28, 0.96, 1].map { NSValue(caTransform3D: SpringPop.transform($0, of: emojiLayer)) }
    bump.keyTimes = [0, 0.18, 0.48, 0.76, 1]
    bump.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    bump.duration = 0.38
    emojiLayer.add(bump, forKey: Self.motionKey)
  }

  /// The chip takes the hit of an emoji that lands on it in `delay` seconds. Several can be on their way.
  func playLanding(after delay: TimeInterval) {
    landings += 1
    let key = "\(Self.landingKey).\(landings)", generation = landingGeneration
    let landing = CACurrentMediaTime() + delay
    // Close to it: AppKit still moves the anchor of a chip that just joined the window.
    DispatchQueue.main.asyncAfter(deadline: .now() + max(0, delay - 0.05)) { [weak self] in
      guard let self, let layer, landingGeneration == generation else { return }
      SpringPop.add(
        to: layer, from: 1.12, spring: .pill, delay: max(0, landing - CACurrentMediaTime()), waits: true, key: key
      )
    }
  }

  /// Ends all motion, for a chip that now shows another message.
  func stopMotion() {
    landingGeneration += 1
    for target in [layer, emojiLabel.layer, countLabel.layer] + faces.map(\.view.layer) {
      target?.removeAllAnimations()
    }
    leavingParts.forEach { $0.removeFromSuperview() }
    leavingParts = []
  }

  /// The row's own motion, so the pill and the bubble around it move as one.
  private static let timing = TimelineTiming.standard
  /// How far the old and new number travel when it rolls.
  private static let rollDistance: CGFloat = 10
  /// A leaving pill or face shrinks to this scale, and a face that takes a number's place grows from it.
  private static let awayScale: CGFloat = 0.01
  private static let fadeDuration: CFTimeInterval = 0.2

  /// Faces and numbers on their way out. Layout leaves them alone.
  private var leavingParts: [NSView] = []
  /// While a change moves the chip, faces stay with their reactors instead of being reused by position.
  private var isMoving = false

  /// Applies `changes` and takes `target`, moving there from what is on screen: the width, faces and fill change with
  /// the row, the number rolls, and what leaves shrinks inside the closing pill. New faces pop in `playArrival`.
  func move(to target: CGRect, changes: () -> Void) {
    layoutSubtreeIfNeeded()
    let oldFrame = frame, oldUsers = Set(group?.reactions.map(\.reaction.userId) ?? [])
    let oldFaces = Dictionary(faces.map { ($0.userId, $0.view.frame) }, uniquingKeysWith: { first, _ in first })
    let oldNumber = countLabel, oldCount = countLabel.isHidden ? nil : Int(countLabel.stringValue)
    let oldFill = layer?.presentation()?.backgroundColor ?? layer?.backgroundColor

    isMoving = true
    changes()
    isMoving = false
    // The row may be animating its layout around the chip; its own motion is added below.
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0
      context.allowsImplicitAnimation = false
      frame = target
      layoutSubtreeIfNeeded()
    }

    // An open animation's curve would replace the ones used here.
    CATransaction.begin()
    CATransaction.setAnimationTimingFunction(nil)
    defer { CATransaction.commit() }

    track(self, from: oldFrame)
    if let layer, let oldFill, let fill = layer.backgroundColor, oldFill != fill {
      let fade = CABasicAnimation(keyPath: "backgroundColor")
      fade.fromValue = oldFill
      // Otherwise the new color can show for a frame before the fade starts.
      fade.fillMode = .backwards
      fade.duration = Self.fadeDuration
      fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      layer.add(fade, forKey: "reaction.fill")
    }

    for face in faces {
      if let old = oldFaces[face.userId] {
        track(face.view, from: old)
        continue
      }
      guard let layer = face.view.layer else { continue }
      layer.addTrack(Self.timing, keyPath: "opacity", from: -1)
      guard oldUsers.contains(face.userId) else { continue }
      // One who was in the number comes out with the opening pill, not ahead of its end.
      SpringPop.add(to: layer, from: Self.awayScale, spring: .settle, key: Self.motionKey)
      track(face.view, from: Self.inside(oldFrame.width, face.view.frame))
    }
    for case let face as UserAvatarView in leavingParts where face.layer?.animation(forKey: Self.leavingKey) == nil {
      // Shrinks inside the closing pill instead of hanging past its end.
      let old = face.frame
      face.frame = Self.inside(bounds.width, old)
      track(face, from: old)
      takeOut(face)
    }

    // The number rolls up when it grows and down when it shrinks. Where faces take its place, or it theirs, it fades.
    let count = countLabel.isHidden ? nil : Int(countLabel.stringValue)
    guard count != oldCount else { return }
    let roll: CGFloat = if let count, let oldCount { count > oldCount ? Self.rollDistance : -Self.rollDistance } else { 0 }
    if count != nil, let layer = countLabel.layer {
      layer.addTrack(Self.timing, keyPath: "position.y", from: roll)
      layer.addTrack(Self.timing, keyPath: "opacity", from: -1)
    }
    if oldCount != nil {
      if let layer = oldNumber.layer {
        // Its layer travels, not its frame: AppKit would redraw it without what is past the pill's edge.
        layer.transform = CATransform3DMakeTranslation(0, -roll, 0)
        layer.addTrack(Self.timing, keyPath: "position.y", from: roll)
      }
      takeOut(oldNumber, shrinks: false)
    }
  }

  /// Where a face stands so that it does not reach past the end of a pill `width` wide.
  private static func inside(_ width: CGFloat, _ face: CGRect) -> CGRect {
    CGRect(
      x: min(face.minX, width - ReactionChipMetrics.padding - face.width),
      y: face.minY, width: face.width, height: face.height
    )
  }

  /// Moves `view` from `old` to the frame it has now, on top of any motion it is still in.
  private func track(_ view: NSView, from old: CGRect) {
    guard let layer = view.layer else { return }
    let new = view.frame, anchor = layer.anchorPoint
    layer.addTrack(
      Self.timing, keyPath: "position.x", from: old.minX - new.minX + (old.width - new.width) * anchor.x
    )
    layer.addTrack(
      Self.timing, keyPath: "position.y", from: old.minY - new.minY + (old.height - new.height) * anchor.y
    )
    layer.addTrack(Self.timing, keyPath: "bounds.size.width", from: old.width - new.width)
  }

  private func takeOut(_ part: NSView, shrinks: Bool = true) {
    Self.playLeaving(part, shrinks: shrinks) { [weak self] part in
      self?.leavingParts.removeAll { $0 === part }
    }
  }

  private static let leavingKey = "reaction.leaving"

  /// Fades and shrinks `view` where it stands, then takes it out of its superview.
  static func playLeaving(_ view: NSView, shrinks: Bool = true, completion: ((NSView) -> Void)? = nil) {
    guard let layer = view.layer, view.window != nil else {
      view.removeFromSuperview()
      completion?(view)
      return
    }
    let shown = layer.presentation() ?? layer
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = shown.opacity
    fade.toValue = 0
    let shrink = CABasicAnimation(keyPath: "transform")
    shrink.fromValue = NSValue(caTransform3D: shown.transform)
    shrink.toValue = NSValue(caTransform3D: SpringPop.transform(awayScale, of: layer))
    for animation in [fade, shrink] { animation.fillMode = .both }

    CATransaction.begin()
    CATransaction.setCompletionBlock { [weak view] in
      guard let view else { return }
      view.removeFromSuperview()
      completion?(view)
    }
    let leaving = CAAnimationGroup()
    leaving.animations = shrinks ? [fade, shrink] : [fade]
    leaving.duration = fadeDuration
    leaving.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    leaving.fillMode = .both
    leaving.isRemovedOnCompletion = false
    // A pop it was still in would hold its scale.
    layer.removeAnimation(forKey: motionKey)
    layer.add(leaving, forKey: leavingKey)
    CATransaction.commit()
  }

  private func setPressed(_ pressed: Bool) {
    guard isPressed != pressed else { return }
    isPressed = pressed
    PressScaleAnimator.setPressed(pressed, on: self, movesAnchor: false)
  }

  private func updateContent() {
    awaitedUsers.removeAll()
    defer { observeAwaitedUsers() }
    guard let group else {
      toolTip = nil
      return
    }

    toolTip = group.reactions.compactMap { reaction in
      if let currentUserId, reaction.reaction.userId == currentUserId {
        return "You"
      }

      return userInfo(for: reaction)?.user.displayName
    }.joined(separator: ", ")

    let shouldShowAvatars = ReactionChipMetrics.showsAvatars(for: group.reactions.count)
    rebuildContent(shouldShowAvatars: shouldShowAvatars, group: group)
    updateColors()
    needsLayout = true
  }

  /// Users this chip is showing a placeholder for. When one loads, the chip rebuilds.
  private var awaitedUsers: Set<ObjectID> = []
  private var awaitedUsersSubscription: AnyCancellable?

  /// Reactions normally carry their user. When one does not, this answers from
  /// memory and records the user as awaited rather than reading here.
  private func userInfo(for reaction: FullReaction) -> UserInfo? {
    if let userInfo = reaction.userInfo { return userInfo }
    let userId = reaction.reaction.userId
    if let cached = ObjectCache.shared.getCachedUser(id: userId) { return cached }
    awaitedUsers.insert(.user(userId))
    return nil
  }

  private func observeAwaitedUsers() {
    awaitedUsersSubscription = nil
    guard !awaitedUsers.isEmpty else { return }
    ObjectCache.shared.warm(Array(awaitedUsers))
    awaitedUsersSubscription = ObjectCache.shared.changes
      .filter { [awaitedUsers] in !$0.isDisjoint(with: awaitedUsers) }
      .sink { [weak self] _ in self?.updateContent() }
  }

  private func rebuildContent(shouldShowAvatars: Bool, group: GroupedReaction) {
    showNumber(shouldShowAvatars ? nil : group.reactions.count)

    // Avatar views stay by position and take the next reactor, or stay with their reactor while the chip moves.
    // Later ones stack above earlier ones.
    let reactions = shouldShowAvatars ? group.reactions.prefix(ReactionChipMetrics.maxAvatars) : []
    var kept = faces
    faces = []
    for fullReaction in reactions {
      let userId = fullReaction.reaction.userId
      let reactor = userInfo(for: fullReaction) ?? .deleted
      if let index = isMoving ? kept.firstIndex(where: { $0.userId == userId }) : kept.indices.first {
        var face = kept.remove(at: index)
        face.userId = userId
        face.view.update(userInfo: reactor, size: ReactionChipMetrics.avatarSize)
        faces.append(face)
        continue
      }
      let avatarView = UserAvatarView(userInfo: reactor, size: ReactionChipMetrics.avatarSize)
      avatarView.translatesAutoresizingMaskIntoConstraints = true
      avatarView.acceptsMouseInteraction = false
      addSubview(avatarView, positioned: .above, relativeTo: faces.last?.view ?? countLabel)
      faces.append(Face(userId: userId, view: avatarView))
    }
    if isMoving {
      leavingParts += kept.map(\.view)
    } else {
      kept.forEach { $0.view.removeFromSuperview() }
    }
  }

  /// Shows `count` as a number, or none. While the chip moves, another number gets a label of its own, so the old one
  /// can leave.
  private func showNumber(_ count: Int?) {
    let text = count.map(String.init)
    if isMoving, !countLabel.isHidden, countLabel.stringValue != text {
      leavingParts.append(countLabel)
      let next = Self.makeCountLabel()
      addSubview(next, positioned: .above, relativeTo: countLabel)
      countLabel = next
    }
    countLabel.isHidden = text == nil
    if let text { countLabel.stringValue = text }
  }

  private func updateColors() {
    let background = backgroundColor.resolvedColor(with: effectiveAppearance)
    layer?.backgroundColor = background.cgColor
    countLabel.textColor = foregroundColor
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateColors()
  }

  private var backgroundColor: NSColor {
    if let override = backgroundOverride {
      return weReacted ? override.primary : override.secondary
    }
    if neutralStyle {
      let base = Theme.accentColor
      return base.withAlphaComponent(weReacted ? 1.0 : 0.12)
    }
    if forceIncomingStyle {
      let base = Theme.accentColor
      return base.withAlphaComponent(weReacted ? 1.0 : 0.2)
    }
    let base: NSColor = isOutgoing ? .white : Theme.accentColor

    return base.withAlphaComponent(weReacted ? 1.0 : 0.2)
  }

  private var foregroundColor: NSColor {
    if let override = foregroundOverride {
      return override
    }
    if neutralStyle {
      return weReacted ? .white : Theme.accentColor
    }
    if forceIncomingStyle {
      return weReacted ? .white : Theme.accentColor
    }

    if isOutgoing {
      return weReacted ? Theme.accentColor : .white
    }

    return weReacted ? .white : Theme.accentColor
  }
}

extension ReactionChipButton: AppThemeRefreshable {
  func refreshAppTheme() {
    updateColors()
  }
}
