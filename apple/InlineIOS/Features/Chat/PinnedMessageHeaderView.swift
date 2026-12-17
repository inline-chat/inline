import Combine
import GRDB
import InlineKit
import InlineIOSUI
import Logger
import SwiftUI
import Translation
import UIKit

final class PinnedMessageHeaderView: UIView {
  private enum Constants {
    static let horizontalPadding: CGFloat = 8
    static let contentVerticalPadding: CGFloat = 4
    static let backgroundTopInset: CGFloat = 8
    static let backgroundBottomInset: CGFloat = 8
    static let contentSpacing: CGFloat = 8
    static let stripeLeadingInset: CGFloat = 12
    static let stripeWidth: CGFloat = 2
    static let stripeTextSpacing: CGFloat = 6
    static let closeButtonSize: CGFloat = max(44, EmbedMessageView.height)
    static let transitionDuration: TimeInterval = 0.28
    static let voiceHiddenTransform = CGAffineTransform(translationX: 0, y: -8).scaledBy(x: 0.94, y: 0.94)
  }

  static let preferredHeight: CGFloat = max(EmbedMessageView.height, Constants.closeButtonSize)
    + (Constants.contentVerticalPadding * 2)
    + Constants.backgroundTopInset
    + Constants.backgroundBottomInset

  var onHeightChange: ((CGFloat) -> Void)? {
    didSet { onHeightChange?(currentPreferredHeight) }
  }
  var onOpenMessage: ((Int64) -> Void)?
  var onOpenVoiceMessage: ((AudioPlaybackOpenTarget) -> Void)?
  var onPlaybackError: ((String) -> Void)?

  private let peerId: Peer
  private let chatId: Int64
  private let log = Log.scoped("PinnedMessageHeaderView")

  private var pinnedMessageObservation: AnyCancellable?
  private var messageObservation: AnyCancellable?
  private var bar = PinnedMessageBar()
  private var currentMessageId: Int64? { bar.displayedMessageId }
  private var isVoiceVisible = false
  private var presentationGeneration = 0
  private var audioObservations: Set<AnyCancellable> = []

  private lazy var voiceHostingController: UIHostingController<VoicePlaybackPill> = {
    let controller = UIHostingController(rootView: VoicePlaybackPill { [weak self] target in
      self?.onOpenVoiceMessage?(target)
    })
    controller.safeAreaRegions = []
    controller.view.backgroundColor = .clear
    controller.view.translatesAutoresizingMaskIntoConstraints = false
    return controller
  }()

  private let backgroundView: UIView = {
    let view = UIView()
    view.translatesAutoresizingMaskIntoConstraints = false
    return view
  }()

  private lazy var primaryButton: UIButton = {
    let button = UIButton(type: .system)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.accessibilityLabel = String(localized: "Open pinned message")
    button.accessibilityHint = String(localized: "Jumps to the pinned message in this chat")
    button.addTarget(self, action: #selector(primaryTapped), for: .touchUpInside)

    if #available(iOS 26.0, *) {
      var configuration = UIButton.Configuration.glass()
      configuration.contentInsets = .zero
      configuration.cornerStyle = .capsule
      button.configuration = configuration
    } else {
      var configuration = UIButton.Configuration.plain()
      configuration.contentInsets = .zero
      button.configuration = configuration
    }
    return button
  }()

  private lazy var fallbackMaterialView: UIVisualEffectView = {
    let view = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
    view.translatesAutoresizingMaskIntoConstraints = false
    view.isUserInteractionEnabled = false
    view.layer.cornerCurve = .continuous
    view.layer.masksToBounds = true
    return view
  }()

  private var didStartObservation = false
  private var backgroundViewTopConstraint: NSLayoutConstraint?
  private var closeButtonHeightConstraint: NSLayoutConstraint?
  private var voiceHeightConstraint: NSLayoutConstraint?
  private var embedLeadingConstraint: NSLayoutConstraint?

  private let stripeView: PinnedMessageStripeView = {
    let view = PinnedMessageStripeView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.isHidden = true
    return view
  }()

  private lazy var embedView: EmbedMessageView = {
    let view = EmbedMessageView()
    view.translatesAutoresizingMaskIntoConstraints = false
    view.isUserInteractionEnabled = false
    view.accessibilityElementsHidden = true
    view.showsBackground = false
    view.showsLeadingBar = false
    view.textLeadingPadding = Constants.horizontalPadding
    view.textTrailingPadding = Constants.horizontalPadding
    return view
  }()

  private lazy var closeButton: UIButton = {
    let button = UIButton(type: .system)
    let config = UIImage.SymbolConfiguration(pointSize: 13, weight: .regular)
    button.setImage(UIImage(systemName: "xmark", withConfiguration: config), for: .normal)
    button.tintColor = .secondaryLabel
    button.accessibilityLabel = String(localized: "Unpin message")
    button.accessibilityHint = String(localized: "Removes this message from the pinned header")
    button.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
    button.translatesAutoresizingMaskIntoConstraints = false
    return button
  }()

  private lazy var pinnedListMenu = UIMenu(children: [
    UIDeferredMenuElement.uncached { [weak self] completion in
      completion(self?.pinnedListMenuElements() ?? [])
    },
  ])

  init(peerId: Peer, chatId: Int64, showsVoicePlayback: Bool = true) {
    self.peerId = peerId
    self.chatId = chatId
    super.init(frame: .zero)
    setupViews()
    setupConstraints()
    updateHeaderPresentation(animated: false)
    if showsVoicePlayback { observeAudioPlayback() }
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: PinnedMessageHeaderView, _: UITraitCollection) in
      view.voiceHeightConstraint?.constant = VoicePlaybackPill.preferredHeight(compatibleWith: view.traitCollection)
      view.updateHeaderPresentation()
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func setupViews() {
    translatesAutoresizingMaskIntoConstraints = false
    backgroundColor = .clear
    isHidden = true
    backgroundView.isHidden = true
    backgroundView.alpha = 0
    voiceHostingController.view.isHidden = true
    voiceHostingController.view.alpha = 0

    backgroundView.translatesAutoresizingMaskIntoConstraints = false
    addSubview(backgroundView)
    addSubview(voiceHostingController.view)

    if #unavailable(iOS 26.0) {
      backgroundView.addSubview(fallbackMaterialView)
      NSLayoutConstraint.activate([
        fallbackMaterialView.leadingAnchor.constraint(equalTo: backgroundView.leadingAnchor),
        fallbackMaterialView.trailingAnchor.constraint(equalTo: backgroundView.trailingAnchor),
        fallbackMaterialView.topAnchor.constraint(equalTo: backgroundView.topAnchor),
        fallbackMaterialView.bottomAnchor.constraint(equalTo: backgroundView.bottomAnchor),
      ])
    }

    backgroundView.addSubview(primaryButton)
    primaryButton.addSubview(stripeView)
    primaryButton.addSubview(embedView)
    backgroundView.addSubview(closeButton)

    primaryButton.configurationUpdateHandler = { [weak self] button in
      self?.updatePrimaryPressAppearance(isHighlighted: button.isHighlighted)
    }
  }

  private func setupConstraints() {
    backgroundViewTopConstraint = backgroundView.topAnchor.constraint(
      equalTo: topAnchor,
      constant: Constants.backgroundTopInset
    )
    closeButtonHeightConstraint = closeButton.heightAnchor.constraint(equalToConstant: Constants.closeButtonSize)
    voiceHeightConstraint = voiceHostingController.view.heightAnchor.constraint(
      equalToConstant: VoicePlaybackPill.preferredHeight(compatibleWith: traitCollection)
    )
    embedLeadingConstraint = embedView.leadingAnchor.constraint(
      equalTo: primaryButton.leadingAnchor,
      constant: Constants.horizontalPadding
    )

    NSLayoutConstraint.activate([
      backgroundView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Constants.horizontalPadding),
      backgroundView.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Constants.horizontalPadding),
      backgroundViewTopConstraint!,
      backgroundView.heightAnchor.constraint(equalToConstant: VoicePlaybackPill.height),

      voiceHostingController.view.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Constants.horizontalPadding),
      voiceHostingController.view.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -Constants.horizontalPadding),
      voiceHostingController.view.topAnchor.constraint(equalTo: topAnchor, constant: Constants.backgroundTopInset),
      voiceHeightConstraint!,

      primaryButton.leadingAnchor.constraint(equalTo: backgroundView.leadingAnchor),
      primaryButton.trailingAnchor.constraint(equalTo: backgroundView.trailingAnchor),
      primaryButton.topAnchor.constraint(equalTo: backgroundView.topAnchor),
      primaryButton.bottomAnchor.constraint(equalTo: backgroundView.bottomAnchor),

      stripeView.leadingAnchor.constraint(equalTo: primaryButton.leadingAnchor, constant: Constants.stripeLeadingInset),
      stripeView.centerYAnchor.constraint(equalTo: primaryButton.centerYAnchor),
      stripeView.widthAnchor.constraint(equalToConstant: Constants.stripeWidth),
      stripeView.heightAnchor.constraint(equalToConstant: EmbedMessageView.height - 8),

      embedLeadingConstraint!,
      embedView.centerYAnchor.constraint(equalTo: primaryButton.centerYAnchor),
      embedView.heightAnchor.constraint(equalToConstant: EmbedMessageView.height),

      closeButton.leadingAnchor.constraint(equalTo: embedView.trailingAnchor, constant: Constants.contentSpacing),
      closeButton.trailingAnchor.constraint(equalTo: backgroundView.trailingAnchor, constant: -Constants.horizontalPadding),
      closeButton.centerYAnchor.constraint(equalTo: embedView.centerYAnchor),
      closeButton.widthAnchor.constraint(equalToConstant: Constants.closeButtonSize),
      closeButtonHeightConstraint!,
    ])
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if #unavailable(iOS 26.0) {
      fallbackMaterialView.layer.cornerRadius = fallbackMaterialView.bounds.height / 2
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    startObservingIfNeeded()
    if window != nil, let error = SharedAudioPlayer.shared.playbackError {
      onPlaybackError?(error)
    }
  }

  private func updatePrimaryPressAppearance(isHighlighted: Bool) {
    let animations = { [self] in
      embedView.alpha = isHighlighted ? 0.72 : 1
      embedView.transform = UIAccessibility.isReduceMotionEnabled || !isHighlighted
        ? .identity
        : CGAffineTransform(scaleX: 0.985, y: 0.985)

      if #unavailable(iOS 26.0) {
        fallbackMaterialView.alpha = isHighlighted ? 0.72 : 1
      }
    }

    guard window != nil, !UIAccessibility.isReduceMotionEnabled else {
      animations()
      return
    }

    UIView.animate(
      withDuration: 0.12,
      delay: 0,
      options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseOut],
      animations: animations
    )
  }

  private func startObservingIfNeeded() {
    guard !didStartObservation else { return }
    didStartObservation = true

    do {
      let messageIds = try AppDatabase.shared.dbWriter.read { [chatId] db in
        try Self.pinnedMessageIds(db, chatId: chatId)
      }
      // Locally known pins belong to the first frame.
      updatePinnedMessageIds(messageIds, animated: false)
    } catch {
      log.error("Failed to read pinned message state", error: error)
    }

    observePinnedMessages()
  }

  private func observeAudioPlayback() {
    let player = SharedAudioPlayer.shared
    player.$state.map { $0.item?.kind == .voice }
      .combineLatest(player.$loadingVoice.map { $0 != nil })
      .map { $0 || $1 }
      .removeDuplicates()
      .sink { [weak self] visible in
        guard let self else { return }
        isVoiceVisible = visible
        updateHeaderPresentation()
      }
      .store(in: &audioObservations)

    player.$playbackError.compactMap { $0 }
      .sink { [weak self] error in self?.onPlaybackError?(error) }
      .store(in: &audioObservations)

    NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)
      .sink { [weak self] _ in
        guard let error = SharedAudioPlayer.shared.playbackError else { return }
        self?.onPlaybackError?(error)
      }
      .store(in: &audioObservations)
  }

  /// Each pill enters and leaves on its own, so one never restarts the other's transition.
  private func updateHeaderPresentation(animated: Bool = true) {
    let hasPin = currentMessageId != nil
    let showsVoice = isVoiceVisible
    let isVisible = hasPin || showsVoice
    let voiceView: UIView = voiceHostingController.view
    let animates = animated && window != nil && !UIAccessibility.isReduceMotionEnabled
    presentationGeneration += 1
    let generation = presentationGeneration

    if isVisible {
      isHidden = false
      closeButtonHeightConstraint?.constant = Constants.closeButtonSize
    }
    if animates {
      // Place entering pills at their starting appearance before animating.
      UIView.performWithoutAnimation {
        if showsVoice, voiceView.isHidden {
          voiceView.isHidden = false
          voiceView.alpha = 0
          voiceView.transform = Constants.voiceHiddenTransform
        }
        if hasPin, backgroundView.isHidden {
          backgroundView.isHidden = false
          backgroundView.alpha = 0
        }
        layoutIfNeeded()
      }
    }

    backgroundViewTopConstraint?.constant = Constants.backgroundTopInset
      + (showsVoice ? voiceSlotHeight : 0)
    // The message list takes or gives back the space right away; only the pills animate.
    onHeightChange?(currentPreferredHeight)

    let changes = { [self] in
      voiceView.alpha = showsVoice ? 1 : 0
      voiceView.transform = showsVoice ? .identity : Constants.voiceHiddenTransform
      backgroundView.alpha = hasPin ? 1 : 0
      layoutIfNeeded()
    }
    let finish = { [self] in
      guard generation == presentationGeneration else { return }
      voiceView.isHidden = !showsVoice
      backgroundView.isHidden = !hasPin
      isHidden = !isVisible
      if !isVisible { closeButtonHeightConstraint?.constant = 0 }
    }

    guard animates else {
      changes()
      finish()
      return
    }
    UIView.animate(
      springDuration: Constants.transitionDuration,
      bounce: 0.1,
      options: [.beginFromCurrentState, .allowUserInteraction],
      animations: changes
    ) { _ in finish() }
  }

  private var currentPreferredHeight: CGFloat {
    (isVoiceVisible ? voiceSlotHeight : 0) + (currentMessageId != nil ? Self.preferredHeight : 0)
  }

  var displayedHeight: CGFloat { currentPreferredHeight }

  private var voiceSlotHeight: CGFloat {
    VoicePlaybackPill.preferredHeight(compatibleWith: traitCollection)
      + Constants.backgroundTopInset + Constants.backgroundBottomInset
  }

  private func observePinnedMessages() {
    AppDatabase.shared.warnIfInMemoryDatabaseForObservation("PinnedMessageHeaderView.pinnedMessage")
    pinnedMessageObservation = ValueObservation
      // One SQL statement over the same table every time, so a constant region: GRDB refetches it on a reader
      // after a commit that touches pinned messages, rather than on the writer inside every commit.
      .trackingConstantRegion { [chatId] db in
        try Self.pinnedMessageIds(db, chatId: chatId)
      }
      .removeDuplicates()
      .publisher(in: AppDatabase.shared.dbWriter, scheduling: .immediate)
      .receive(on: DispatchQueue.main)
      .sink(
        receiveCompletion: { [weak self] completion in
          self?.log.error("Pinned message observation failed: \(completion)")
        },
        receiveValue: { [weak self] messageIds in
          self?.updatePinnedMessageIds(messageIds)
        }
      )
  }

  private static func pinnedMessageIds(_ db: Database, chatId: Int64) throws -> [Int64] {
    try PinnedMessage
      .filter(PinnedMessage.Columns.chatId == chatId)
      .select(PinnedMessage.Columns.messageId, as: Int64.self)
      .fetchAll(db)
      .sorted()
  }

  private func updatePinnedMessageIds(_ messageIds: [Int64], animated: Bool = true) {
    var next = bar
    next.update(messageIds: messageIds)
    applyBar(next, animated: animated)
  }

  private func applyBar(_ next: PinnedMessageBar, animated: Bool = true) {
    let previousMessageId = bar.displayedMessageId
    bar = next
    updatePinCountPresentation(animated: animated)

    guard next.displayedMessageId != previousMessageId else {
      embedView.pinnedHeaderTitle = next.title
      return
    }

    messageObservation?.cancel()
    messageObservation = nil

    if let messageId = next.displayedMessageId {
      let swapsContent = animated && previousMessageId != nil && window != nil
        && !UIAccessibility.isReduceMotionEnabled
      let configure = { [self] in
        embedView.pinnedHeaderTitle = next.title
        configurePinnedContent(messageId: messageId)
      }
      if swapsContent {
        UIView.transition(
          with: embedView,
          duration: 0.18,
          options: [.transitionCrossDissolve, .beginFromCurrentState, .allowUserInteraction],
          animations: configure
        )
      } else {
        configure()
      }
      observePinnedMessageContent(messageId: messageId)
    }
    updateHeaderPresentation(animated: animated)
  }

  private func configurePinnedContent(messageId: Int64) {
    if let message = loadPinnedMessage(messageId: messageId) {
      embedView.configure(
        fullMessage: message,
        kind: .pinnedInHeader,
        outgoing: false,
        isOnlyEmoji: false,
        style: .replyBubble
      )
    } else {
      embedView.showNotLoaded(
        kind: .pinnedInHeader,
        outgoing: false,
        isOnlyEmoji: false,
        style: .replyBubble,
        messageText: String(localized: "Pinned message unavailable")
      )
      Task {
        await TargetMessagesFetcher.shared.ensureCached(peer: peerId, chatId: chatId, messageIds: [messageId])
      }
    }
  }

  /// The stripe, title and trailing button follow how many pins the chat has.
  private func updatePinCountPresentation(animated: Bool) {
    let hasSeveral = bar.count > 1
    stripeView.update(
      range: bar.visibleStripeRange,
      selectedIndex: bar.displayedIndex,
      animated: animated && window != nil && !UIAccessibility.isReduceMotionEnabled
    )
    stripeView.isHidden = !hasSeveral
    embedLeadingConstraint?.constant = hasSeveral
      ? Constants.stripeLeadingInset + Constants.stripeWidth + Constants.stripeTextSpacing - Constants.horizontalPadding
      : Constants.horizontalPadding

    if let index = bar.displayedIndex, hasSeveral {
      primaryButton.accessibilityValue = String(localized: "\(index + 1) of \(bar.count)")
    } else {
      primaryButton.accessibilityValue = nil
    }

    guard closeButton.showsMenuAsPrimaryAction != hasSeveral else { return }
    let config = UIImage.SymbolConfiguration(pointSize: 13, weight: .regular)
    closeButton.setImage(
      UIImage(systemName: hasSeveral ? "list.bullet" : "xmark", withConfiguration: config),
      for: .normal
    )
    closeButton.menu = hasSeveral ? pinnedListMenu : nil
    closeButton.showsMenuAsPrimaryAction = hasSeveral
    closeButton.accessibilityLabel = hasSeveral ? String(localized: "Pinned messages") : String(localized: "Unpin message")
    closeButton.accessibilityHint = hasSeveral
      ? "Shows all pinned messages in this chat"
      : "Removes this message from the pinned header"
  }

  private func loadPinnedMessage(messageId: Int64) -> FullMessage? {
    do {
      return try AppDatabase.shared.dbWriter.read { db in
        try FullMessageQuery()
          .filter(
            Column("messageId") == messageId && Column("chatId") == chatId
          )
          .fetchOne(db)
      }
    } catch {
      log.error("Failed to read pinned message state", error: error)
      return nil
    }
  }

  private func observePinnedMessageContent(messageId: Int64) {
    AppDatabase.shared.warnIfInMemoryDatabaseForObservation("PinnedMessageHeaderView.pinnedMessageContent")
    messageObservation = ValueObservation
      // Fetched on a reader after each commit that touches the message's tables (see
      // `FullMessageQuery.observedRegion`); `tracking { }` refetched it on the writer inside each commit.
      .tracking(regions: FullMessageQuery.observedRegion) { [chatId] db in
        try FullMessageQuery()
          .filter(
            Column("messageId") == messageId && Column("chatId") == chatId
          )
          .fetchOne(db)
      }
      // The message's tables are tracked whole, so most deliveries (a presence update, a message
      // elsewhere) leave it unchanged. Drop those off the main thread instead of reconfiguring.
      .removeDuplicates()
      .publisher(in: AppDatabase.shared.dbWriter, scheduling: .immediate)
      .receive(on: DispatchQueue.main)
      .sink(
        receiveCompletion: { [weak self] completion in
          self?.log.error("Pinned message fetch failed: \(completion)")
        },
        receiveValue: { [weak self] message in
          guard let self else { return }
          if let message {
            embedView.configure(
              fullMessage: message,
              kind: .pinnedInHeader,
              outgoing: false,
              isOnlyEmoji: false,
              style: .replyBubble
            )
          } else {
            embedView.showNotLoaded(
              kind: .pinnedInHeader,
              outgoing: false,
              isOnlyEmoji: false,
              style: .replyBubble,
              messageText: String(localized: "Pinned message unavailable")
            )
          }
        }
      )
  }

  @objc private func primaryTapped() {
    var next = bar
    guard let messageId = next.advance() else { return }
    applyBar(next)
    onOpenMessage?(messageId)
  }

  @objc private func closeTapped() {
    guard !closeButton.showsMenuAsPrimaryAction, let messageId = currentMessageId else { return }
    unpin(messageId)
  }

  private func openPin(_ messageId: Int64) {
    var next = bar
    next.show(messageId)
    guard let target = next.advance() else { return }
    applyBar(next)
    onOpenMessage?(target)
  }

  private func unpin(_ messageId: Int64) {
    Task { @MainActor [peerId] in
      do {
        _ = try await Api.realtime.send(.pinMessage(peer: peerId, messageId: messageId, unpin: true))
      } catch {
        Log.shared.error("Failed to unpin message", error: error)
      }
    }
  }

  /// One request for the whole chat, so the header clears at once instead of counting down.
  private func unpinAll() {
    Task { @MainActor [peerId] in
      do {
        _ = try await Api.realtime.send(.unpinAllMessages(peer: peerId))
      } catch {
        Log.shared.error("Failed to unpin all messages", error: error)
      }
    }
  }

  private func pinnedListMenuElements() -> [UIMenuElement] {
    let messageIds = bar.messageIds
    guard !messageIds.isEmpty else { return [] }
    let messages = loadPinnedMessages(messageIds: messageIds)
    let missing = messageIds.filter { messages[$0] == nil }
    if !missing.isEmpty {
      Task { [peerId, chatId] in
        await TargetMessagesFetcher.shared.ensureCached(peer: peerId, chatId: chatId, messageIds: missing)
      }
    }

    let pins = messageIds.reversed().map { messageId -> UIAction in
      let message = messages[messageId]
      return UIAction(
        title: message.map(Self.previewText) ?? String(localized: "Pinned message unavailable"),
        subtitle: message?.from?.shortDisplayName,
        state: messageId == bar.displayedMessageId ? .on : .off
      ) { [weak self] _ in
        self?.openPin(messageId)
      }
    }

    let unpinShown = UIAction(title: String(localized: "Unpin"), image: UIImage(systemName: "pin.slash")) { [weak self] _ in
      guard let messageId = self?.currentMessageId else { return }
      self?.unpin(messageId)
    }
    let unpinAll = UIAction(
      title: String(localized: "Unpin All \(messageIds.count) Messages"),
      image: UIImage(systemName: "pin.slash"),
      attributes: .destructive
    ) { [weak self] _ in
      self?.confirmUnpinAll()
    }

    return [
      UIMenu(options: .displayInline, children: pins),
      UIMenu(options: .displayInline, children: [unpinShown, unpinAll]),
    ]
  }

  private func confirmUnpinAll() {
    let messageIds = bar.messageIds
    guard !messageIds.isEmpty, let controller = hostViewController else { return }
    let alert = UIAlertController(
      title: String(localized: "Unpin all \(messageIds.count) messages?"),
      message: String(localized: "They'll be unpinned for everyone in this chat."),
      preferredStyle: .alert
    )
    alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
    alert.addAction(UIAlertAction(title: String(localized: "Unpin All"), style: .destructive) { [weak self] _ in
      self?.unpinAll()
    })
    controller.present(alert, animated: true)
  }

  private var hostViewController: UIViewController? {
    sequence(first: self as UIResponder, next: { $0.next })
      .first { $0 is UIViewController } as? UIViewController
  }

  private func loadPinnedMessages(messageIds: [Int64]) -> [Int64: FullMessage] {
    do {
      let messages = try AppDatabase.shared.dbWriter.read { [chatId] db in
        try FullMessageQuery()
          .filter(Column("chatId") == chatId && messageIds.contains(Column("messageId")))
          .fetchAll(db)
      }
      return Dictionary(messages.map { ($0.message.messageId, $0) }, uniquingKeysWith: { first, _ in first })
    } catch {
      log.error("Failed to read pinned messages", error: error)
      return [:]
    }
  }

  private static func previewText(_ message: FullMessage) -> String {
    let text = message.displayTextForLastMessage ?? message.message.stringRepresentationWithEmoji
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

}

/// Telegram-style position indicator: one segment per pin in chat order, the shown pin highlighted.
private final class PinnedMessageStripeView: UIView {
  private static let segmentSpacing: CGFloat = 2

  private var segmentLayers: [CALayer] = []
  private var range: Range<Int> = 0 ..< 0
  private var selectedIndex: Int?

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: PinnedMessageStripeView, _: UITraitCollection) in
      view.applyColors()
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(range: Range<Int>, selectedIndex: Int?, animated: Bool) {
    self.range = range
    self.selectedIndex = selectedIndex

    CATransaction.begin()
    CATransaction.setDisableActions(!animated)
    while segmentLayers.count < range.count {
      let segment = CALayer()
      segment.cornerRadius = 1
      layer.addSublayer(segment)
      segmentLayers.append(segment)
    }
    while segmentLayers.count > range.count {
      segmentLayers.removeLast().removeFromSuperlayer()
    }
    applyColors()
    layoutSegments()
    CATransaction.commit()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layoutSegments()
    CATransaction.commit()
  }

  override func tintColorDidChange() {
    super.tintColorDidChange()
    applyColors()
  }

  private func applyColors() {
    let color = tintColor.resolvedColor(with: traitCollection)
    for (offset, segment) in segmentLayers.enumerated() {
      let isSelected = range.lowerBound + offset == selectedIndex
      segment.backgroundColor = color.withAlphaComponent(isSelected ? 1 : 0.3).cgColor
    }
  }

  private func layoutSegments() {
    guard !segmentLayers.isEmpty else { return }
    let count = CGFloat(segmentLayers.count)
    let height = max(0, (bounds.height - Self.segmentSpacing * (count - 1)) / count)
    for (offset, segment) in segmentLayers.enumerated() {
      segment.frame = CGRect(
        x: 0,
        y: CGFloat(offset) * (height + Self.segmentSpacing),
        width: bounds.width,
        height: height
      )
    }
  }
}
