import AppKit
import Auth
import InlineKit

final class MessageReactionsView: NSView {
  override var isFlipped: Bool { true }

  private var chipsByEmoji: [String: ReactionChipButton] = [:]
  private var groupsByEmoji: [String: GroupedReaction] = [:]
  /// Chips no emoji uses right now, hidden in place for the next one (a reused row showing another message).
  private var spareChips: [ReactionChipButton] = []
  private static let spareChipLimit = 8

  private var fullMessage: FullMessage?
  private var currentUserId: Int64? {
    Auth.shared.getCurrentUserId()
  }

  private static let animationDuration: TimeInterval = 0.14
  private static let popScaleIn: CGFloat = 0.96
  private static let popScaleOut: CGFloat = 0.96

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    interactiveHitTest(convert(point, from: superview))
  }

  /// `point` is in this view's coordinates.
  func interactiveHitTest(_ point: NSPoint) -> NSView? {
    guard !isHidden, alphaValue > 0.01 else { return nil }

    for case let chip as ReactionChipButton in subviews.reversed() where !chip.isHidden {
      let pointInChip = chip.convert(point, from: self)
      if let hit = chip.hitTest(pointInChip) {
        return hit
      }
    }

    return nil
  }

  func update(
    fullMessage: FullMessage,
    groups: [GroupedReaction],
    layoutItems: [String: MessageSizeCalculator.LayoutPlan],
    forceIncomingStyle: Bool = false,
    transparentOutgoingStyle: Bool = false,
    neutralStyle: Bool = false,
    animate: Bool = true
  ) {
    self.fullMessage = fullMessage
    groupsByEmoji = Dictionary(uniqueKeysWithValues: groups.map { ($0.emoji, $0) })

    let newEmojis = Set(groupsByEmoji.keys)
    let oldEmojis = Set(chipsByEmoji.keys)

    let removed = oldEmojis.subtracting(newEmojis)
    for emoji in removed {
      guard let chip = chipsByEmoji[emoji] else { continue }
      chipsByEmoji[emoji] = nil
      if animate {
        animateRemove(chip)
      } else {
        park(chip)
      }
    }

    let orderedEmojis = layoutItems
      .filter { groupsByEmoji[$0.key] != nil }
      .sorted { lhs, rhs in
        if lhs.value.spacing.top != rhs.value.spacing.top { return lhs.value.spacing.top < rhs.value.spacing.top }
        if lhs.value.spacing.left != rhs.value.spacing.left { return lhs.value.spacing.left < rhs.value.spacing.left }
        return lhs.key < rhs.key
      }
      .map(\.key)

    for emoji in orderedEmojis {
      guard let group = groupsByEmoji[emoji] else { continue }
      guard let plan = layoutItems[emoji] else { continue }

      let targetFrame = CGRect(
        x: plan.spacing.left,
        y: plan.spacing.top,
        width: plan.size.width,
        height: plan.size.height
      )

      if let chip = chipsByEmoji[emoji] {
        configure(
          chip: chip,
          group: group,
          fullMessage: fullMessage,
          forceIncomingStyle: forceIncomingStyle,
          transparentOutgoingStyle: transparentOutgoingStyle,
          neutralStyle: neutralStyle
        )

        if chip.frame != targetFrame {
          if animate {
            NSAnimationContext.runAnimationGroup { context in
              context.duration = Self.animationDuration
              context.timingFunction = CAMediaTimingFunction(name: .easeOut)
              chip.animator().frame = targetFrame
            }
          } else {
            chip.frame = targetFrame
          }
        }
      } else {
        let chip = takeSpareChip(emoji: emoji) ?? makeChip(emoji: emoji)
        chip.frame = targetFrame
        configure(
          chip: chip,
          group: group,
          fullMessage: fullMessage,
          forceIncomingStyle: forceIncomingStyle,
          transparentOutgoingStyle: transparentOutgoingStyle,
          neutralStyle: neutralStyle
        )
        if chip.superview !== self { addSubview(chip) }
        chipsByEmoji[emoji] = chip
        if animate {
          animateInsert(chip)
        }
      }
    }
  }

  private func makeChip(emoji: String) -> ReactionChipButton {
    let chip = ReactionChipButton(emoji: emoji)
    chip.target = self
    chip.action = #selector(handleChipClick(_:))
    chip.wantsLayer = true
    chip.alphaValue = 1.0

    chip.contextMenuProvider = { [weak self, weak chip] in
      guard let chip else { return nil }
      return self?.menu(forEmoji: chip.emoji)
    }

    return chip
  }

  private func park(_ chip: ReactionChipButton) {
    guard spareChips.count < Self.spareChipLimit else {
      chip.removeFromSuperview()
      return
    }
    chip.isHidden = true
    spareChips.append(chip)
  }

  private func takeSpareChip(emoji: String) -> ReactionChipButton? {
    guard let chip = spareChips.popLast() else { return nil }
    chip.setEmoji(emoji)
    chip.isHidden = false
    return chip
  }

  private func configure(
    chip: ReactionChipButton,
    group: GroupedReaction,
    fullMessage: FullMessage,
    forceIncomingStyle: Bool,
    transparentOutgoingStyle: Bool,
    neutralStyle: Bool
  ) {
    chip.isOutgoing = fullMessage.message.out == true
    chip.currentUserId = currentUserId
    chip.forceIncomingStyle = forceIncomingStyle
    chip.neutralStyle = neutralStyle
    if transparentOutgoingStyle {
      chip.backgroundOverride = ReactionChipButton.transparentOutgoingBackgrounds
      chip.foregroundOverride = ReactionChipButton.transparentOutgoingForeground
    } else {
      chip.backgroundOverride = nil
      chip.foregroundOverride = nil
    }
    chip.group = group
  }

  @objc private func handleChipClick(_ sender: ReactionChipButton) {
    guard let fullMessage else { return }
    guard let currentUserId else { return }
    guard let group = groupsByEmoji[sender.emoji] else { return }

    let weReacted = group.reactions.contains { $0.reaction.userId == currentUserId }

    if weReacted {
      Task(priority: .userInitiated) { @MainActor in
        try await Api.realtime.send(.deleteReaction(
          emoji: sender.emoji,
          message: fullMessage.message
        ))
      }
    } else {
      Task(priority: .userInitiated) { @MainActor in
        try await Api.realtime.send(.addReaction(
          emoji: sender.emoji,
          message: fullMessage.message
        ))
      }
    }
  }

  private func menu(forEmoji emoji: String) -> NSMenu? {
    guard let group = groupsByEmoji[emoji] else { return nil }

    let menu = NSMenu()

    let reactions = group.reactions.sorted { $0.reaction.date > $1.reaction.date }
    for reaction in reactions {
      let name: String = if let currentUserId, reaction.reaction.userId == currentUserId {
        "You"
      } else if let user = reaction.userInfo?.user {
        user.displayName
      } else {
        ObjectCache.shared.getUser(id: reaction.reaction.userId)?.user.displayName ?? "Unknown"
      }

      let when = timestampString(for: reaction.reaction.date)
      let item = NSMenuItem(title: "\(name)\t\(when)", action: nil, keyEquivalent: "")
      let userInfo = reaction.userInfo ?? ObjectCache.shared.getUser(id: reaction.reaction.userId)
      if let userInfo {
        item.image = MenuIcon.image(for: userInfo)
      }
      menu.addItem(item)
    }

    return menu
  }

  private func timestampString(for date: Date) -> String {
    "\(Self.menuDateFormatter.string(from: date)), \(Self.menuTimeFormatter.string(from: date))"
  }

  private static let menuDateFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = .autoupdatingCurrent
    formatter.dateStyle = .medium
    formatter.timeStyle = .none
    formatter.doesRelativeDateFormatting = true
    return formatter
  }()

  private static let menuTimeFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = .autoupdatingCurrent
    formatter.dateStyle = .none
    formatter.timeStyle = .short
    return formatter
  }()

  private func animateInsert(_ chip: ReactionChipButton) {
    chip.alphaValue = 0
    setScale(Self.popScaleIn, for: chip)

    NSAnimationContext.runAnimationGroup { context in
      context.duration = Self.animationDuration
      context.timingFunction = CAMediaTimingFunction(name: .easeOut)
      chip.animator().alphaValue = 1
    }

    animateScale(from: Self.popScaleIn, to: 1.0, for: chip, duration: Self.animationDuration)
  }

  private func animateRemove(_ chip: ReactionChipButton) {
    NSAnimationContext.runAnimationGroup { context in
      context.duration = Self.animationDuration
      context.timingFunction = CAMediaTimingFunction(name: .easeIn)
      chip.animator().alphaValue = 0
    } completionHandler: { [weak chip] in
      chip?.removeFromSuperview()
    }

    animateScale(from: 1.0, to: Self.popScaleOut, for: chip, duration: Self.animationDuration)
  }

  private func setScale(_ scale: CGFloat, for view: NSView) {
    guard let layer = view.layer else { return }
    layer.transform = CATransform3DMakeScale(scale, scale, 1)
  }

  private func animateScale(from: CGFloat, to: CGFloat, for view: NSView, duration: TimeInterval) {
    guard let layer = view.layer else { return }
    let fromTransform = CATransform3DMakeScale(from, from, 1)
    let toTransform = CATransform3DMakeScale(to, to, 1)
    layer.transform = toTransform

    let anim = CABasicAnimation(keyPath: "transform")
    anim.fromValue = fromTransform
    anim.toValue = toTransform
    anim.duration = duration
    anim.timingFunction = CAMediaTimingFunction(name: .easeOut)
    layer.add(anim, forKey: "transform")
  }
}
