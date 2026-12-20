import AppKit
import Combine
import InlineKit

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

  private var avatarViews: [UserAvatarView] = []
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

  private let countLabel: NSTextField = {
    let label = NSTextField(labelWithString: "")
    label.translatesAutoresizingMaskIntoConstraints = true
    label.isEditable = false
    label.isBordered = false
    label.backgroundColor = .clear
    label.font = .systemFont(ofSize: ReactionChipMetrics.textFontSize)
    label.lineBreakMode = .byClipping
    label.alignment = .center
    return label
  }()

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
    PressScaleAnimator.prepare(self)

    isBordered = false
    title = ""
    setButtonType(.momentaryChange)
    focusRingType = .none

    // Their own layers from the start: a new reaction springs open before AppKit would make them.
    emojiLabel.wantsLayer = true
    countLabel.wantsLayer = true
    addSubview(emojiLabel)
    addSubview(countLabel)

    emojiLabel.stringValue = emoji
    countLabel.isHidden = true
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

      for (index, avatarView) in avatarViews.enumerated() {
        let avatarX = x + CGFloat(index) * (ReactionChipMetrics.avatarSize - ReactionChipMetrics.avatarOverlap)
        let avatarY = floor((bounds.height - ReactionChipMetrics.avatarSize) / 2)
        avatarView.frame = CGRect(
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
      PressScaleAnimator.prepare(self)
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

  /// The emoji's middle, where a spark starts.
  var emojiCenter: CGPoint { CGPoint(x: emojiLabel.frame.midX, y: bounds.midY) }

  /// On a bubble in the accent color, where an emoji's own colors are hard to see.
  var sitsOnOutgoingBubble: Bool {
    isOutgoing && !forceIncomingStyle && !neutralStyle && backgroundOverride == nil
  }

  /// A new reaction springs open around its emoji and its face follows. A reaction someone joins bumps its emoji and
  /// pops only what changed.
  func playArrival(_ arrival: Arrival, reduceMotion: Bool) {
    guard let layer, let emojiLayer = emojiLabel.layer else { return }
    let changed: [CALayer] = switch arrival {
    case .new: countLabel.isHidden ? avatarViews.compactMap(\.layer) : [countLabel.layer].compactMap(\.self)
    case let .joined(users): changedLayers(users)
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
      SpringPop.add(to: emojiLayer, from: 0.2, spring: .face, delay: 0.08, key: Self.motionKey)
      for target in changed { SpringPop.add(to: target, from: 0.01, spring: .face, delay: 0.14, key: Self.motionKey) }
      return
    }

    let bump = CAKeyframeAnimation(keyPath: "transform")
    bump.values = [1, 0.82, 1.28, 0.96, 1].map { NSValue(caTransform3D: SpringPop.transform($0, of: emojiLayer)) }
    bump.keyTimes = [0, 0.18, 0.48, 0.76, 1]
    bump.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    bump.duration = 0.38
    emojiLayer.add(bump, forKey: Self.motionKey)
    for target in changed { SpringPop.add(to: target, from: 0.01, spring: .face, delay: 0.06, key: Self.motionKey) }
  }

  func stopMotion() {
    for target in [layer, emojiLabel.layer, countLabel.layer] + avatarViews.map(\.layer) {
      target?.removeAnimation(forKey: Self.motionKey)
    }
  }

  private func changedLayers(_ users: Set<Int64>) -> [CALayer] {
    guard countLabel.isHidden else { return [countLabel.layer].compactMap(\.self) }
    return zip(group?.reactions ?? [], avatarViews).compactMap { reaction, avatar in
      users.contains(reaction.reaction.userId) ? avatar.layer : nil
    }
  }

  private func setPressed(_ pressed: Bool) {
    guard isPressed != pressed else { return }
    isPressed = pressed
    PressScaleAnimator.setPressed(pressed, on: self)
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
    guard shouldShowAvatars else {
      avatarViews.forEach { $0.removeFromSuperview() }
      avatarViews.removeAll()
      countLabel.isHidden = false
      countLabel.stringValue = "\(group.reactions.count)"
      return
    }

    countLabel.isHidden = true
    // Avatar views stay by position and take the next reactor; later ones stack above earlier ones.
    let reactions = group.reactions.prefix(ReactionChipMetrics.maxAvatars)
    for (index, fullReaction) in reactions.enumerated() {
      let reactor = userInfo(for: fullReaction) ?? .deleted
      if index < avatarViews.count {
        avatarViews[index].update(userInfo: reactor, size: ReactionChipMetrics.avatarSize)
        continue
      }
      let avatarView = UserAvatarView(userInfo: reactor, size: ReactionChipMetrics.avatarSize)
      avatarView.translatesAutoresizingMaskIntoConstraints = true
      avatarView.acceptsMouseInteraction = false
      addSubview(avatarView)
      avatarViews.append(avatarView)
    }
    while avatarViews.count > reactions.count {
      avatarViews.removeLast().removeFromSuperview()
    }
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
