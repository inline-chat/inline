import InlineIOSUI
import InlineKit
import InlineProtocol
import SwiftUI
import UIKit

public class ChatContainerView: UIView {
  var onRenameThread: (() -> Bool)?
  var onOpenVoiceMessage: ((AudioPlaybackOpenTarget, @escaping (Int64) -> Void) -> Void)?
  var canPresentVoicePlaybackError: (() -> Bool)?
  let peerId: InlineKit.Peer
  let chatId: Int64?
  let spaceId: Int64?
  private var collapsedMaxId: Int64?
  /// The first message window, read before this view was built; nil makes the list read it.
  private let initialMessages: MessagesProgressiveViewModel.InitialState?
  private let isPreview: Bool
  private(set) var theme: IOSThemeSnapshot
  private var lastAppliedDraftSignature: DraftSignature?
  private var lastRequestedFocus: (messageID: Int64, revision: Int, requiresExactMessage: Bool)?

  private struct DraftSignature: Equatable {
    let text: String
    let entitiesData: Data?

    init(_ draftMessage: DraftMessage) {
      text = draftMessage.text
      entitiesData = draftMessage.hasEntities ? (try? draftMessage.entities.serializedData()) : nil
    }
  }

  private weak var edgePanGestureRecognizer: UIScreenEdgePanGestureRecognizer?
  private var restoresComposeFocusAfterContextMenu = false
  private lazy var sendAnimationCoordinator: SendMessageAnimationCoordinator? = isPreview
    ? nil
    : SendMessageAnimationCoordinator(hostView: self)

  private lazy var keyboardDismissTapGestureRecognizer: UITapGestureRecognizer = {
    let gesture = UITapGestureRecognizer(target: self, action: #selector(handleTapOutsideCompose))
    gesture.cancelsTouchesInView = false
    gesture.delegate = self
    return gesture
  }()

  private lazy var messageList: TimelineMessagesView = {
    let timeline = TimelineMessagesView(
      peer: peerId, chatId: chatId, spaceId: spaceId, initialState: initialMessages,
      collapsedMaxId: collapsedMaxId, theme: theme, isPreview: isPreview
    )
    timeline.sendAnimationCoordinator = sendAnimationCoordinator
    timeline.isKeyboardVisible = { [weak self] in (self?.keyboardCoordinator?.height ?? 0) > 0 }
    // The composer gets its focus back after the menu, and a tap that puts the keyboard away waits
    // while it is open.
    timeline.onContextMenuWillDisplay = { [weak self] in
      guard let self else { return }
      restoresComposeFocusAfterContextMenu = restoresComposeFocusAfterContextMenu
        || composeView.textView.isFirstResponder
      keyboardDismissTapGestureRecognizer.isEnabled = false
    }
    timeline.onContextMenuDidEnd = { [weak self] in
      self?.restoreComposeFocusAfterContextMenu()
    }
    timeline.onScrollAffordanceChanged = { [weak self] state in
      self?.setScrollButtonShown(state.isVisible)
      self?.scrollButton.setCount(state.unreadCount)
    }
    timeline.onVisibleMessagesChanged = { [weak self] ids in
      guard let navigator = self?.activityNavigator else { return }
      if let ids { navigator.noteVisible(messageIds: ids) } else { navigator.clearVisible() }
    }
    timeline.list.releaseVelocityFilter = { [weak self] velocity in
      // A release that takes the keyboard away ends there; the list does not also fling. One that lets the
      // keyboard spring back flings, as in Telegram.
      self?.keyboardCoordinator?.isDismissingByDrag == true ? 0 : velocity
    }
    timeline.translatesAutoresizingMaskIntoConstraints = false
    return timeline
  }()

  // MARK: - Keyboard (one owner)

  private var keyboardCoordinator: KeyboardCoordinator?
  private var isApplyingKeyboard = false
  /// Canvas below the composer while the keyboard is up: the system can draw the keyboard a few
  /// frames after the composer starts to rise, and this is what shows in between.
  private lazy var composeSkirt: UIView = {
    let view = UIView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.isUserInteractionEnabled = false
    view.isHidden = true
    return view
  }()

  /// The list's bottom scroll edge: text fades into the canvas before it reaches the
  /// composer glass, as `ChatViewHeader` does at the top.
  private lazy var composeEdgeView = ComposeBottomEdgeView(canvas: theme.chatCanvas.uiColor)
  /// The edge ends a safe-area inset below the composer: the screen's bottom at rest, under the
  /// keyboard while it is up.
  private lazy var composeEdgeBottomConstraint = composeEdgeView.bottomAnchor.constraint(
    equalTo: composeContainerView.bottomAnchor,
    constant: safeAreaInsets.bottom
  )

  private func installKeyboard() {
    let coordinator = KeyboardCoordinator(view: self)
    // On iPad the composer rides on an undocked or split keyboard.
    coordinator.followsUndockedKeyboard = traitCollection.userInterfaceIdiom == .pad
    // The idiom is unspecified until the view joins a window, so follow it from there.
    registerForTraitChanges([UITraitUserInterfaceIdiom.self]) { (view: ChatContainerView, _: UITraitCollection) in
      view.keyboardCoordinator?.followsUndockedKeyboard = view.traitCollection.userInterfaceIdiom == .pad
    }
    coordinator.ridingHeight = { [weak self] in
      guard let self else { return 0 }
      return max(0, bounds.maxY - (keyboardCoordinator?.height ?? 0) - composeContainerView.frame.minY)
    }
    coordinator.allowsInteractiveDismissal = { [weak self] point in
      guard let self else { return false }
      return messageList.bounds.contains(messageList.convert(point, from: nil))
    }
    coordinator.sharesDrag = { [weak self] other in
      self?.messageList.list.panGestureRecognizer === other
    }
    coordinator.onChange = { [weak self] change in self?.applyKeyboard(change) }
    keyboardCoordinator = coordinator
  }

  /// The composer and the list's bottom inset move here, together, and nowhere else.
  private func applyKeyboard(_ change: KeyboardChange) {
    composeSkirt.backgroundColor = theme.chatCanvas.uiColor
    if keyboardCoordinator?.isFloating == true {
      // A floating keyboard leaves the rows around it in sight.
      composeSkirt.isHidden = true
    } else if change.height > 0 {
      composeSkirt.isHidden = false
    } else {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
        guard let self, keyboardCoordinator?.height == 0 else { return }
        composeSkirt.isHidden = true
      }
    }
    isApplyingKeyboard = true
    composeContainerViewBottomConstraint?.constant = -max(0, change.height - safeAreaInsets.bottom)
    switch change.timing {
      case let .spring(mass, stiffness, damping, _):
        let animator = UIViewPropertyAnimator(
          duration: 0,
          timingParameters: UISpringTimingParameters(
            mass: mass, stiffness: stiffness, damping: damping, initialVelocity: .zero
          )
        )
        animator.addAnimations { self.layoutIfNeeded() }
        animator.startAnimation()
      case .none:
        UIView.performWithoutAnimation { self.layoutIfNeeded() }
      case .curve:
        // Inside a rotation: the layout joins the animation it is called in.
        layoutIfNeeded()
    }
    isApplyingKeyboard = false
    reportComposeArea(change.timing, isInteractive: change.isInteractive)
  }

  private func reportComposeArea(_ timing: TimelineTiming, isInteractive: Bool = false) {
    guard bounds.height > 0 else { return }
    // A preview has no composer: the list rests on the safe area.
    let composeTop = isPreview ? bounds.maxY - safeAreaInsets.bottom : composeContainerView.frame.minY
    messageList.composeAreaDidChange(
      bottomInset: max(0, bounds.maxY - composeTop), timing: timing, isInteractive: isInteractive
    )
  }

  private lazy var pinnedHeaderView: PinnedMessageHeaderView = {
    let view = PinnedMessageHeaderView(peerId: peerId, chatId: chatId ?? 0, showsVoicePlayback: !isPreview)
    view.translatesAutoresizingMaskIntoConstraints = false
    view.onHeightChange = { [weak self] height in
      self?.pinnedHeaderHeightConstraint?.constant = height
      self?.messageList.updatePinnedHeaderHeight(height)
    }
    view.onOpenMessage = { [weak self] messageID in
      self?.messageList.scrollToMessageWhenAvailable(messageID)
    }
    view.onOpenVoiceMessage = { [weak self] target in
      guard let self else { return }
      onOpenVoiceMessage?(target) { [weak self] messageID in
        self?.messageList.scrollToMessageWhenAvailable(messageID, requiresExactMessage: true)
      }
    }
    view.onPlaybackError = { [weak self] error in self?.presentVoicePlaybackError(error) }
    return view
  }()

  private func presentVoicePlaybackError(_ error: String) {
    guard window?.windowScene?.activationState == .foregroundActive,
          !isPreview, canPresentVoicePlaybackError?() == true
    else { return }
    var responder: UIResponder? = self
    while let current = responder {
      if let controller = current as? UIViewController {
        guard controller.presentedViewController == nil else { return }
        let alert = UIAlertController(title: String(localized: "Audio playback failed"), message: error, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { _ in
          SharedAudioPlayer.shared.clearPlaybackError()
        })
        controller.present(alert, animated: true)
        return
      }
      responder = current.next
    }
  }

  lazy var composeView: ComposeView = {
    let view = ComposeView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.peerId = peerId
    view.chatId = chatId
    view.spaceId = spaceId
    view.sendAnimationCoordinator = sendAnimationCoordinator
    // An agent chat grows into its card inside the setters above. The handler
    // reads this lazy var, which is unset until this closure returns, so
    // subscribing any earlier re-runs the closure until the stack overflows.
    view.onHeightChange = { [weak self] newHeight, animation in
      self?.handleComposeViewHeightChange(newHeight, animation: animation)
    }
    view.executeInlineCommand = { [weak self] action in
      guard let self else { return nil }
      switch action {
      case .renameThread:
        guard onRenameThread?() == true else { return nil }
        return .completed
      case .collapseHistory:
        guard let maxID = messageList.highestPositiveMessageId else { return nil }
        try await messageList.collapseHistory(maxID: maxID)
        return .completed
      case .createSubthread:
        guard let chatId else { return nil }
        let result = try await LocalThreadCommandService.createAndOpen(parentChatId: chatId) { transaction in
          try await Api.realtime.send(transaction)
        }
        return .openThread(result)
      }
    }
    return view
  }()

  var mentionCompletionView: MentionCompletionView?

  lazy var mentionCompletionViewWrapper: UIView = {
    let view = UIView()
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }()

  private let composeContainerView: UIView = {
    let view = UIView()
    view.backgroundColor = .clear
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }()

  private lazy var borderView: UIView = {
    let view = UIView()
    view.backgroundColor = .clear
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }()

  let scrollButton = BlurCircleButton()
  private lazy var mentionButton = BlurCircleButton(
    symbolName: "at",
    tint: ThemeManager.shared.selected.accent,
    accessibilityTitle: "Next Unread Mention"
  )
  private lazy var reactionButton = BlurCircleButton(
    symbolName: "heart.fill",
    tint: .systemPink,
    accessibilityTitle: "Next Unread Reaction"
  )
  private var activityNavigator: ChatActivityNavigator?
  private var mentionButtonBottomConstraint: NSLayoutConstraint?
  private var reactionButtonBottomConstraint: NSLayoutConstraint?
  private var isScrollButtonShown = false
  private var activityState = ChatActivityNavigator.State.empty
  private var isFirstActivityState = true

  private var composeContainerViewBottomConstraint: NSLayoutConstraint?
  private var pinnedHeaderHeightConstraint: NSLayoutConstraint?

  isolated deinit {
    activityNavigator?.stop()
    sendAnimationCoordinator?.cancelAll()
    NotificationCenter.default.removeObserver(self)
    edgePanGestureRecognizer?.removeTarget(self, action: #selector(handleEdgePan(_:)))
  }

  init(
    peerId: InlineKit.Peer,
    chatId: Int64?,
    spaceId: Int64?,
    collapsedMaxId: Int64? = nil,
    initialMessages: MessagesProgressiveViewModel.InitialState? = nil,
    isPreview: Bool = false,
    theme: IOSThemeSnapshot
  ) {
    self.peerId = peerId
    self.chatId = chatId
    self.spaceId = spaceId
    self.collapsedMaxId = collapsedMaxId
    self.initialMessages = initialMessages
    self.isPreview = isPreview
    self.theme = theme

    super.init(frame: .zero)
    setupViews()
    if !isPreview {
      attachEdgePanHandlerIfNeeded()
    }
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override public func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      sendAnimationCoordinator?.cancelAll()
    }
    sendAnimationCoordinator?.setHostView(window == nil ? nil : self)
    sendAnimationCoordinator?.setSourceLayoutView(window == nil ? nil : messageList)
    if !isPreview {
      attachEdgePanHandlerIfNeeded()
    }
    keyboardCoordinator?.attach(to: window)
  }

  override public func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    if !isPreview { composeEdgeBottomConstraint.constant = safeAreaInsets.bottom }
  }

  override public func layoutSubviews() {
    super.layoutSubviews()
    // A new size (a rotation) can follow the keyboard's last notification: the keyboard is measured again.
    keyboardCoordinator?.viewDidLayout()
    if !isApplyingKeyboard {
      // The composer grew or the size changed: the list follows inside whatever animation this
      // layout pass belongs to, on the composer's own curve (`UIView.animate`, ease-in-out).
      reportComposeArea(.inherited(by: composeContainerView.layer))
    }
  }

  // MARK: - Bot access

  private var noAccessBar: BotNoAccessBarView?
  private(set) var isBlockedByBotAccess = false

  /// Replaces the composer with a notice in a chat with a bot the viewer
  /// can't message, and brings it back when that stops being true. Only a
  /// known "no" arrives here; an unknown answer keeps the composer.
  func setNoAccessNotice(_ notice: BotNoAccessNotice?, onMessageOwner: @escaping (Int64) -> Void) {
    guard !isPreview else { return }
    guard let notice else {
      guard isBlockedByBotAccess else { return }
      isBlockedByBotAccess = false
      noAccessBar?.isHidden = true
      composeView.isHidden = false
      composeView.isUserInteractionEnabled = true
      return
    }
    let bar = noAccessBar ?? makeNoAccessBar()
    bar.update(notice, onMessageOwner: onMessageOwner)
    guard !isBlockedByBotAccess else { return }
    isBlockedByBotAccess = true
    // Typing must not land in a composer nobody can see.
    composeView.textView.resignFirstResponder()
    composeView.isHidden = true
    composeView.isUserInteractionEnabled = false
    bar.isHidden = false
  }

  private func makeNoAccessBar() -> BotNoAccessBarView {
    let bar = BotNoAccessBarView()
    bar.isHidden = true
    insertSubview(bar, aboveSubview: composeView)
    // The composer keeps its place in the layout, so the list, the keyboard
    // guide and the floating buttons need no second set of rules.
    NSLayoutConstraint.activate([
      bar.leadingAnchor.constraint(equalTo: composeView.leadingAnchor),
      bar.trailingAnchor.constraint(equalTo: composeView.trailingAnchor),
      bar.bottomAnchor.constraint(equalTo: composeView.bottomAnchor),
      bar.topAnchor.constraint(greaterThanOrEqualTo: composeView.topAnchor),
    ])
    noAccessBar = bar
    return bar
  }

  func loadDraftIfNeeded(_ draftMessage: DraftMessage?) {
    guard !isPreview, !isBlockedByBotAccess else { return }
    guard let draftMessage else {
      lastAppliedDraftSignature = nil
      return
    }

    let signature = DraftSignature(draftMessage)
    guard lastAppliedDraftSignature != signature else { return }
    guard !Drafts.shared.shouldSuppressDraftRestoration(for: peerId) else { return }
    lastAppliedDraftSignature = signature
    composeView.loadDraft(from: draftMessage)
  }

  func focusMessage(_ messageID: Int64?, requestRevision: Int, requiresExactMessage: Bool) {
    guard let messageID else {
      // An unchanged ordinary chat route does not own the pill's pending jump.
      guard lastRequestedFocus != nil else { return }
      lastRequestedFocus = nil
      messageList.cancelPendingMessageFocus()
      return
    }
    guard lastRequestedFocus?.messageID != messageID || lastRequestedFocus?.revision != requestRevision
      || lastRequestedFocus?.requiresExactMessage != requiresExactMessage else { return }
    lastRequestedFocus = (messageID, requestRevision, requiresExactMessage)
    messageList.scrollToMessageWhenAvailable(messageID, requiresExactMessage: requiresExactMessage)
  }

  #if DEBUG
  /// The harness's stand-in for a DM peer's focus status: the line under the newest message.
  func debugSetStatusNotice(_ text: String?) {
    messageList.viewModel.rowFeed.setStatusNotice(text)
  }

  /// The harness's stand-in for picking a photo: a generated image in the composer's attachment strip.
  func debugAddComposeImage() {
    let image = UIGraphicsImageRenderer(size: CGSize(width: 600, height: 400)).image { context in
      UIColor.systemTeal.setFill()
      context.fill(CGRect(x: 0, y: 0, width: 600, height: 400))
    }
    composeView.addImage(image)
  }

  /// One attachment removed, as its thumbnail's close button does.
  func debugRemoveComposeImage() {
    guard let id = composeView.attachmentItems.keys.first else { return }
    composeView.removeAttachment(id)
  }
  #endif

  func setCollapsedMaxId(_ collapsedMaxId: Int64?) {
    guard self.collapsedMaxId != collapsedMaxId else { return }
    self.collapsedMaxId = collapsedMaxId
    messageList.setCollapsedMaxId(collapsedMaxId)
  }

  func applyTheme(_ theme: IOSThemeSnapshot) {
    guard self.theme != theme else { return }
    self.theme = theme
    backgroundColor = theme.chatCanvas.uiColor
    tintColor = theme.primary.uiColor
    composeView.tintColor = theme.primary.uiColor
    composeEdgeView.canvas = theme.chatCanvas.uiColor
    pinnedHeaderView.tintColor = theme.primary.uiColor
    scrollButton.tintColor = theme.primary.uiColor
    messageList.applyTheme(theme)
  }

  private var mentionCompletionHeightConstraint: NSLayoutConstraint!

  private func setupViews() {
    backgroundColor = theme.chatCanvas.uiColor
    tintColor = theme.primary.uiColor

    addSubview(messageList)
    sendAnimationCoordinator?.setSourceLayoutView(messageList)
    addSubview(pinnedHeaderView)

    pinnedHeaderHeightConstraint = pinnedHeaderView.heightAnchor.constraint(equalToConstant: pinnedHeaderView.displayedHeight)
    let commonConstraints = [
      messageList.topAnchor.constraint(equalTo: topAnchor),
      messageList.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor),
      messageList.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor),
      messageList.bottomAnchor.constraint(equalTo: bottomAnchor),

      pinnedHeaderView.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor),
      pinnedHeaderView.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor),
      pinnedHeaderView.topAnchor.constraint(equalTo: safeAreaLayoutGuide.topAnchor, constant: -4),
      pinnedHeaderHeightConstraint!,
    ]

    if isPreview {
      isUserInteractionEnabled = false
      NSLayoutConstraint.activate(commonConstraints)
      return
    }

    messageList.addGestureRecognizer(keyboardDismissTapGestureRecognizer)
    addSubview(composeEdgeView)
    addSubview(composeContainerView)
    composeContainerView.addSubview(borderView)
    addSubview(mentionCompletionViewWrapper)
    addSubview(composeView)
    addSubview(scrollButton)
    scrollButton.onTap = { [weak self] in
      self?.messageList.scrollToBottom()
    }
    addSubview(mentionButton)
    mentionButton.onTap = { [weak self] in
      self?.jumpToNextActivity()
    }
    mentionButton.setMenu(UIMenu(children: [
      UIAction(title: String(localized: "Mark All Mentions as Read"), image: UIImage(systemName: "checkmark.message")) { [weak self] _ in
        self?.activityNavigator?.markAllMentionsRead()
      },
    ]))
    addSubview(reactionButton)
    reactionButton.onTap = { [weak self] in
      self?.jumpToNextReaction()
    }
    reactionButton.setMenu(UIMenu(children: [
      UIAction(title: String(localized: "Mark All Reactions as Seen"), image: UIImage(systemName: "checkmark")) { [weak self] _ in
        self?.activityNavigator?.markAllReactionsRead()
      },
    ]))

    installKeyboard()
    insertSubview(composeSkirt, belowSubview: composeContainerView)
    NSLayoutConstraint.activate([
      composeSkirt.topAnchor.constraint(equalTo: composeContainerView.bottomAnchor),
      composeSkirt.leadingAnchor.constraint(equalTo: leadingAnchor),
      composeSkirt.trailingAnchor.constraint(equalTo: trailingAnchor),
      composeSkirt.heightAnchor.constraint(equalToConstant: 700),
    ])

    composeContainerViewBottomConstraint = composeContainerView.bottomAnchor
      .constraint(equalTo: safeAreaLayoutGuide.bottomAnchor)

    // initialize mention completion height constraint
    mentionCompletionHeightConstraint = mentionCompletionViewWrapper.heightAnchor
      .constraint(equalToConstant: 0)
    // The composer stays clear of a side inset (a landscape notch, or the iPhone Duo's vertical
    // status bar) as the message list does.
    let composeLeadingAnchor = safeAreaLayoutGuide.leadingAnchor
    let composeTrailingAnchor = safeAreaLayoutGuide.trailingAnchor
    NSLayoutConstraint.activate(
      commonConstraints + [
        composeContainerView.leadingAnchor.constraint(equalTo: composeLeadingAnchor),
        composeContainerView.trailingAnchor.constraint(equalTo: composeTrailingAnchor),
        composeContainerView.topAnchor.constraint(
          equalTo: composeView.topAnchor,
          constant: -ComposeView.textViewVerticalMargin
        ),
        composeContainerViewBottomConstraint!,

        composeEdgeView.topAnchor.constraint(
          equalTo: composeView.topAnchor,
          constant: -composeEdgeView.tuning.fadeHeight
        ),
        composeEdgeView.leadingAnchor.constraint(equalTo: leadingAnchor),
        composeEdgeView.trailingAnchor.constraint(equalTo: trailingAnchor),
        composeEdgeBottomConstraint,

        mentionCompletionViewWrapper.bottomAnchor.constraint(equalTo: composeView.topAnchor),
        mentionCompletionViewWrapper.leadingAnchor.constraint(
          equalTo: composeLeadingAnchor,
          constant: ComposeView.textViewHorizantalMargin
        ),
        mentionCompletionViewWrapper.trailingAnchor.constraint(
          equalTo: composeTrailingAnchor,
          constant: -ComposeView.textViewHorizantalMargin
        ),
        mentionCompletionHeightConstraint,

        composeView.leadingAnchor.constraint(
          equalTo: composeLeadingAnchor,
          constant: ComposeView.textViewHorizantalMargin
        ),
        composeView.trailingAnchor.constraint(
          equalTo: composeTrailingAnchor,
          constant: -ComposeView.textViewHorizantalMargin
        ),
        composeView.bottomAnchor.constraint(
          equalTo: composeContainerView.bottomAnchor,
          constant: -ComposeView.textViewVerticalMargin
        ),
        borderView.leadingAnchor.constraint(equalTo: composeContainerView.leadingAnchor),
        borderView.trailingAnchor.constraint(equalTo: composeContainerView.trailingAnchor),
        borderView.topAnchor.constraint(equalTo: composeContainerView.topAnchor),
        borderView.heightAnchor.constraint(equalToConstant: 0.5),

        // Mirrors the compose plus button: the same glass circle, its trailing edge on the compose
        // pill's, and the gap above compose equal to the gap between stacked buttons.
        scrollButton.trailingAnchor.constraint(
          equalTo: composeTrailingAnchor,
          constant: -(ComposeView.textViewHorizantalMargin * 2 - BlurCircleButton.hitOutset)
        ),
        scrollButton.bottomAnchor.constraint(
          equalTo: composeView.topAnchor,
          constant: -(BlurCircleButton.stackSpacing - BlurCircleButton.hitOutset)
        ),

        mentionButton.centerXAnchor.constraint(equalTo: scrollButton.centerXAnchor),
        reactionButton.centerXAnchor.constraint(equalTo: scrollButton.centerXAnchor),
      ]
    )
    // Stacked from the bottom: scroll-to-bottom, @, ♥. Hidden buttons take no slot.
    mentionButtonBottomConstraint = mentionButton.bottomAnchor.constraint(equalTo: scrollButton.bottomAnchor)
    reactionButtonBottomConstraint = reactionButton.bottomAnchor.constraint(equalTo: scrollButton.bottomAnchor)
    mentionButtonBottomConstraint?.isActive = true
    reactionButtonBottomConstraint?.isActive = true
    startActivityNavigator()
  }

  private static let floatingButtonStep = BlurCircleButton.visualSize + BlurCircleButton.stackSpacing

  private func layoutFloatingButtons(animated: Bool) {
    let mentionSlot = isScrollButtonShown ? 1 : 0
    let reactionSlot = mentionSlot + (activityState.mentionsCount > 0 ? 1 : 0)
    mentionButtonBottomConstraint?.constant = -CGFloat(mentionSlot) * Self.floatingButtonStep
    reactionButtonBottomConstraint?.constant = -CGFloat(reactionSlot) * Self.floatingButtonStep
    guard animated, window != nil else { return }
    UIView.animate(withDuration: UIAccessibility.isReduceMotionEnabled ? 0 : 0.22) {
      self.layoutIfNeeded()
    }
  }

  // MARK: - Unread mentions and replies

  private func startActivityNavigator() {
    guard activityNavigator == nil, !isPreview, let chatId, chatId > 0 else { return }
    let navigator = ChatActivityNavigator(peerId: peerId, chatId: chatId)
    navigator.onChange = { [weak self] state in
      self?.applyActivityState(state)
    }
    activityNavigator = navigator
    navigator.start()
    applyActivityState(navigator.state)
  }

  private func applyActivityState(_ state: ChatActivityNavigator.State) {
    messageList.setUnreadState(state)
    // Read-marker updates arrive often while scrolling; only @ and ♥ changes move the stack.
    guard !state.hasSameActivity(as: activityState) || isFirstActivityState else { return }
    isFirstActivityState = false
    activityState = state
    mentionButton.setCount(state.mentionsCount)
    mentionButton.setVisible(state.mentionsCount > 0)
    reactionButton.setCount(state.reactionsCount)
    reactionButton.setVisible(state.reactionsCount > 0)
    layoutFloatingButtons(animated: true)
  }

  private func setScrollButtonShown(_ shown: Bool) {
    scrollButton.setVisible(shown)
    guard isScrollButtonShown != shown else { return }
    isScrollButtonShown = shown
    layoutFloatingButtons(animated: true)
  }

  private func jumpToNextReaction() {
    guard let navigator = activityNavigator else { return }
    Task { @MainActor [weak self] in
      guard let messageId = await navigator.nextReactionMessageId(), let self else { return }
      self.messageList.jumpToReaction(on: messageId)
    }
  }

  private func jumpToNextActivity() {
    guard let navigator = activityNavigator else { return }
    Task { @MainActor [weak self] in
      guard let messageId = await navigator.nextMessageId(), let self else { return }
      self.messageList.scrollToMessageWhenAvailable(messageId)
    }
  }

  private func addMentionCompletionView() {
    let newMentionCompletionView = MentionCompletionView()
    newMentionCompletionView.translatesAutoresizingMaskIntoConstraints = false
    mentionCompletionViewWrapper.clipsToBounds = true
    mentionCompletionViewWrapper.addSubview(newMentionCompletionView)

    NSLayoutConstraint.activate([
      newMentionCompletionView.leadingAnchor.constraint(
        equalTo: mentionCompletionViewWrapper.leadingAnchor,
        constant: 6
      ),
      newMentionCompletionView.trailingAnchor.constraint(
        equalTo: mentionCompletionViewWrapper.trailingAnchor,
        constant: -6
      ),
      newMentionCompletionView.bottomAnchor.constraint(
        equalTo: mentionCompletionViewWrapper.bottomAnchor,
        constant: -4
      ),
      newMentionCompletionView.topAnchor.constraint(equalTo: mentionCompletionViewWrapper.topAnchor),
    ])

    mentionCompletionView = newMentionCompletionView
  }

  public func showMentionCompletion(_ completionView: MentionCompletionView, with height: CGFloat) {
    if mentionCompletionView != completionView {
      mentionCompletionView?.removeFromSuperview()
      mentionCompletionView = completionView

      completionView.translatesAutoresizingMaskIntoConstraints = false
      mentionCompletionViewWrapper.clipsToBounds = true
      mentionCompletionViewWrapper.addSubview(completionView)

      NSLayoutConstraint.activate([
        completionView.leadingAnchor.constraint(
          equalTo: mentionCompletionViewWrapper.leadingAnchor,
          constant: 6
        ),
        completionView.trailingAnchor.constraint(
          equalTo: mentionCompletionViewWrapper.trailingAnchor,
          constant: -6
        ),
        completionView.bottomAnchor.constraint(
          equalTo: mentionCompletionViewWrapper.bottomAnchor,
          constant: -4
        ),
        completionView.topAnchor.constraint(equalTo: mentionCompletionViewWrapper.topAnchor),
      ])
    }

    mentionCompletionHeightConstraint.constant = height
    completionView.show()

    UIView.animate(withDuration: 0.2) {
      self.layoutIfNeeded()
    }
  }

  func showMentionCompletion(with height: CGFloat) {
    if mentionCompletionView == nil {
      addMentionCompletionView()
    }

    mentionCompletionHeightConstraint.constant = height

    UIView.animate(withDuration: 0.2) {
      self.layoutIfNeeded()
    }
  }

  public func hideMentionCompletion() {
    mentionCompletionHeightConstraint.constant = 0

    UIView.animate(withDuration: 0.2) {
      self.layoutIfNeeded()
    } completion: { _ in
      self.mentionCompletionView?.removeFromSuperview()
      self.mentionCompletionView = nil
    }
  }

  private func handleComposeViewHeightChange(
    _ newHeight: CGFloat,
    animation: ComposeHeightChangeAnimation
  ) {
    let animatedForSend = composeView.consumePendingSendAnimationHeightChange()
    if animatedForSend {
      SendMessageAnimationDiagnostics.event(
        "compose height-change-deferred-to-list newHeight=\(String(format: "%.1f", newHeight))"
      )
      messageList.deferComposeInsetForPendingSendAnimation(composeHeight: newHeight)
    }

    setNeedsLayout()
  }

  private func attachEdgePanHandlerIfNeeded() {
    guard edgePanGestureRecognizer == nil else { return }

    // SwiftUI NavigationStack still hosts inside a UINavigationController; grab its back-swipe recognizer.
    guard let edgePan = findViewController()?.navigationController?.interactivePopGestureRecognizer
      as? UIScreenEdgePanGestureRecognizer
    else { return }

    edgePan.addTarget(self, action: #selector(handleEdgePan(_:)))
    edgePanGestureRecognizer = edgePan
  }

  @objc private func handleEdgePan(_ gesture: UIGestureRecognizer) {
    // The system carries the keyboard with the popping screen, posts a hide when the swipe
    // begins and brings the keyboard back without animation on cancel. Following any of that
    // is the glitch: keep first responder, leave the composer where it is.
    switch gesture.state {
      case .began:
        keyboardCoordinator?.suspend()
      case .ended, .cancelled, .failed:
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
          self?.keyboardCoordinator?.resume()
        }
      default:
        break
    }
  }
  @objc private func handleTapOutsideCompose() {
    guard !messageList.isContextMenuInteractionActive,
          composeView.textView.isFirstResponder else { return }
    messageList.cancelContextMenuKeyboardRestoration()
    composeView.textView.resignFirstResponder()
  }

  private func restoreComposeFocusAfterContextMenu() {
    // An emoji selection can finish the menu before its overlay sheet closes.
    // Keep the pending focus request until the picker returns the key window.
    guard !messageList.isReactionPickerPresented else { return }
    let shouldRestore = restoresComposeFocusAfterContextMenu
    restoresComposeFocusAfterContextMenu = false
    keyboardDismissTapGestureRecognizer.isEnabled = true

    // Actions that navigate or present a sheet own focus from this point on.
    guard shouldRestore,
          window?.isKeyWindow == true,
          composeView.textView.isEditable,
          let controller = findViewController(),
          !controller.isBeingDismissed,
          !controller.isMovingFromParent,
          controller.presentedViewController == nil,
          controller.navigationController?.presentedViewController == nil,
          controller.navigationController.map({ $0.topViewController === controller }) ?? true
    else {
      messageList.cancelContextMenuKeyboardRestoration()
      return
    }
    // Keyboard notifications can arrive after the menu animator completes.
    messageList.preserveContextMenuViewportForKeyboardRestoration()
    // UIKit can retain focus while temporarily hiding the keyboard for its menu.
    // Restoring the viewport is still necessary when focus itself never changed.
    guard !composeView.textView.isFirstResponder else { return }
    if !composeView.textView.becomeFirstResponder() {
      messageList.cancelContextMenuKeyboardRestoration()
    }
  }

  private func findViewController() -> UIViewController? {
    var responder: UIResponder? = self
    while let nextResponder = responder?.next {
      if let viewController = nextResponder as? UIViewController {
        return viewController
      }
      responder = nextResponder
    }
    return nil
  }
}

extension ChatContainerView: UIGestureRecognizerDelegate {
  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldReceive touch: UITouch
  ) -> Bool {
    guard gestureRecognizer === keyboardDismissTapGestureRecognizer else { return true }
    guard !messageList.isContextMenuInteractionActive else { return false }

    // A date tap owns navigation. Dismissing the keyboard on the same tap can
    // change the list's insets and cancel the scroll started by the button.
    var touchedView = touch.view
    while let view = touchedView {
      if view is TimelineDatePill || view is TimelineMessageActionsButton {
        return false
      }
      if view === messageList {
        break
      }
      touchedView = view.superview
    }
    return true
  }

  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith _: UIGestureRecognizer
  ) -> Bool {
    gestureRecognizer === keyboardDismissTapGestureRecognizer
  }
}

struct ChatViewUIKit: UIViewRepresentable {
  @Environment(Router.self) private var router
  let peerId: InlineKit.Peer
  let chatId: Int64?
  let spaceId: Int64?
  let draftMessage: DraftMessage?
  let focusMessageID: Int64?
  let focusMessageExactly: Bool
  let focusRequestRevision: Int
  let collapsedMaxId: Int64?
  var initialMessages: MessagesProgressiveViewModel.InitialState? = nil
  let isPreview: Bool
  let theme: IOSThemeSnapshot
  var onRenameThread: (() -> Bool)? = nil
  /// Set for a chat with a bot the viewer can't message.
  var noAccessNotice: BotNoAccessNotice? = nil
  var onMessageBotOwner: (Int64) -> Void = { _ in }

  func makeUIView(context _: Context) -> ChatContainerView {
    let view = ChatContainerView(
      peerId: peerId,
      chatId: chatId,
      spaceId: spaceId,
      collapsedMaxId: collapsedMaxId,
      initialMessages: initialMessages,
      isPreview: isPreview,
      theme: theme
    )
    view.onRenameThread = isPreview ? nil : onRenameThread
    configureVoicePlaybackNavigation(view)
    if !isPreview {
      // Before the draft: a chat that takes no messages restores none.
      view.setNoAccessNotice(noAccessNotice, onMessageOwner: onMessageBotOwner)
      view.loadDraftIfNeeded(draftMessage)
      view.focusMessage(
        focusMessageID, requestRevision: focusRequestRevision, requiresExactMessage: focusMessageExactly
      )
    }

    return view
  }

  func updateUIView(_ view: ChatContainerView, context _: Context) {
    view.onRenameThread = isPreview ? nil : onRenameThread
    configureVoicePlaybackNavigation(view)
    view.applyTheme(theme)
    view.setCollapsedMaxId(collapsedMaxId)
    if !isPreview {
      view.setNoAccessNotice(noAccessNotice, onMessageOwner: onMessageBotOwner)
      view.loadDraftIfNeeded(draftMessage)
      view.focusMessage(
        focusMessageID, requestRevision: focusRequestRevision, requiresExactMessage: focusMessageExactly
      )
    }
  }

  private func configureVoicePlaybackNavigation(_ view: ChatContainerView) {
    view.canPresentVoicePlaybackError = {
      router.presentedSheet == nil && router.selectedTabPath.last?.chatPeer == peerId
    }
    view.onOpenVoiceMessage = { target, scrollToMessage in
      VoicePlaybackNavigation.open(
        target, router: router, currentPeer: peerId, currentChatID: chatId,
        scrollToMessage: scrollToMessage
      )
    }
  }
}

/// A bottom scroll-edge fade under the composer: messages fade into the canvas before they reach
/// the composer glass. Plain gradients only (no blur), so it costs two layers and no offscreen pass.
/// The timeline list is not a UIScrollView, so UIKit's own `bottomEdgeEffect` cannot draw it.
///
/// It runs from `fadeHeight` above the composer to a safe-area inset below the composer's bottom: at
/// rest that is the screen's bottom; with the keyboard up it ends under the keyboard, so its height
/// does not change as the keyboard comes and goes. Both gradients are views laid out by
/// constraints, so a composer that grows or a keyboard that moves carries them inside the same
/// animation, with no gradient stops to recompute.
final class ComposeBottomEdgeView: UIView {
  struct Tuning: Equatable {
    /// How far above the composer's top the fade starts.
    var fadeHeight: CGFloat = 24
    /// Canvas alpha at the composer's top and at the edge's bottom.
    var composerTopAlpha: CGFloat = 0.5
    var bottomAlpha: CGFloat = 0.8
  }

  /// Read once per view; the timeline harness sets it to compare variants.
  static var tuning = Tuning()

  let tuning: Tuning

  var canvas: UIColor {
    didSet { updateColors() }
  }

  /// From clear to `composerTopAlpha`, `fadeHeight` tall, above the composer.
  private let topFade = GradientView()
  /// From `composerTopAlpha` to `bottomAlpha`, behind the composer and below it.
  private let bodyFade = GradientView()

  init(canvas: UIColor) {
    let tuning = Self.tuning
    self.canvas = canvas
    self.tuning = tuning
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    isUserInteractionEnabled = false
    for view in [topFade, bodyFade] {
      view.translatesAutoresizingMaskIntoConstraints = false
      view.isUserInteractionEnabled = false
      addSubview(view)
    }
    NSLayoutConstraint.activate([
      topFade.topAnchor.constraint(equalTo: topAnchor),
      topFade.leadingAnchor.constraint(equalTo: leadingAnchor),
      topFade.trailingAnchor.constraint(equalTo: trailingAnchor),
      topFade.heightAnchor.constraint(equalToConstant: tuning.fadeHeight),
      bodyFade.topAnchor.constraint(equalTo: topFade.bottomAnchor),
      bodyFade.leadingAnchor.constraint(equalTo: leadingAnchor),
      bodyFade.trailingAnchor.constraint(equalTo: trailingAnchor),
      bodyFade.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: ComposeBottomEdgeView, _: UITraitCollection) in
      view.updateColors()
    }
    updateColors()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func updateColors() {
    let color = canvas.resolvedColor(with: traitCollection)
    let top = tuning.composerTopAlpha
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    topFade.gradient.colors = [0, top].map { color.withAlphaComponent($0).cgColor }
    bodyFade.gradient.colors = [top, tuning.bottomAlpha].map { color.withAlphaComponent($0).cgColor }
    CATransaction.commit()
  }

  private final class GradientView: UIView {
    override class var layerClass: AnyClass { CAGradientLayer.self }
    // swiftlint:disable:next force_cast
    var gradient: CAGradientLayer { layer as! CAGradientLayer }
  }
}
