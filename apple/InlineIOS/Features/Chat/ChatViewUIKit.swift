import InlineIOSUI
import InlineKit
import InlineProtocol
import InlineSearch
import InlineUI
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

  private enum ComposeBottomMode {
    case safeArea
    case keyboard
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

  private lazy var messagesCollectionView: MessagesCollectionView = {
    let collectionView = MessagesCollectionView(
      peerId: peerId,
      chatId: chatId ?? 0,
      spaceId: spaceId,
      collapsedMaxId: collapsedMaxId,
      isPreview: isPreview,
      sendAnimationCoordinator: sendAnimationCoordinator,
      theme: theme,
      openAnchor: initialMessages?.openAnchor ?? .latest,
      unreadFetchBoundary: initialMessages?.uncachedUnreadBoundary,
      viewModel: MessagesSectionedViewModel(
        peer: peerId,
        chatId: chatId,
        reversed: true,
        initialState: initialMessages,
        collapsedMaxId: collapsedMaxId
      )
    )
    if !isPreview {
      collectionView.onContextMenuWillDisplay = { [weak self] in
        guard let self else { return }
        restoresComposeFocusAfterContextMenu = restoresComposeFocusAfterContextMenu
          || composeView.textView.isFirstResponder
        // Cancel an already-tracking background tap as well as rejecting new
        // taps. Otherwise the long-press touch-up can dismiss the keyboard.
        keyboardDismissTapGestureRecognizer.isEnabled = false
      }
      collectionView.onContextMenuDidEnd = { [weak self] in
        self?.restoreComposeFocusAfterContextMenu()
      }
      collectionView.onScrollAffordanceChanged = { [weak self] state in
        self?.setScrollButtonShown(state.isVisible)
        self?.scrollButton.setCount(state.unreadCount)
      }
      collectionView.onVisibleMessagesChanged = { [weak self] ids in
        guard let navigator = self?.activityNavigator else { return }
        if let ids {
          navigator.noteVisible(messageIds: ids)
        } else {
          navigator.clearVisible()
        }
      }
    }
    collectionView.translatesAutoresizingMaskIntoConstraints = false
    return collectionView
  }()

  /// The message list: the collection view, or the timeline behind its switch.
  private lazy var messageList: any ChatMessageListHosting = {
    guard usesTimeline else { return messagesCollectionView }
    let timeline = TimelineMessagesView(
      peer: peerId, chatId: chatId, spaceId: spaceId, initialState: initialMessages,
      collapsedMaxId: collapsedMaxId, theme: theme, isPreview: isPreview
    )
    timeline.sendAnimationCoordinator = sendAnimationCoordinator
    timeline.isKeyboardVisible = { [weak self] in (self?.keyboardCoordinator?.height ?? 0) > 0 }
    // As for the collection view: the composer gets its focus back after the menu, and a tap that
    // puts the keyboard away waits while it is open.
    timeline.onContextMenuWillDisplay = { [weak self] in
      guard let self else { return }
      restoresComposeFocusAfterContextMenu = restoresComposeFocusAfterContextMenu
        || composeView.textView.isFirstResponder
      keyboardDismissTapGestureRecognizer.isEnabled = false
    }
    timeline.onContextMenuDidEnd = { [weak self] in
      self?.restoreComposeFocusAfterContextMenu()
    }
    timeline.canBeginPicking = { [weak self] in self?.composerCanGiveUpItsPlace() == true }
    timeline.onPickedChange = { [weak self] in self?.pickedMessagesChanged($0) }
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

  // MARK: - Timeline keyboard (one owner)

  private let usesTimeline: Bool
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
  private lazy var composeEdgeView = ComposeBottomEdgeView(canvas: theme.chatBottom.uiColor)
  /// Made when a chat background is first on.
  private var backgroundView: ChatBackgroundView?
  /// The edge ends a safe-area inset below the composer: the screen's bottom at rest, under the
  /// keyboard while it is up.
  private lazy var composeEdgeBottomConstraint = composeEdgeView.bottomAnchor.constraint(
    equalTo: composeContainerView.bottomAnchor,
    constant: safeAreaInsets.bottom
  )

  private func installTimelineKeyboard() {
    let coordinator = KeyboardCoordinator(view: self)
    // As the collection view's composer followed the keyboard layout guide: on iPad it rides on an
    // undocked or split keyboard.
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
      // The matches put the keyboard away themselves as they scroll.
      guard let self, search?.results.isHidden != false else { return false }
      return messageList.bounds.contains(messageList.convert(point, from: nil))
    }
    coordinator.sharesDrag = { [weak self] other in
      (self?.messageList as? TimelineMessagesView)?.list.panGestureRecognizer === other
    }
    coordinator.onChange = { [weak self] change in self?.applyKeyboard(change) }
    keyboardCoordinator = coordinator
  }

  /// The composer and the list's bottom inset move here, together, and nowhere else.
  private func applyKeyboard(_ change: KeyboardChange) {
    composeSkirt.backgroundColor = theme.chatBottom.uiColor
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
    guard usesTimeline, bounds.height > 0 else { return }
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
    messageList.setInitialComposeHeight(view.composeHeightConstraint.constant)
    view.onHeightChange = { [weak self] newHeight, animation in
      self?.handleComposeViewHeightChange(newHeight, animation: animation)
    }
    view.onNeedsPlace = { [weak self] in self?.giveComposerItsPlace() }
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

  private var usesIOS27KeyboardWorkaround: Bool {
    if #available(iOS 27.0, *) {
      return true
    }
    return false
  }

  private lazy var keyboardTrackingAccessoryView: KeyboardTrackingAccessoryView = {
    let view = KeyboardTrackingAccessoryView()
    view.onFrameChange = { [weak self] view in
      self?.updateComposeForKeyboardAccessory(view)
    }
    return view
  }()

  private var composeContainerViewBottomConstraint: NSLayoutConstraint?
  private var composeBottomMode: ComposeBottomMode = .safeArea
  private var isComposeKeyboardVisible = false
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
    theme: IOSThemeSnapshot,
    usesTimeline: Bool = false
  ) {
    self.usesTimeline = usesTimeline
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
      setupObservers()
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
      resetComposeToSafeAreaIfKeyboardClosed()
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
    reportComposeBottomOffsetIfNeeded()
    updateSearchInset()
    if usesTimeline, !isApplyingKeyboard {
      // The composer grew or the size changed: the list follows inside whatever animation this
      // layout pass belongs to, on the composer's own curve (`UIView.animate`, ease-in-out).
      reportComposeArea(.inherited(by: composeContainerView.layer))
    }
  }

  /// On iPad the compose's laid-out position is the only reliable keyboard signal: the
  /// hardware keyboard shortcut bar and undocked keyboards report notification frames that
  /// disagree with it. The list reserves exactly the space the compose occupies.
  private func reportComposeBottomOffsetIfNeeded() {
    guard !usesTimeline, traitCollection.userInterfaceIdiom == .pad, !isPreview, window != nil, bounds.height > 0
    else { return }
    let offset = max(0, bounds.maxY - composeContainerView.frame.maxY)
    guard offset.isFinite else { return }
    messageList.setComposeBottomOffset(offset)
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
      updateBottomBar()
      return
    }
    let bar = noAccessBar ?? makeNoAccessBar()
    bar.update(notice, onMessageOwner: onMessageOwner)
    guard !isBlockedByBotAccess else { return }
    isBlockedByBotAccess = true
    // Typing must not land in a composer nobody can see.
    composeView.textView.resignFirstResponder()
    updateBottomBar()
  }

  /// One of three stands at the bottom: search while it is open, else the notice, else the composer.
  private func updateBottomBar() {
    let isReplaced = search != nil || selectionBar != nil
    noAccessBar?.isHidden = isReplaced || !isBlockedByBotAccess
    composeView.isHidden = isReplaced || isBlockedByBotAccess
    composeView.isUserInteractionEnabled = !composeView.isHidden
    composeView.takesMessages = !isBlockedByBotAccess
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

  // MARK: - Search in this chat

  private var search: ChatSearchSession?
  /// The last request handled; a rebuilt chat does not reopen its search.
  private var searchRequest = 0

  /// Opens search when `revision` moves on from the one the chat was built with.
  func requestSearch(revision: Int, isInitial: Bool = false) {
    guard searchRequest != revision else { return }
    searchRequest = revision
    if !isInitial { beginSearch() }
  }

  /// Puts the search field in the composer's place, or goes back to it when search is already open.
  func beginSearch() {
    guard !isPreview else { return }
    if let search {
      search.bar.focus()
      return
    }
    guard composerCanGiveUpItsPlace() else { return }
    (messageList as? TimelineMessagesView)?.endPicking()

    let session = ChatSearchSession(
      model: InChatSearchViewModel(db: .shared, peer: peerId, collapsedMaxId: collapsedMaxId),
      background: theme.chatCanvas.uiColor,
      jump: { [weak self] messageId in self?.messageList.scrollToMessageWhenAvailable(messageId) },
      onClose: { [weak self] in self?.endSearch() }
    )
    session.onShowsResultsChange = { [weak self] in self?.showSearchResults($0) }
    let results = session.results
    let bar = session.bar
    // Under the composer's edge fade, so matches fade out before the field as messages do.
    insertSubview(results, belowSubview: composeEdgeView)
    insertSubview(bar, aboveSubview: composeView)
    // The composer keeps its place in the layout, as under the bot notice.
    NSLayoutConstraint.activate([
      results.topAnchor.constraint(equalTo: topAnchor),
      results.bottomAnchor.constraint(equalTo: bottomAnchor),
      results.leadingAnchor.constraint(equalTo: leadingAnchor),
      results.trailingAnchor.constraint(equalTo: trailingAnchor),
      bar.leadingAnchor.constraint(equalTo: composeView.leadingAnchor),
      bar.trailingAnchor.constraint(equalTo: composeView.trailingAnchor),
      bar.bottomAnchor.constraint(equalTo: composeView.bottomAnchor),
    ])
    search = session
    updateBottomBar()
    UIView.performWithoutAnimation { layoutIfNeeded() }
    // Taking the keyboard from the composer keeps it up, with no drop and rise.
    bar.focus()
  }

  /// A voice message being recorded has its controls in the composer.
  private func composerCanGiveUpItsPlace() -> Bool {
    guard composeView.isVoiceActive else { return true }
    ToastManager.shared.showToast(
      String(localized: "Finish your voice message first"), type: .info, systemImage: "waveform"
    )
    return false
  }

  private func endSearch() {
    guard let session = search else { return }
    search = nil
    session.end()
    session.bar.removeFromSuperview()
    session.results.removeFromSuperview()
    showMessages(true)
    updateBottomBar()
  }

  /// A reply, an edit, a forward or text put in the draft continues in the composer.
  private func giveComposerItsPlace() {
    guard !isBlockedByBotAccess else { return }
    endSearch()
    (messageList as? TimelineMessagesView)?.endPicking()
  }

  private func showSearchResults(_ shows: Bool) {
    guard let results = search?.results else { return }
    showMessages(!shows)
    updateSearchInset()
    guard window != nil else {
      results.isHidden = !shows
      return
    }
    UIView.transition(with: results, duration: 0.15, options: [.transitionCrossDissolve, .allowUserInteraction]) {
      results.isHidden = !shows
    }
  }

  /// The matches cover the messages: none are read, the buttons that move through them go, and VoiceOver
  /// passes them by.
  private func showMessages(_ shows: Bool) {
    messageList.isCovered = !shows
    for button in [scrollButton, mentionButton, reactionButton] { button.isHidden = !shows }
    messageList.accessibilityElementsHidden = !shows
    pinnedHeaderView.accessibilityElementsHidden = !shows
  }

  private func updateSearchInset() {
    guard let search else { return }
    search.results.setBottomInset(max(0, bounds.maxY - search.bar.frame.minY))
  }

  // MARK: - Picking messages

  private var selectionBar: ChatSelectionBarView?

  /// The list picks the messages; the bar with what to do with them takes the composer's place.
  private func pickedMessagesChanged(_ picked: PickedMessages?) {
    guard let picked, let timeline = messageList as? TimelineMessagesView else {
      guard let bar = selectionBar else { return }
      selectionBar = nil
      updateBottomBar()
      UIView.animate(withDuration: 0.18, animations: { bar.alpha = 0 }) { _ in bar.removeFromSuperview() }
      return
    }
    let bar = selectionBar ?? makeSelectionBar(for: timeline)
    bar.update(
      count: picked.count, canCopy: picked.messages.contains { $0.message.hasText },
      canDelete: timeline.canDeletePicked
    )
  }

  private func makeSelectionBar(for timeline: TimelineMessagesView) -> ChatSelectionBarView {
    endSearch()
    // The menu that started this gives the composer nothing back.
    restoresComposeFocusAfterContextMenu = false
    messageList.cancelContextMenuKeyboardRestoration()
    composeView.textView.resignFirstResponder()
    let bar = ChatSelectionBarView()
    bar.onClose = { [weak timeline] in timeline?.endPicking() }
    bar.onCopy = { [weak timeline] in timeline?.copyPicked() }
    bar.onForward = { [weak timeline] in timeline?.forwardPicked() }
    bar.onDelete = { [weak timeline] in timeline?.deletePicked() }
    insertSubview(bar, aboveSubview: composeView)
    NSLayoutConstraint.activate([
      bar.leadingAnchor.constraint(equalTo: composeView.leadingAnchor),
      bar.trailingAnchor.constraint(equalTo: composeView.trailingAnchor),
      bar.bottomAnchor.constraint(equalTo: composeView.bottomAnchor),
    ])
    selectionBar = bar
    updateBottomBar()
    UIView.performWithoutAnimation {
      bar.alpha = 0
      layoutIfNeeded()
    }
    UIView.animate(withDuration: 0.18) { bar.alpha = 1 }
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
  /// The harness's stand-in for picking the newest messages.
  func debugPick(_ count: Int) {
    (messageList as? TimelineMessagesView)?.debugPick(count)
  }

  /// The harness's stand-in for typing in the search field.
  func debugSearch(_ text: String) {
    beginSearch()
    search?.bar.debugType(text)
  }

  /// The harness's stand-in for a DM peer's focus status: the line under the newest message.
  func debugSetStatusNotice(_ text: String?) {
    (messageList as? TimelineMessagesView)?.viewModel.rowFeed.setStatusNotice(text)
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
    search?.collapsedMaxId = collapsedMaxId
  }

  func applyTheme(_ theme: IOSThemeSnapshot) {
    guard self.theme != theme else { return }
    self.theme = theme
    backgroundColor = theme.chatCanvas.uiColor
    tintColor = theme.primary.uiColor
    composeView.tintColor = theme.primary.uiColor
    composeEdgeView.canvas = theme.chatBottom.uiColor
    updateBackground()
    search?.results.backgroundColor = theme.chatCanvas.uiColor
    pinnedHeaderView.tintColor = theme.primary.uiColor
    scrollButton.tintColor = theme.primary.uiColor
    messageList.applyTheme(theme)
  }

  private func updateBackground() {
    guard theme.background != nil || backgroundView != nil else { return }
    let view = backgroundView ?? {
      let view = ChatBackgroundView()
      view.frame = bounds
      view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      insertSubview(view, at: 0)
      backgroundView = view
      return view
    }()
    view.show(theme.background)
  }

  private var mentionCompletionHeightConstraint: NSLayoutConstraint!

  private func setupViews() {
    backgroundColor = theme.chatCanvas.uiColor
    tintColor = theme.primary.uiColor
    updateBackground()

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

    if usesTimeline {
      installTimelineKeyboard()
      insertSubview(composeSkirt, belowSubview: composeContainerView)
      NSLayoutConstraint.activate([
        composeSkirt.topAnchor.constraint(equalTo: composeContainerView.bottomAnchor),
        composeSkirt.leadingAnchor.constraint(equalTo: leadingAnchor),
        composeSkirt.trailingAnchor.constraint(equalTo: trailingAnchor),
        composeSkirt.heightAnchor.constraint(equalToConstant: 700),
      ])
    } else if usesIOS27KeyboardWorkaround {
      composeView.textView.setKeyboardTrackingAccessoryView(keyboardTrackingAccessoryView)
    } else {
      keyboardLayoutGuide.followsUndockedKeyboard = true
    }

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
          constant: composeEdgeView.tuning.fadeInset - composeEdgeView.tuning.fadeHeight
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

  private func setupObservers() {
    if usesTimeline {
      // The keyboard coordinator is the only keyboard observer of this screen.
    } else if usesIOS27KeyboardWorkaround {
      NotificationCenter.default.addObserver(
        self,
        selector: #selector(keyboardFrameWillChange),
        name: UIResponder.keyboardWillChangeFrameNotification,
        object: nil
      )
      NotificationCenter.default.addObserver(
        self,
        selector: #selector(keyboardFrameDidChange),
        name: UIResponder.keyboardDidChangeFrameNotification,
        object: nil
      )
    } else {
      NotificationCenter.default.addObserver(
        self,
        selector: #selector(keyboardWillShow),
        name: UIResponder.keyboardWillShowNotification,
        object: nil
      )
      NotificationCenter.default.addObserver(
        self,
        selector: #selector(keyboardWillHide),
        name: UIResponder.keyboardWillHideNotification,
        object: nil
      )
    }

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(applicationDidBecomeActive),
      name: UIApplication.didBecomeActiveNotification,
      object: nil
    )
  }

  @objc private func keyboardWillShow(_ notification: Notification) {
    guard !usesIOS27KeyboardWorkaround else {
      return
    }

    let duration = notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0

    guard isBottomFieldFocused else {
      animateComposeSafeAreaReset(duration: duration, options: .curveEaseIn)
      return
    }

    UIView.animate(
      withDuration: duration,
      delay: 0,
      options: .curveEaseOut
    ) {
      self.isComposeKeyboardVisible = true
      self.setComposeContainerBottom(to: self.keyboardLayoutGuide.topAnchor, mode: .keyboard)
      self.layoutIfNeeded()
    }
  }

  @objc private func keyboardWillHide(_ notification: Notification) {
    guard !usesIOS27KeyboardWorkaround else {
      return
    }

    let duration = notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
    animateComposeSafeAreaReset(duration: duration, options: .curveEaseIn)
  }

  @objc private func applicationDidBecomeActive() {
    DispatchQueue.main.async { [weak self] in
      self?.resetComposeToSafeAreaIfKeyboardClosed()
    }
  }

  @objc private func keyboardFrameWillChange(_ notification: Notification) {
    updateComposeForKeyboardFrame(notification, animated: true)
  }

  @objc private func keyboardFrameDidChange(_ notification: Notification) {
    updateComposeForKeyboardFrame(notification, animated: false)
  }

  private func updateComposeForKeyboardFrame(_ notification: Notification, animated: Bool) {
    guard usesIOS27KeyboardWorkaround,
          window != nil,
          let keyboardFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
    else {
      return
    }

    let isComposeFocused = isBottomFieldFocused

    if isComposeFocused {
      keyboardTrackingAccessoryView.resumeTracking()
    }

    guard var inset = keyboardOverlap(with: keyboardFrame) else {
      if !isComposeFocused {
        animateComposeSafeAreaReset(animated: animated, notification: notification)
      }
      return
    }

    // iPad: sending or reloading input views makes the hardware keyboard shortcut bar
    // briefly report a hidden keyboard while it stays on screen. The tracking accessory
    // has not moved, so its display link never corrects a reset. Trust what it measures.
    if isComposeFocused, inset <= 0.5, traitCollection.userInterfaceIdiom == .pad,
       let keyboardTop = keyboardTrackingAccessoryView.keyboardTop(in: self),
       let measuredInset = normalizedKeyboardInset(fromKeyboardTop: keyboardTop),
       measuredInset > 0.5
    {
      inset = measuredInset
    }

    let targetInset = isComposeFocused ? inset : 0
    let update = {
      guard self.setComposeKeyboardInset(targetInset) else { return }
      self.layoutIfNeeded()
    }

    guard animated,
          let duration = notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double,
          duration > 0
    else {
      UIView.performWithoutAnimation(update)
      return
    }

    UIView.animate(
      withDuration: duration,
      delay: 0,
      options: keyboardAnimationOptions(from: notification),
      animations: update
    )
  }

  private func updateComposeForKeyboardAccessory(_ accessoryView: KeyboardTrackingAccessoryView) {
    guard usesIOS27KeyboardWorkaround,
          window != nil,
          composeView.textView.isFirstResponder,
          let keyboardTop = accessoryView.keyboardTop(in: self)
    else {
      return
    }

    guard let inset = normalizedKeyboardInset(fromKeyboardTop: keyboardTop) else { return }
    UIView.performWithoutAnimation {
      guard self.setComposeKeyboardInset(inset) else { return }
      self.layoutIfNeeded()
    }
  }

  private func keyboardOverlap(with keyboardFrame: CGRect) -> CGFloat? {
    guard isFinite(keyboardFrame) else { return nil }
    // Keyboard notification frames are in screen coordinates. Converting from the window
    // (`from: nil`) only matches a full-screen window.
    let keyboardFrameInView = if let screen = window?.windowScene?.screen {
      convert(keyboardFrame, from: screen.coordinateSpace)
    } else {
      convert(keyboardFrame, from: nil)
    }
    return normalizedKeyboardInset(fromKeyboardTop: keyboardFrameInView.minY)
  }

  private func normalizedKeyboardInset(fromKeyboardTop keyboardTop: CGFloat) -> CGFloat? {
    guard bounds.height > 0,
          bounds.maxY.isFinite,
          keyboardTop.isFinite
    else {
      return nil
    }

    let inset = bounds.maxY - keyboardTop
    if inset <= 0.5 {
      return 0
    }

    let maxInset = max(0, bounds.height - ComposeView.minHeight - (ComposeView.textViewVerticalMargin * 2))
    // Foreground transitions can briefly report a keyboard top at the screen edge while the keyboard is closed.
    guard inset <= maxInset else {
      return nil
    }

    return min(bounds.height, inset)
  }

  private func isFinite(_ rect: CGRect) -> Bool {
    rect.origin.x.isFinite
      && rect.origin.y.isFinite
      && rect.size.width.isFinite
      && rect.size.height.isFinite
  }

  @discardableResult
  private func setComposeKeyboardInset(_ inset: CGFloat) -> Bool {
    let didResetMode = setComposeContainerBottom(to: safeAreaLayoutGuide.bottomAnchor, mode: .safeArea)
    let insetFromSafeArea = max(0, inset - safeAreaInsets.bottom)
    let constant = -insetFromSafeArea
    let wasKeyboardVisible = isComposeKeyboardVisible
    isComposeKeyboardVisible = inset > 0.5
    guard didResetMode || abs((composeContainerViewBottomConstraint?.constant ?? 0) - constant) > 0.5 else {
      return wasKeyboardVisible != isComposeKeyboardVisible
    }
    composeContainerViewBottomConstraint?.constant = constant
    return true
  }

  @discardableResult
  private func setComposeSafeAreaBottom() -> Bool {
    let didResetMode = setComposeContainerBottom(to: safeAreaLayoutGuide.bottomAnchor, mode: .safeArea)
    let wasKeyboardVisible = isComposeKeyboardVisible
    isComposeKeyboardVisible = false
    guard abs(composeContainerViewBottomConstraint?.constant ?? 0) > 0.5 else {
      return didResetMode || wasKeyboardVisible
    }
    composeContainerViewBottomConstraint?.constant = 0
    return true
  }

  private func resetComposeToSafeAreaIfKeyboardClosed() {
    guard window != nil, !usesTimeline else { return }
    guard !isBottomFieldFocused || !isComposeKeyboardVisible else { return }
    UIView.performWithoutAnimation {
      guard self.setComposeSafeAreaBottom() else { return }
      self.layoutIfNeeded()
    }
  }

  private func animateComposeSafeAreaReset(
    animated: Bool = true,
    duration: Double,
    options: UIView.AnimationOptions
  ) {
    let update = {
      guard self.setComposeSafeAreaBottom() else { return }
      self.layoutIfNeeded()
    }

    guard animated, duration > 0 else {
      UIView.performWithoutAnimation(update)
      return
    }

    UIView.animate(
      withDuration: duration,
      delay: 0,
      options: options,
      animations: update
    )
  }

  private func animateComposeSafeAreaReset(animated: Bool, notification: Notification) {
    let duration = notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
    animateComposeSafeAreaReset(
      animated: animated,
      duration: duration,
      options: keyboardAnimationOptions(from: notification)
    )
  }

  @discardableResult
  private func setComposeContainerBottom(to anchor: NSLayoutYAxisAnchor, mode: ComposeBottomMode) -> Bool {
    guard composeBottomMode != mode else { return false }
    composeContainerViewBottomConstraint?.isActive = false
    composeContainerViewBottomConstraint = composeContainerView.bottomAnchor.constraint(equalTo: anchor)
    composeContainerViewBottomConstraint?.isActive = true
    composeBottomMode = mode
    return true
  }

  private func keyboardAnimationOptions(from notification: Notification) -> UIView.AnimationOptions {
    var options: UIView.AnimationOptions = [.beginFromCurrentState, .allowUserInteraction]
    if let curve = notification.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber {
      options.insert(UIView.AnimationOptions(rawValue: UInt(truncating: curve) << 16))
    }
    return options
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
    } else {
      messageList.updateComposeInset(
        composeHeight: newHeight,
        animation: animation
      )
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
    if usesTimeline {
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
      return
    }
    // Dismiss keyboard as soon as back-swipe begins and guard against auto-refocus after cancel.
    switch gesture.state {
    case .began:
      messageList.cancelContextMenuKeyboardRestoration()
      search?.bar.unfocus()
      composeView.textView.isEditable = false
      composeView.textView.resignFirstResponder()

    case .ended, .cancelled, .failed:
      // Briefly disable editing so the system doesn't restore the first responder on cancellation.
      // Less than 0.3 s does not work.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
        guard let self else { return }
        composeView.textView.isEditable = true
      }

    default:
      break
    }
  }

  @objc private func handleTapOutsideCompose() {
    guard !messageList.isContextMenuInteractionActive, isBottomFieldFocused else { return }
    messageList.cancelContextMenuKeyboardRestoration()
    search?.bar.unfocus()
    composeView.textView.resignFirstResponder()
  }

  /// The field at the bottom of the chat, the composer's or search's, has the keyboard.
  var isBottomFieldFocused: Bool {
    composeView.textView.isFirstResponder || search?.bar.isFieldFocused == true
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

private final class KeyboardTrackingAccessoryView: UIView {
  var onFrameChange: ((KeyboardTrackingAccessoryView) -> Void)?

  private var displayLink: CADisplayLink?
  private var lastScreenMaxY: CGFloat?

  override init(frame: CGRect) {
    super.init(frame: CGRect(origin: frame.origin, size: CGSize(width: frame.width, height: 1)))
    backgroundColor = .clear
    isUserInteractionEnabled = false
    autoresizingMask = [.flexibleWidth]
  }

  convenience init() {
    self.init(frame: CGRect(x: 0, y: 0, width: 0, height: 1))
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    stopDisplayLink()
  }

  override var intrinsicContentSize: CGSize {
    CGSize(width: UIView.noIntrinsicMetric, height: 1)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()

    if window == nil {
      stopDisplayLink()
      lastScreenMaxY = nil
    } else {
      resumeTracking()
    }
  }

  func resumeTracking() {
    guard window != nil else { return }
    startDisplayLink()
    _ = notifyIfNeeded(force: true)
  }

  func keyboardTop(in ownerView: UIView) -> CGFloat? {
    guard let screenFrame = currentScreenFrame() else { return nil }
    let frameInOwner = ownerView.convert(screenFrame, from: nil)
    return frameInOwner.maxY
  }

  private func startDisplayLink() {
    guard displayLink == nil else { return }
    let link = CADisplayLink(target: self, selector: #selector(displayLinkTick))
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  private func stopDisplayLink() {
    displayLink?.invalidate()
    displayLink = nil
  }

  @objc private func displayLinkTick() {
    notifyIfNeeded()
  }

  @discardableResult
  private func notifyIfNeeded(force: Bool = false) -> Bool {
    guard let screenFrame = currentScreenFrame() else { return false }
    let screenMaxY = screenFrame.maxY
    guard force || abs(screenMaxY - (lastScreenMaxY ?? .greatestFiniteMagnitude)) > 0.5 else { return false }
    lastScreenMaxY = screenMaxY
    onFrameChange?(self)
    return true
  }

  private func currentScreenFrame() -> CGRect? {
    guard let window else { return nil }

    // The model frame can lag during interactive keyboard movement; sample presentation instead.
    let currentLayer = layer.presentation() ?? layer
    let frameInWindow = currentLayer.convert(currentLayer.bounds, to: window.layer)
    return window.convert(frameInWindow, to: nil)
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
      if view is DateSeparatorView || view is TimelineDatePill {
        return false
      }
      if let cell = view as? MessageCollectionViewCell,
         cell.isMessageActionsButton(at: touch.location(in: cell)) {
        return false
      }
      if view is TimelineMessageActionsButton {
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
  /// Moves on each time the user asks to search this chat.
  var searchRequestRevision = 0
  /// The new message list, read when the chat is built.
  var usesTimeline = TimelineFeature.isEnabled(allowsOverride: SettingsBuildAudience.showsDebugTools)

  func makeUIView(context _: Context) -> ChatContainerView {
    // A preview opens at the latest messages, and so does a chat opened for one message: it goes to that
    // message, which is usually among them.
    let opensAtPlace = !isPreview && focusMessageID == nil
    let view = ChatContainerView(
      peerId: peerId,
      chatId: chatId,
      spaceId: spaceId,
      collapsedMaxId: collapsedMaxId,
      // Nothing read ahead: read here, once per chat shown, so it still opens at its unread line or saved
      // place in the first frame.
      initialMessages: initialMessages ?? (opensAtPlace ? ChatOpenPreparation.readNow(peer: peerId) : nil),
      isPreview: isPreview,
      theme: theme,
      usesTimeline: usesTimeline
    )
    view.onRenameThread = isPreview ? nil : onRenameThread
    configureVoicePlaybackNavigation(view)
    if !isPreview {
      view.requestSearch(revision: searchRequestRevision, isInitial: true)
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
      view.requestSearch(revision: searchRequestRevision)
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
/// The fade from clear is `fadeHeight` tall and starts behind the composer, `fadeInset` below its
/// top, so only the rest reaches over the chat. It eases in, flat where it starts and where it
/// meets the part behind the composer, so neither end shows as a line across a photo. The edge
/// ends a safe-area inset below the composer's bottom: at rest that is the screen's bottom; with
/// the keyboard up it ends under the keyboard, so its height does not change as the keyboard comes
/// and goes. Both gradients are views laid out by constraints, so a composer that grows or a
/// keyboard that moves carries them inside the same animation, with no gradient stops to recompute.
final class ComposeBottomEdgeView: UIView {
  struct Tuning: Equatable {
    /// How tall the fade from clear is.
    var fadeHeight: CGFloat = 48
    /// How much of the fade sits behind the composer, below its top.
    var fadeInset: CGFloat = 32
    /// Canvas alpha where the fade ends and at the edge's bottom, in light mode, before the extra
    /// below.
    var fadeEndAlpha: CGFloat = 0.25
    var bottomAlpha: CGFloat = 0.55
    /// The same in dark mode, stronger so a draft stays legible over bright photos.
    var darkFadeEndAlpha: CGFloat = 0.4
    var darkBottomAlpha: CGFloat = 0.7
    /// How much stronger the fade gets behind the composer, on top of `fadeEndAlpha`, so a message
    /// right behind the text field doesn't compete with the placeholder. It grows from nothing at the
    /// composer's top and starts flat there, so the part above the composer stays as it is.
    var composerExtraAlpha: CGFloat = 0.22
    var darkComposerExtraAlpha: CGFloat = 0
  }

  /// Read once per view; the timeline harness sets it to compare variants.
  static var tuning = Tuning()

  let tuning: Tuning

  var canvas: UIColor {
    didSet { updateColors() }
  }

  /// From clear to `fadeEndAlpha` plus the extra, `fadeHeight` tall, `fadeInset` of it behind the
  /// composer.
  private let topFade = GradientView()
  /// From there to `bottomAlpha`, the rest of the way down.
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
    let dark = traitCollection.userInterfaceStyle == .dark
    let end = dark ? tuning.darkFadeEndAlpha : tuning.fadeEndAlpha
    let bottom = dark ? tuning.darkBottomAlpha : tuning.bottomAlpha
    let extra = dark ? tuning.darkComposerExtraAlpha : tuning.composerExtraAlpha
    // Where the composer's top falls along the fade, 0 at its start and 1 at its end. With no part
    // of the fade behind the composer the extra starts below it, with the rest of the way down.
    let composerTop = tuning.fadeHeight > 0
      ? min(max((tuning.fadeHeight - tuning.fadeInset) / tuning.fadeHeight, 0), 1) : 1
    let extraInFade = composerTop < 1 ? extra : 0
    let behindComposer: (CGFloat) -> CGFloat = { t in
      t > composerTop ? Self.smoothstep((t - composerTop) / (1 - composerTop)) : 0
    }
    let fadeEnd = end + extraInFade
    let edgeBottom = bottom + extra
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    // Evenly spaced stops (no locations), each layer's own; a taller composer only stretches them.
    // Smoothstep for the fade, the extra eased in behind the composer, then an ease-in that starts
    // as flat as the fade ends.
    topFade.gradient.colors = Self.stops { end * Self.smoothstep($0) + extraInFade * behindComposer($0) }
      .map { color.withAlphaComponent($0).cgColor }
    bodyFade.gradient.colors = Self.stops { fadeEnd + (edgeBottom - fadeEnd) * $0 * $0 }
      .map { color.withAlphaComponent($0).cgColor }
    CATransaction.commit()
  }

  private static func smoothstep(_ t: CGFloat) -> CGFloat { t * t * (3 - 2 * t) }

  private static func stops(_ alpha: (CGFloat) -> CGFloat) -> [CGFloat] {
    let count = 12
    return (0 ..< count).map { alpha(CGFloat($0) / CGFloat(count - 1)) }
  }

  private final class GradientView: UIView {
    override class var layerClass: AnyClass { CAGradientLayer.self }
    // swiftlint:disable:next force_cast
    var gradient: CAGradientLayer { layer as! CAGradientLayer }
  }
}
