import InlineKit
import InlineMessageLayout
import InlineTheme
import InlineUI
import TimelineUIKit
import UIKit

/// The next message view. It applies a planned `MessageLayout`: every child gets the frame the
/// planner chose, inside one animation, and the view never measures itself or touches its list.
///
/// Children are retained by node identity, so an edit, reaction or status change updates the
/// same views in place.
final class MessageView: UIView, UIGestureRecognizerDelegate {
  private(set) var content: MessageViewContent?
  private(set) var layout: MessageLayout?

  /// Everything drawn inside the bubble, in a container exactly the bubble's size. The context
  /// menu lifts, hides and restores it as a unit, like the current view's bubble; the name and
  /// avatar stay outside. Children use coordinates relative to it.
  let bubbleContentView = UIView()
  let bubbleView = MessageBubbleNodeView()
  let textView = MessageTextView()
  let nameView = MessageTextView()
  let timeView = MessageTimeView()
  private(set) var reactionViews: [String: MessageReactionPillView] = [:]
  /// Reactions fading out; reused if the same reaction comes back before they finish.
  private var leavingReactionViews: [String: MessageReactionPillView] = [:]
  /// Forward header, reply, media, file or voice, by block id.
  private(set) var blockViews: [String: MessageBlockHostView] = [:]
  private(set) var acknowledgementView: MessageAcknowledgementView?
  private var uploadProgressView: PhotoUploadProgressView?
  private(set) var avatarView: UserAvatarLayerView?
  private lazy var textTap = UITapGestureRecognizer(target: self, action: #selector(handleTextTap(_:)))
  private lazy var bubbleDoubleTap: UITapGestureRecognizer = {
    let gesture = UITapGestureRecognizer(target: self, action: #selector(handleBubbleDoubleTap(_:)))
    gesture.numberOfTapsRequired = 2
    return gesture
  }()
  /// Adds an emoji tapped in the text as a reaction. It is done at the first tap, so a double tap there is two of them.
  private(set) lazy var emojiTap = MessageEmojiTap(view: self)
  private lazy var linkLongPress = UILongPressGestureRecognizer(target: self, action: #selector(handleLinkLongPress(_:)))

  var spaceId: Int64?
  var onReactionsMenu: ((FullMessage) -> Void)?
  var onAvatarTap: (() -> Void)?
  var onPhotoTap: ((FullMessage, UIView, UIImage?, URL) -> Void)?

  /// Off while the row is kept for reuse: a view isn't told that the one it is in was hidden, and its sticker or
  /// video from another site would go on playing.
  var playsMotion = true {
    didSet {
      guard playsMotion != oldValue else { return }
      for block in blockViews.values {
        (block.contentView as? NewVideoView)?.playsRemoteVideo = playsMotion
        (block.contentView as? NewPhotoView)?.playsSticker = playsMotion
      }
    }
  }

  /// The album grid this view draws, if its message is an album.
  var albumView: MessageAlbumView? {
    blockViews.values.lazy.compactMap { $0.contentView as? MessageAlbumView }.first
  }

  /// The album's file rows, if its message is an album with files.
  var albumFilesView: MessageAlbumFilesView? {
    blockViews.values.lazy.compactMap { $0.contentView as? MessageAlbumFilesView }.first
  }

  /// The album item under `point` (in this view's coordinates): actions aimed at one photo or
  /// file (reply, save, copy) go to it. Nil off the grid and rows, or for a message that isn't
  /// an album.
  func albumItem(at point: CGPoint) -> FullMessage? {
    if let albumView, let item = albumView.item(at: convert(point, to: albumView)) { return item }
    guard let albumFilesView else { return nil }
    return albumFilesView.item(at: convert(point, to: albumFilesView))
  }
  /// Local state that changes the layout, such as an opened disclosure, changed; the host
  /// replans the row.
  var onContentStateChange: ((FullMessage) -> Void)?
  /// A streaming message revealed into a new line, or finished; the host replans the row with
  /// the short line motion.
  var onRevealLineChange: ((FullMessage) -> Void)?
  /// The line the pending replan was asked for, or a rich plan's reveal limit, so each new
  /// line or node asks once.
  private var requestedRevealLine: Int?
  /// Rich bodies: lists, code, tables and the rest. Created on first use.
  private(set) var richView: MessageRichView?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    addSubview(bubbleContentView)
    addSubview(nameView)
    bubbleContentView.addSubview(bubbleView)
    bubbleContentView.addSubview(textView)
    bubbleContentView.addSubview(timeView)
    for gesture in [textTap, bubbleDoubleTap, emojiTap.gesture, linkLongPress] {
      gesture.delegate = self
      addGestureRecognizer(gesture)
    }
    textView.isAccessibilityElement = true
    textView.accessibilityTraits = .staticText
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func sizeThatFits(_ size: CGSize) -> CGSize {
    layout?.size ?? .zero
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    scheduleExpiry()
  }

  // MARK: - Expiry

  /// Fires once when a task card on screen lapses, so the row replans with it expired.
  private var expiryTimer: Timer?

  /// Arms the timer for the soonest open task card while the view is in a window. One that
  /// lapsed off screen replans on the next turn of the run loop.
  private func scheduleExpiry() {
    expiryTimer?.invalidate()
    expiryTimer = nil
    guard window != nil, let content, let expiry = content.rich?.nextExpiry else { return }
    let messageID = content.message.id
    // Just past the expiry, so the replan sees it lapsed.
    let timer = Timer(timeInterval: max(0, expiry.timeIntervalSinceNow) + 0.05, repeats: false) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, let message = self.content?.message, message.id == messageID else { return }
        self.expiryTimer = nil
        self.onContentStateChange?(message)
      }
    }
    timer.tolerance = 0.5
    RunLoop.main.add(timer, forMode: .common)
    expiryTimer = timer
  }

  /// Installs `layout`. With an animated `motion`, every node moves on one curve; when the
  /// caller is inside a matching animation block (the list resizing the row), the row moves too.
  func apply(_ content: MessageViewContent, layout: MessageLayout, motion: MessageMotion) {
    let isSameMessage = self.content?.message.id == content.message.id && self.layout != nil
    // A tail change swaps the bubble's mask; animating the frame across it stretches the body into
    // the old tail area. Grouping changes apply in place instead.
    let tailChanged = self.layout.map { $0.bubble.tail != layout.bubble.tail } ?? false
    // An Ack that comes or goes while the message is on screen shows it, with or without the row moving.
    let animatesAcknowledgement = isSameMessage && motion != .immediate
    let motion = isSameMessage && !tailChanged
      ? motion.resolved(reduceMotion: UIAccessibility.isReduceMotionEnabled)
      : .immediate
    let animated = motion != .immediate
    let previousText = self.layout?.text
    let previousLayout = isSameMessage ? self.layout : nil
    // Reactions sit on the bubble's bottom edge, so pills that come and go follow that edge while
    // the bubble resizes instead of the top they are placed from (in the bubble's coordinates).
    let bottomShift = isSameMessage ? layout.bubble.frame.height - (self.layout?.bubble.frame.height ?? 0) : 0
    let widthShift = previousLayout.map { layout.bubble.frame.width - $0.bubble.frame.width } ?? 0
    // The Ack pill keeps its place in the row while the bubble's leading edge moves under it.
    let leadingShift = previousLayout.map { layout.bubble.frame.minX - $0.bubble.frame.minX } ?? 0
    // Pills kept for another message must not carry its motion.
    if !isSameMessage { stopReactionMotion() }
    self.content = content
    self.layout = layout
    scheduleExpiry()

    // Content and starting states change without animation; geometry moves below.
    var appearing: [UIView] = []
    var appearingPills: [MessageReactionPillView] = []
    var uncovering: [UIView] = []
    var arrivals: [(MessageReactionPillView, MessageReactionPillView.Arrival)] = []
    var newcomers: [(emoji: String, user: ReactionUser)] = []
    var leaving: [(String, MessageReactionPillView)] = []
    UIView.performWithoutAnimation {
      bubbleView.configure(
        side: layout.bubble.tail.physical(isRightToLeft: content.context.isRightToLeft),
        color: content.bubbleColor,
        lighting: content.lighting
      )
      bubbleView.isHidden = !layout.bubble.isVisible
      if animated, let previousText, let text = layout.text, !text.string.hasPrefix(previousText.string) {
        crossfadeText(from: textView.frame)
      }
      textView.setLayout(layout.text ?? .empty)
      if let rich = layout.rich {
        let view = richView ?? makeRichView()
        view.isHidden = false
        view.actionContext = MessageRichActionContext(message: content.message.message)
        view.apply(
          rich,
          palette: content.richPalette,
          photos: content.rich?.photos ?? [:],
          pages: content.rich?.pages ?? [:],
          animated: animated,
          isNewMessage: !isSameMessage
        )
        view.accessibilityLead = content.accessibilityLead
        view.accessibilityTime = content.accessibilityTime
      } else {
        richView?.isHidden = true
        richView?.clearPages()
      }
      // A streaming message keeps drawing at the pacer's count, which the plan runs a little ahead of.
      // Rich rows attach too, so the stream's end reaches them.
      let pacer = MessageStreamPacer.shared
      let pacedLength = pacer.isStreaming(content.message.id) && (layout.text != nil || layout.rich != nil)
        ? pacer.revealedLength(for: content.message.id)
        : nil
      if pacedLength != nil {
        pacer.attach(self, to: content.message.id)
      }
      if let rich = layout.rich {
        // Only a plan that maps the count has a frontier to draw at, also when it is ahead and hides nothing itself.
        let isMapped = layout.revealedLength != nil || rich.mapsRevealedCount
        richView?.reveal(isMapped ? pacedLength ?? layout.revealedLength : nil)
      } else {
        textView.revealedLength = pacedLength ?? layout.revealedLength
      }
      requestedRevealLine = nil
      textView.accessibilityLabel = content.accessibilityLabel
      // A rich body reads node by node, so its controls are reachable.
      textView.isAccessibilityElement = layout.rich == nil
      nameView.setLayout(layout.name ?? .empty)
      nameView.isHidden = layout.name == nil
      timeView.configure(
        time: layout.time,
        status: content.status,
        statusSize: content.statusSize,
        statusColor: content.statusColor,
        pillPadding: layout.timePlacement == .overlay ? content.input.metrics.timeOverlayPadding : nil,
        pillColor: content.timePillColor,
        sameMessage: isSameMessage
      )

      let models = Dictionary(content.reactions.map { ($0.emoji, $0) }, uniquingKeysWith: { first, _ in first })
      for id in layout.reactionOrder {
        guard let model = models[id], let frame = local(layout.frame(.reaction(id))) else { continue }
        let view: MessageReactionPillView
        if let existing = reactionViews[id] {
          view = existing
        } else if let returning = leavingReactionViews.removeValue(forKey: id) {
          view = returning
          SpringPop.holdScale(of: view)
          reactionViews[id] = view
        } else {
          view = makeReactionView()
          reactionViews[id] = view
          // Starts where its final place is relative to the bottom edge of the bubble as it is now,
          // so a growing bubble never clips it. It springs open on its own below.
          view.untransformedFrame = animated ? frame.offsetBy(dx: 0, dy: -bottomShift) : frame
          if animated { appearingPills.append(view) }
        }
        if animated {
          let before = Set(view.model?.users.map(\.userId) ?? [])
          let joined = model.users.filter { !before.contains($0.userId) }
          newcomers += joined.map { (model.emoji, $0) }
          if appearingPills.contains(view) {
            arrivals.append((view, .new))
          } else if !joined.isEmpty {
            arrivals.append((view, .joined))
          }
        }
        view.configure(model, animated: animated)
        // Its insides take their places at once: the pill opens around them.
        if appearingPills.contains(view) { view.layoutIfNeeded() }
      }
      for (id, view) in reactionViews where layout.frame(.reaction(id)) == nil {
        reactionViews[id] = nil
        leavingReactionViews[id] = view
        leaving.append((id, view))
      }

      // Blocks keep their content views while their kind stays the same.
      let blockIDs = Set(content.blocks.map(\.id))
      for (id, view) in blockViews where !blockIDs.contains(id) {
        view.removeFromSuperview()
        blockViews[id] = nil
      }
      for block in content.blocks {
        // Buttons sit under the bubble, outside its container.
        let isOutside = block.input.position == .belowBubble
        guard let frame = isOutside ? layout.frame(.block(block.id)) : local(layout.frame(.block(block.id))) else { continue }
        let view: MessageBlockHostView
        if let existing = blockViews[block.id], existing.kind == block.kind {
          view = existing
        } else {
          blockViews[block.id]?.removeFromSuperview()
          view = makeBlockView(block.kind, outside: isOutside)
          blockViews[block.id] = view
          view.untransformedFrame = frame
          if animated {
            view.alpha = 0
            appearing.append(view)
            // The bubble doesn't clip, so a card under the text (a link preview) is uncovered as the bubble
            // grows, its edges keeping their distance from the bubble's.
            if block.input.position == .belowText {
              let mask = UIView(frame: CGRect(
                origin: CGPoint(x: -max(0, widthShift), y: -max(0, bottomShift)), size: frame.size
              ))
              mask.backgroundColor = .black
              view.mask = mask
              uncovering.append(view)
            }
          }
        }
        let isEdgeToEdge = layout.edgeToEdgeBlocks.contains(block.id)
        // An album's grid is clipped to the bubble's corners by its host; its tiles never bleed.
        let bubbleBleed = block.kind == .album
          ? nil
          : mediaBleed(frame: layout.frame(.block(block.id)), isEdgeToEdge: isEdgeToEdge)
        view.configure(block, message: content.message, size: frame.size, bubbleBleed: bubbleBleed)
        // The insides of a block that appears take their places at once: laid out first by the motion below, they
        // would fly in from the corner. A link preview builds its insides again on every update.
        if animated, appearing.contains(view) || block.kind == .preview { view.layoutIfNeeded() }
        // Media continuing into the tail reaches past the host and masks itself.
        // Album styles whose tiles round themselves (stacks, strips, cards) are not clipped.
        let tilesRoundThemselves = (block.mosaic?.tileCornerRadius ?? 0) > 0
        roundToBubble(
          view, frame: layout.frame(.block(block.id)),
          isEdgeToEdge: isEdgeToEdge && bubbleBleed == nil && !tilesRoundThemselves
        )
      }

      if content.showsAcknowledgement, let frame = local(layout.frame(.acknowledgement)) {
        let view = acknowledgementView ?? makeAcknowledgementView()
        acknowledgementView = view
        if view.isHidden || view.isLeaving {
          view.frame = animated ? frame.offsetBy(dx: leadingShift, dy: -bottomShift) : frame
          view.openingSide = acknowledgementSide(from: previousLayout, to: layout)
          view.waitsForNewRow = bottomShift > 0
        }
        view.configure(content.message, surface: acknowledgementSurface, animated: animatesAcknowledgement)
      } else if let acknowledgementView, !acknowledgementView.isHidden {
        if !acknowledgementView.isLeaving {
          acknowledgementView.openingSide = acknowledgementSide(from: previousLayout, to: layout)
        }
        acknowledgementView.hide(animated: animatesAcknowledgement)
      }

      if let frame = layout.frame(.avatar), let sender = content.message.senderInfo {
        let view: UserAvatarLayerView
        if let avatarView, !avatarView.isHidden {
          view = avatarView
        } else {
          view = avatarView ?? makeAvatarView()
          // The list lifts the avatar with its transform to keep it in sight (sticky avatar).
          view.untransformedFrame = frame
          if animated { view.alpha = 0 }
          appearing.append(view)
        }
        // An agent's run carries its badge on the sender's avatar.
        view.configure(
          with: sender, size: content.input.metrics.avatarSize, viaMark: content.message.viaPresentation?.mark
        )
        // VoiceOver reads the sender's name, not the initial, and can open the profile as a tap does.
        view.isAccessibilityElement = true
        view.accessibilityLabel = sender.user.displayName
        view.accessibilityTraits = .button
        view.accessibilityHint = String(localized: "Opens profile")
        view.isHidden = false
      } else {
        avatarView?.isHidden = true
      }
    }

    syncUploadProgress(content, layout: layout, isSameMessage: isSameMessage)

    let appearingViews = appearing
    let uncoveringViews = uncovering
    let leavingViews = leaving
    let leavingRichNodes = richView?.leavingNodes ?? []
    motion.animate({ [self] in
      bubbleContentView.frame = layout.bubble.frame
      bubbleView.frame = bubbleContentView.bounds
      bubbleView.layoutFill()
      if layout.rich != nil, let richView {
        richView.untransformedFrame = local(layout.frame(.text)) ?? .zero
        richView.layoutNodes()
      } else {
        textView.textFrame = local(layout.frame(.text)) ?? .zero
      }
      textView.alpha = 1
      nameView.textFrame = layout.frame(.name) ?? .zero
      // Nodes with children lay them out inside this block, so their insides move on the same
      // curve instead of snapping at the next layout pass.
      timeView.frame = local(layout.frame(.time)) ?? .zero
      timeView.layoutIfNeeded()
      timeView.alpha = layout.hiddenNodes.contains(.time) ? 0 : 1
      for (id, view) in reactionViews {
        if let frame = local(layout.frame(.reaction(id))) {
          view.untransformedFrame = frame
        }
        view.layoutIfNeeded()
        view.alpha = 1
        view.transform = .identity
      }
      for (id, view) in blockViews {
        let frame = view.superview === self ? layout.frame(.block(id)) : local(layout.frame(.block(id)))
        if let frame {
          view.untransformedFrame = frame
          view.mask?.frame = CGRect(origin: .zero, size: frame.size)
        }
        view.layoutIfNeeded()
      }
      // Leaving pills keep their place above the bubble's bottom edge while it moves.
      for view in leavingReactionViews.values {
        view.untransformedFrame = view.untransformedFrame.offsetBy(dx: 0, dy: bottomShift)
      }
      for view in appearingViews {
        view.alpha = 1
      }
      if let acknowledgementView {
        if acknowledgementView.isLeaving {
          acknowledgementView.frame = acknowledgementView.frame.offsetBy(dx: -leadingShift, dy: bottomShift)
        } else if let frame = local(layout.frame(.acknowledgement)) {
          acknowledgementView.frame = frame
        }
      }
      if let avatarView, let frame = layout.frame(.avatar) {
        avatarView.untransformedFrame = frame
      }
      if let uploadProgressView {
        uploadProgressView.frame = uploadProgressFrame(layout, content: content)
      }
    }, completion: { [weak self] _ in
      guard let self else { return }
      if !animated { removeLeavingReactions(leavingViews) }
      for view in uncoveringViews { view.mask = nil }
      richView?.removeLeavingNodes(leavingRichNodes)
      for view in reactionViews.values {
        view.removeFinishedTransitions()
      }
    })
    acknowledgementView?.playArrival()
    playReactionArrivals(arrivals, newcomers: newcomers)
    emojiTap.textChanged()
    emojiTap.followPills()
    if animated {
      // Telegram's pill fade: out while shrinking to nothing, in 0.2 s.
      MessageReactionPillView.fade({
        let scale = MessageReactionPillView.Metrics.appearScale
        for (_, view) in leavingViews {
          view.alpha = 0
          view.transform = CGAffineTransform(scaleX: scale, y: scale)
        }
      }, completion: { [weak self] _ in
        self?.removeLeavingReactions(leavingViews)
      })
    }
  }

  // MARK: Reaction arrival

  private var reactionSpark: CALayer?
  /// When someone else's reaction last sparked anywhere, so reactions that come in together don't all go off.
  private static var lastSmallSpark: CFTimeInterval = 0
  private static let smallSparkInterval: CFTimeInterval = 0.5

  /// New reactions spring open and joined ones bump, on screen only. Your own reaction sparks, and someone else's on
  /// your message does in a smaller way; of several at once, only the newest.
  private func playReactionArrivals(
    _ arrivals: [(MessageReactionPillView, MessageReactionPillView.Arrival)], newcomers: [(emoji: String, user: ReactionUser)]
  ) {
    guard window != nil, !arrivals.isEmpty else { return }
    for (pill, arrival) in arrivals {
      pill.playArrival(arrival, landing: pill.model.flatMap { emojiTap.landing(on: $0.emoji) })
    }
    guard let newest = newcomers.max(by: { $0.user.reactedAt < $1.user.reactedAt }) else { return }
    if newest.user.userId == MessageViewContent.currentUserId {
      // An emoji tapped in the text sparks when it lands.
      guard emojiTap.landing(on: newest.emoji) == nil else { return }
      playSpark(on: newest.emoji, size: .full)
    } else if content?.isOutgoing == true {
      playSpark(on: newest.emoji, size: .small)
    }
  }

  /// Marks the newest reaction from someone else, once the list has landed on this message.
  func playReactionLanding() {
    guard window != nil, let content else { return }
    let me = MessageViewContent.currentUserId
    let newest = content.reactions
      .flatMap { model in model.users.filter { $0.userId != me }.map { (model.emoji, $0.reactedAt) } }
      .max { $0.1 < $1.1 }
    guard let emoji = newest?.0, let pill = reactionViews[emoji] else { return }
    pill.playArrival(.landed)
    playSpark(on: emoji, size: .small)
  }

  private func playSpark(on emoji: String, size: ReactionSpark.Size) {
    guard !UIAccessibility.isReduceMotionEnabled, reactionViews[emoji] != nil else { return }
    if size == .small {
      let now = CACurrentMediaTime()
      guard now - Self.lastSmallSpark > Self.smallSparkInterval else { return }
      Self.lastSmallSpark = now
    }
    reactionSpark?.removeFromSuperlayer()
    reactionSpark = makeSpark(on: emoji, size: size, delay: ReactionSpark.delay)
  }

  /// The spark of an emoji tapped in the text, as it lands on its pill in `delay` seconds.
  func playLandingSpark(on emoji: String, after delay: TimeInterval) -> CALayer? {
    makeSpark(on: emoji, size: .full, delay: delay)
  }

  private func makeSpark(on emoji: String, size: ReactionSpark.Size, delay: TimeInterval) -> CALayer? {
    guard let pill = reactionViews[emoji], let content, let layout else { return nil }
    var colors = EmojiPalette.colors(for: emoji)
    // On a bubble in the accent color an emoji's own colors are hard to see.
    if content.isOutgoing, layout.bubble.isVisible {
      colors = colors.map(Self.halfWhite)
    }
    return ReactionSpark.play(
      on: layer, at: pill.convert(pill.emojiCenter, to: self), colors: colors, size: size, delay: delay
    )
  }

  private static func halfWhite(_ color: CGColor) -> CGColor {
    var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
    guard UIColor(cgColor: color).getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { return color }
    return UIColor(red: (red + 1) / 2, green: (green + 1) / 2, blue: (blue + 1) / 2, alpha: alpha).cgColor
  }

  private func stopReactionMotion() {
    reactionSpark?.removeFromSuperlayer()
    reactionSpark = nil
    emojiTap.stop()
    for pill in reactionViews.values { pill.stopMotion() }
  }

  private var acknowledgementSurface: MessageAcknowledgementView.Surface {
    if let content, layout?.timePlacement == .overlay { return .overlay(content.timePillColor, isDark: !content.isEmoji) }
    guard let content, content.isOutgoing else { return .incomingBubble }
    return .outgoingBubble(content.bubbleColor)
  }

  /// The Ack pill opens from the time when the time stays and the bubble grows past it, and from the bubble's edge when
  /// the time moves over to make room.
  private func acknowledgementSide(from old: MessageLayout?, to new: MessageLayout) -> CGFloat {
    let timeStays = if let before = old?.frame(.time), let after = new.frame(.time) {
      abs(before.minX - after.minX) < 1
    } else {
      false
    }
    return timeStays == (content?.context.isRightToLeft == true) ? 1 : 0
  }

  /// A sending photo's upload bar sits in the gap under the last bubble of its group, so it
  /// never changes the row's height and the list doesn't move when it leaves.
  private func syncUploadProgress(_ content: MessageViewContent, layout: MessageLayout, isSameMessage: Bool) {
    // An album shows its first photo still uploading, then the next, until all are sent.
    let message = content.album?.items.first { $0.showsPhotoUploadProgress && $0.photoInfo != nil }
      ?? content.message
    guard message.showsPhotoUploadProgress, content.context.isLastInGroup, layout.bubble.isVisible,
          let photoLocalId = message.photoInfo?.photo.id
    else {
      if let uploadProgressView {
        self.uploadProgressView = nil
        // Sent: the bar fills, then fades. Otherwise it only fades, or goes with a reused row.
        uploadProgressView.dismiss(filling: !message.showsPhotoUploadProgress, animated: isSameMessage)
      }
      return
    }
    let view = uploadProgressView ?? {
      let view = PhotoUploadProgressView()
      addSubview(view)
      uploadProgressView = view
      return view
    }()
    view.configure(photoLocalId: photoLocalId)
    view.frame = uploadProgressFrame(layout, content: content)
  }

  /// Under the body, ending where the tail leaves it.
  private func uploadProgressFrame(_ layout: MessageLayout, content: MessageViewContent) -> CGRect {
    let body = layout.bubble.body
    let size = PhotoUploadProgressView.size
    let inset = MessageBubbleTailGeometry.tailStartInset(radius: layout.bubble.cornerRadius)
    let isOnRight = (content.message.message.out == true) != content.context.isRightToLeft
    return CGRect(
      x: isOnRight ? body.maxX - inset - size.width : body.minX + inset,
      y: body.maxY + PhotoUploadProgressView.topSpacing,
      width: size.width,
      height: size.height
    )
  }

  /// Media reaching the bubble's bottom edge continues into the tail.
  private func mediaBleed(frame: CGRect?, isEdgeToEdge: Bool) -> MessageBubbleTailGeometry.MediaBleed? {
    guard isEdgeToEdge, let frame, let layout, let content,
          abs(frame.maxY - layout.bubble.body.maxY) < 0.5
    else { return nil }
    let restingSide: BubbleTailSide = content.message.message.out == true ? .trailing : .leading
    guard let side = restingSide.physical(isRightToLeft: content.context.isRightToLeft).tailGeometrySide
    else { return nil }
    return MessageBubbleTailGeometry.MediaBleed(
      side: side,
      cornerRadius: layout.bubble.cornerRadius,
      hasTail: layout.bubble.tail != .none,
      roundsTop: abs(frame.minY - layout.bubble.body.minY) < 0.5
    )
  }

  /// Media drawn to the bubble's edges takes the bubble's corners where it touches them.
  private func roundToBubble(_ view: UIView, frame: CGRect?, isEdgeToEdge: Bool) {
    guard isEdgeToEdge, let frame, let layout else {
      view.layer.cornerRadius = 0
      view.clipsToBounds = false
      return
    }
    let body = layout.bubble.body
    // Inside the media frame the corners stay concentric with the bubble's.
    let inset = content?.input.metrics.mediaInset ?? 0
    let reach = inset + 0.5
    var corners: CACornerMask = []
    if abs(frame.minY - body.minY) < reach { corners.formUnion([.layerMinXMinYCorner, .layerMaxXMinYCorner]) }
    if abs(frame.maxY - body.maxY) < reach { corners.formUnion([.layerMinXMaxYCorner, .layerMaxXMaxYCorner]) }
    view.layer.cornerRadius = max(0, layout.bubble.cornerRadius - inset)
    view.layer.maskedCorners = corners
    view.clipsToBounds = !corners.isEmpty
  }

  /// Removes the pills that finished leaving; one that came back meanwhile stays.
  private func removeLeavingReactions(_ views: [(String, MessageReactionPillView)]) {
    for (id, view) in views where leavingReactionViews[id] === view {
      leavingReactionViews[id] = nil
      view.removeFromSuperview()
    }
  }

  /// A planned row frame in `bubbleContentView`'s coordinates.
  private func local(_ frame: CGRect?) -> CGRect? {
    guard let frame, let origin = layout?.bubble.frame.origin else { return frame }
    return frame.offsetBy(dx: -origin.x, dy: -origin.y)
  }

  /// Positions the continuous bubble gradient for the bubble's place in `viewport`.
  func updateContinuousBubbleGradient(in viewport: UIView) {
    guard content?.lighting != nil, !bubbleView.isHidden else { return }
    let frame = bubbleView.convert(bubbleView.bounds, to: viewport).standardized
    let bounds = viewport.bounds.standardized
    updateContinuousBubbleGradient(bubbleMinY: frame.minY - bounds.minY, bubbleHeight: frame.height, viewportHeight: bounds.height)
  }

  /// The continuous gradient's layer and the bubble's frame in `view`, when the bubble shows one.
  func continuousGradient(in view: UIView) -> (layer: CALayer, frame: CGRect)? {
    guard content?.lighting != nil, !bubbleView.isHidden, let layer = bubbleView.lightingLayer else { return nil }
    return (layer, bubbleView.convert(bubbleView.bounds, to: view).standardized)
  }

  /// Positions the continuous bubble gradient for a bubble `bubbleMinY` below the top of a viewport
  /// `viewportHeight` tall.
  func updateContinuousBubbleGradient(bubbleMinY: CGFloat, bubbleHeight: CGFloat, viewportHeight: CGFloat) {
    guard content?.lighting != nil, !bubbleView.isHidden,
          let vector = ThemeCatalog.bubbleGradientVector(
            bubbleMinY: Double(bubbleMinY),
            bubbleHeight: Double(bubbleHeight),
            viewportMinY: 0,
            viewportHeight: Double(viewportHeight)
          )
    else { return }
    bubbleView.updateLightingVector(startY: CGFloat(vector.startY), endY: CGFloat(vector.endY))
  }

  // MARK: - Streaming

  /// Draws the first `length` characters. A planned length (a little ahead of the text) past the lines
  /// there is room for asks the host to replan, so the bubble and row grow a line at a time.
  func reveal(_ length: Int, planned plannedLength: Int) {
    guard let layout, let message = content?.message else { return }
    if let rich = layout.rich {
      // Rich bodies grow a line inside the frontier text, or a node at a time; the plan says
      // at which count it goes stale. Without a mapping it shows whole and waits for the end.
      guard layout.revealedLength != nil || rich.mapsRevealedCount else { return }
      richView?.reveal(length)
      guard let limit = rich.revealLimit, plannedLength >= limit, requestedRevealLine != limit else { return }
      requestedRevealLine = limit
      onRevealLineChange?(message)
      return
    }
    guard let text = layout.text else { return }
    textView.revealedLength = length
    let planned = Self.lineIndex(of: layout.revealedLength ?? text.length, in: text)
    let current = Self.lineIndex(of: plannedLength, in: text)
    guard current > planned, requestedRevealLine != current else { return }
    requestedRevealLine = current
    onRevealLineChange?(message)
  }

  /// The stream went idle: draw everything and let the host show the time.
  func finishStreaming() {
    textView.revealedLength = nil
    richView?.reveal(nil)
    guard let message = content?.message else { return }
    onRevealLineChange?(message)
  }

  private static func lineIndex(of length: Int, in text: TextLayout) -> Int {
    text.lines.firstIndex { NSMaxRange($0.range) > length } ?? max(0, text.lineCount - 1)
  }

  /// `point` is where the gesture was, in this view's coordinates: on an album, a reply goes to the
  /// photo, video or file there, as the menu's does. Reactions and Acks stay on the bubble's message.
  func performMessageGestureAction(_ action: MessageGestureAction, at point: CGPoint? = nil) {
    guard let content, !content.context.isThreadAnchor else { return }
    let item = action == .reply ? point.flatMap(albumItem(at:)) : nil
    MessageViewActions.perform(action, on: item ?? content.message, onReactionsMenu: onReactionsMenu)
  }

  /// Where a sent message's flight lands, in this view's coordinates: the bubble, the drawn text
  /// with a little padding, and the first baseline.
  func sendAnimationTargetFrames() -> (bubble: CGRect, text: CGRect, textInTextView: CGRect, firstBaseline: CGFloat)? {
    guard let layout, let text = layout.text, text.lineCount > 0, layout.rich == nil else { return nil }
    let glyphs = text.lines.map(\.frame).reduce(CGRect.null) { $0.union($1) }
    let padded = glyphs.insetBy(dx: -1.5, dy: -1.5).integral
    let textRect = textView.convert(textView.viewRect(forTextRect: padded), to: self)
    return (
      // Large emoji have no bubble; their landing area is the emoji itself.
      bubble: layout.bubble.isVisible ? layout.bubble.frame : layout.bubble.frame.union(textRect),
      text: textRect,
      textInTextView: textView.viewRect(forTextRect: padded),
      firstBaseline: textView.convert(CGPoint(x: 0, y: textView.viewRect(forTextRect: .zero).minY + text.firstBaseline), to: self).y
    )
  }

  /// A bitmap of everything inside the bubble, for the send animation's landing.
  func sendAnimationBubbleSnapshot() -> UIView? {
    guard let frames = sendAnimationTargetFrames() else { return nil }
    return timeView.statusView.withoutStatus {
      bubbleContentView.sendAnimationLayerSnapshotView(
        in: convert(frames.bubble, to: bubbleContentView),
        debugName: "next-target-bubble"
      )
    }
  }

  /// The bubble's background and, separately, everything on it, for a send flight that grows the
  /// background out of the composer's field as Telegram's does. Nil for a bubbleless message.
  func sendAnimationBubbleParts() -> (background: UIImage, content: UIView)? {
    guard let frames = sendAnimationTargetFrames(), layout?.bubble.isVisible == true else { return nil }
    let rect = convert(frames.bubble, to: bubbleContentView)
    guard rect.isFiniteAndVisible else { return nil }
    let format = UIGraphicsImageRendererFormat.default()
    format.opaque = false
    format.scale = window?.screen.scale ?? traitCollection.displayScale
    let backgroundRect = bubbleContentView.convert(rect, to: bubbleView)
    let background = UIGraphicsImageRenderer(size: rect.size, format: format).image { context in
      context.cgContext.translateBy(x: -backgroundRect.minX, y: -backgroundRect.minY)
      bubbleView.layer.render(in: context.cgContext)
    }
    let wasHidden = bubbleView.isHidden
    bubbleView.isHidden = true
    let content = timeView.statusView.withoutStatus {
      bubbleContentView.sendAnimationLayerSnapshotView(in: rect, debugName: "next-target-content")
    }
    bubbleView.isHidden = wasHidden
    guard let content else { return nil }
    // Corners stay whole and the middle stretches, from the composer's field size to the bubble's.
    let cap = max(0, min(20, floor(min(rect.width, rect.height) / 2) - 1))
    let insets = UIEdgeInsets(top: cap, left: cap, bottom: cap, right: cap)
    return (background.resizableImage(withCapInsets: insets, resizingMode: .stretch), content)
  }

  /// Whether a pan at `point` belongs to a code block or table that scrolls sideways, or to the
  /// waveform of the voice message that is playing.
  func scrollsHorizontally(at point: CGPoint) -> Bool {
    var view = hitTest(point, with: nil)
    while let current = view, current !== self {
      if let scroll = current as? UIScrollView, scroll.contentSize.width > scroll.bounds.width + 0.5 { return true }
      if let voice = current as? VoiceMessageView, voice.scrubs(at: convert(point, to: voice)) { return true }
      view = current.superview
    }
    return false
  }

  /// The text and character under a point in this view's coordinates, in plain or rich bodies.
  private func textHit(at point: CGPoint) -> (NSAttributedString, Int)? {
    textViewHit(at: point).map { ($0.layout.text.attributedString, $1) }
  }

  /// The view drawing the text under a point, and the character in its text.
  private func textViewHit(at point: CGPoint) -> (MessageTextView, Int)? {
    if let richView, !richView.isHidden {
      return richView.textHit(at: convert(point, to: richView))
    }
    guard let index = textView.characterIndex(at: convert(point, to: textView)) else { return nil }
    return (textView, index)
  }

  /// Link under a point in this view's coordinates.
  func linkURL(at point: CGPoint) -> URL? {
    guard let (text, index) = textHit(at: point) else { return nil }
    return MessageViewActions.linkURL(in: text, at: index)
  }

  /// The emoji in the text under a point, or a few points beside it, that a tap adds as a reaction. Links, mentions and
  /// code keep their own tap.
  func emojiTarget(at point: CGPoint) -> MessageEmojiTap.Target? {
    guard let message = content?.message, MessageViewActions.canReact(to: message) else { return nil }
    let hit = textViewHit(at: point)
    if let (view, index) = hit {
      if let target = emojiTarget(in: view, at: index) { return target }
      if MessageViewActions.isInteractive(view.layout.text.attributedString, at: index) { return nil }
    }
    // An emoji is small under a finger. On text, only the same line counts.
    let reach: CGFloat = 6
    var around = [CGPoint(x: -reach, y: 0), CGPoint(x: reach, y: 0)]
    if hit == nil {
      around += [CGPoint(x: 0, y: -reach), CGPoint(x: 0, y: reach)]
      around += [-reach, reach].flatMap { x in [CGPoint(x: x, y: -reach), CGPoint(x: x, y: reach)] }
    }
    for offset in around {
      if let (view, index) = textViewHit(at: CGPoint(x: point.x + offset.x, y: point.y + offset.y)),
         let target = emojiTarget(in: view, at: index) { return target }
    }
    return nil
  }

  private func emojiTarget(in view: MessageTextView, at index: Int) -> MessageEmojiTap.Target? {
    let text = view.layout.text.attributedString
    guard index < view.revealedLength ?? .max, !MessageViewActions.isInteractive(text, at: index),
          let emoji = ReactionPickerEmojis.messageEmoji(in: text.string, at: index)
    else { return nil }
    let range = (text.string as NSString).rangeOfComposedCharacterSequence(at: index)
    guard let rect = view.layout.rects(for: range).first else { return nil }
    return MessageEmojiTap.Target(emoji: emoji, view: view, range: range, rect: rect)
  }

  /// The list's own view for this row, next to those of the other rows.
  var listRow: UIView? {
    var row: UIView = self
    while let parent = row.superview {
      if parent.superview is TimelineListView<ChatRowID> { return row }
      row = parent
    }
    return nil
  }

  // MARK: - Interaction

  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    if gestureRecognizer === textTap {
      guard let (text, index) = textHit(at: gestureRecognizer.location(in: self)) else { return false }
      return MessageViewActions.isInteractive(text, at: index)
    }
    if gestureRecognizer === linkLongPress {
      return linkURL(at: gestureRecognizer.location(in: self)) != nil
    }
    if gestureRecognizer === bubbleDoubleTap {
      guard INUserSettings.current.messageGestures.doubleTapAction != .none,
            let bubble = layout?.bubble.frame
      else { return false }
      return bubble.contains(gestureRecognizer.location(in: self))
    }
    return super.gestureRecognizerShouldBegin(gestureRecognizer)
  }

  /// Reactions, Ack and blocks handle their own taps. The message's gestures would otherwise hold those
  /// touches through the double-tap wait, or take them.
  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    var view = touch.view
    while let current = view, current !== self {
      // Pills, disclosures and copy buttons are controls; an agent's page takes its own taps.
      if current is UIControl || current is MessageAcknowledgementView || current is MessageBlockHostView
        || current is RichPageView
      {
        return false
      }
      view = current.superview
    }
    if gestureRecognizer === emojiTap.gesture { return emojiTap.begin(at: touch.location(in: self)) }
    return true
  }

  @objc private func handleBubbleDoubleTap(_ gesture: UITapGestureRecognizer) {
    performMessageGestureAction(INUserSettings.current.messageGestures.doubleTapAction, at: gesture.location(in: self))
  }

  @objc private func handleLinkLongPress(_ gesture: UILongPressGestureRecognizer) {
    guard gesture.state == .began, let url = linkURL(at: gesture.location(in: self)) else { return }
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    let presenter = presentingViewController
    let sheet = UIAlertController(title: nil, message: url.absoluteString, preferredStyle: .actionSheet)
    sheet.addAction(UIAlertAction(title: String(localized: "Open"), style: .default) { _ in
      InAppBrowser.shared.open(url, from: presenter)
    })
    sheet.addAction(UIAlertAction(title: String(localized: "Copy Link"), style: .default) { _ in
      UIPasteboard.general.string = url.absoluteString
      ToastManager.shared.showToast(String(localized: "Copied link"), type: .success, systemImage: "doc.on.doc")
    })
    sheet.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
    if let popover = sheet.popoverPresentationController {
      popover.sourceView = self
      popover.sourceRect = CGRect(origin: gesture.location(in: self), size: .zero)
    }
    presenter?.present(sheet, animated: true)
  }

  @objc private func handleTextTap(_ gesture: UITapGestureRecognizer) {
    guard let message = content?.message,
          let (text, index) = textHit(at: gesture.location(in: self))
    else { return }
    MessageViewActions.handleTap(
      in: text,
      at: index,
      message: message,
      spaceId: spaceId,
      presenter: presentingViewController
    )
  }

  @objc private func handleAcknowledgementTap() {
    guard let message = content?.message, content?.context.isThreadAnchor == false else { return }
    MessageViewActions.toggleAcknowledgement(on: message)
  }

  @objc private func handleAvatarTap() {
    onAvatarTap?()
  }

  // MARK: - Nodes

  private func makeReactionView() -> MessageReactionPillView {
    let view = MessageReactionPillView()
    view.onTap = { [weak self] emoji in
      guard let message = self?.content?.message else { return }
      MessageViewActions.toggleReaction(emoji, on: message)
    }
    bubbleContentView.addSubview(view)
    return view
  }

  private func makeRichView() -> MessageRichView {
    let view = MessageRichView()
    view.onDisclosureToggle = { [weak self] path, isExpanded in
      guard let message = self?.content?.message else { return }
      MessageRichState.shared.set(isExpanded, at: path, for: message.id)
      self?.onContentStateChange?(message)
    }
    view.onFormTap = { [weak self] tap, source in
      guard let message = self?.content?.message else { return }
      // The rebuild goes by the message captured here, even if this view shows another by then.
      MessageFormController.handle(tap, message: message.message, from: source) { [weak self] in
        self?.onContentStateChange?(message)
      }
    }
    view.onDiffOpen = { [weak self] id, source in
      guard let message = self?.content?.message.message else { return }
      FileChangesScreen.present(id, in: message, from: source)
    }
    view.onPageHeightChange = { [weak self] in
      guard let message = self?.content?.message else { return }
      self?.onContentStateChange?(message)
    }
    bubbleContentView.insertSubview(view, aboveSubview: textView)
    richView = view
    return view
  }

  private func makeBlockView(_ kind: MessageBlock.Kind, outside: Bool) -> MessageBlockHostView {
    let view = MessageBlockHostView(kind: kind)
    view.onPhotoTap = { [weak self] message, sourceView, image, url in
      self?.onPhotoTap?(message, sourceView, image, url)
    }
    if outside {
      addSubview(view)
    } else {
      // Under the text and time, which overlays captionless media.
      bubbleContentView.insertSubview(view, aboveSubview: bubbleView)
    }
    return view
  }

  private func makeAcknowledgementView() -> MessageAcknowledgementView {
    let view = MessageAcknowledgementView()
    view.onToggle = { [weak self] in self?.handleAcknowledgementTap() }
    bubbleContentView.addSubview(view)
    return view
  }

  private func makeAvatarView() -> UserAvatarLayerView {
    let view = UserAvatarLayerView()
    view.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(handleAvatarTap)))
    addSubview(view)
    avatarView = view
    return view
  }

  /// Fades the old text out over the new one when an edit replaces it.
  private func crossfadeText(from frame: CGRect) {
    guard let snapshot = textView.snapshotView(afterScreenUpdates: false) else { return }
    snapshot.frame = frame
    bubbleContentView.insertSubview(snapshot, aboveSubview: textView)
    textView.alpha = 0
    UIView.animate(withDuration: 0.2, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
      snapshot.alpha = 0
    } completion: { _ in
      snapshot.removeFromSuperview()
    }
  }

  private var presentingViewController: UIViewController? {
    var responder: UIResponder? = self
    while let next = responder?.next {
      if let controller = next as? UIViewController { return controller }
      responder = next
    }
    return nil
  }
}

private extension TextLayout {
  var string: String { text.string }
}

extension UIView {
  /// The frame the view has with an identity transform. Setting `frame` while a view is scaled
  /// stores the scaled size in its bounds, so nodes that scale in or follow a swipe are placed
  /// through bounds and center instead.
  var untransformedFrame: CGRect {
    get {
      CGRect(
        x: center.x - bounds.width * layer.anchorPoint.x,
        y: center.y - bounds.height * layer.anchorPoint.y,
        width: bounds.width,
        height: bounds.height
      )
    }
    set {
      bounds.size = newValue.size
      center = CGPoint(
        x: newValue.minX + newValue.width * layer.anchorPoint.x,
        y: newValue.minY + newValue.height * layer.anchorPoint.y
      )
    }
  }
}
