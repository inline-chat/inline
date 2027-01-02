import Auth
import ContextMenuAccessoryStructs
import InlineIOSUI
import InlineKit
import InlineUI
import Logger
import Photos
import SwiftUI
import TextProcessing
import UIKit

/// What a message's menu offers and does: the actions menu, the reaction picker, and the sheets,
/// alerts and requests behind them. Shared by both message lists; each list supplies where to
/// present, how to find the current copy of a message, and how a reaction waits for its open menu.
@MainActor
final class MessageMenuActions: NSObject {
  let peerId: Peer
  let spaceId: Int64?
  var theme: IOSThemeSnapshot

  /// The view controller sheets and alerts are presented from.
  var presenter: () -> UIViewController? = { nil }
  /// The width the reaction picker sizes itself for; 0 while there is no container to measure.
  var containerWidth: () -> CGFloat = { 0 }
  /// The message as the list holds it now, by stable id, server id or random id.
  var currentMessage: (_ stableId: Int64, _ messageId: Int64, _ chatId: Int64, _ randomId: Int64?) -> FullMessage? = {
    _, _, _, _ in nil
  }
  /// Runs a reaction toggle from an open menu, which the list keeps up until the row has it.
  var react: (_ stableId: Int64, _ toggle: () -> Void) -> Void = { _, toggle in toggle() }
  /// The window the emoji sheet goes over when a menu is open, if any.
  var emojiSheetOverWindow: () -> UIWindow? = { nil }
  /// Starts picking messages with this one; nil where the list can't.
  var select: ((FullMessage) -> Void)?
  /// The emoji sheet closed.
  var onEmojiSheetDismissed: () -> Void = {}

  private var hasLinearConnected = false
  private var linearTeamId: String?
  private var reactionPickerPresentation: ReactionEmojiPickerPresentation?

  init(peerId: Peer, spaceId: Int64?, theme: IOSThemeSnapshot) {
    self.peerId = peerId
    self.spaceId = spaceId
    self.theme = theme
    super.init()
  }

  var isReactionPickerPresented: Bool { reactionPickerPresentation != nil }

  private var validSpaceId: Int64? {
    guard let spaceId, spaceId > 0 else { return nil }
    return spaceId
  }

  // MARK: - Integrations

  /// Asks which integrations this chat can use, for the Notion and Linear actions.
  func loadIntegrations() {
    NotionTaskManager.shared.delegate = self
    let peerId = peerId
    let scopedSpaceId = peerId.isThread ? validSpaceId : nil
    Task {
      do {
        let integrations = try await InlineRPCClient.shared.integrations(
          userID: Auth.shared.getCurrentUserId() ?? 0,
          spaceID: scopedSpaceId
        )
        await NotionTaskManager.shared.checkIntegrationAccess(
          peerId: peerId,
          spaceId: scopedSpaceId,
          integrations: integrations
        )
        DispatchQueue.main.async { [weak self] in
          guard let self else { return }
          hasLinearConnected = peerId.isThread
            ? integrations.hasLinearConnected
            : (integrations.linearSpaces?.isEmpty == false)
          linearTeamId = integrations.linearTeamId
        }
      } catch {
        NotionTaskManager.shared.clearIntegrationAccess()
        DispatchQueue.main.async { [weak self] in
          self?.hasLinearConnected = false
          self?.linearTeamId = nil
        }
      }
    }
  }

  // MARK: - Menus

  /// A service row ("pinned a message", "joined") is not a message to answer or pass on, so it
  /// offers what macOS offers: Copy for a grid transcript, and Delete where allowed.
  func serviceMenu(for message: Message) -> UIMenu {
    var actions: [UIAction] = []
    if message.isGridTranscript {
      actions.append(UIAction(title: String(localized: "Copy"), image: UIImage(systemName: "square.on.square")) { _ in
        UIPasteboard.general.string = message.text ?? ""
      })
    }
    // Same rule as the gallery and Chat Info: members can't delete others' messages in a space.
    if MessageDeletePolicy.checker(peer: message.peerId)(message) {
      actions.append(UIAction(
        title: String(localized: "Delete"),
        image: UIImage(systemName: "trash"),
        attributes: .destructive
      ) { [weak self] _ in
        self?.showDeleteConfirmation(messageId: message.messageId, peerId: message.peerId, chatId: message.chatId)
      })
    }
    return UIMenu(children: actions)
  }

  /// Whether a hold on a service row opens a menu: not when it would be empty.
  func hasServiceMenu(for message: Message) -> Bool {
    message.isGridTranscript || MessageDeletePolicy.checker(peer: message.peerId)(message)
  }

  /// `includesTextCopy` is false while the custom menu offers a copy of selected text instead.
  /// `photo` is the image the row shows now; `openDocument` opens a downloaded document;
  /// `richCopy` is the row's rich body as copy blocks, when it shows one. `album` is the album
  /// `fullMessage` is an item of: Forward sends all of it, as Telegram does, and a thread is the album's.
  func actionsMenu(
    for fullMessage: FullMessage,
    in album: MessageAlbum? = nil,
    photo: @escaping () -> UIImage?,
    openDocument: (() -> Void)? = nil,
    richCopy: (() -> MessageClipboardDocument?)? = nil,
    includeReactionsAction: Bool = false,
    includesTextCopy: Bool = true,
    offersSelectText: Bool = false
  ) -> UIMenu {
    let message = fullMessage.message
    let isMessageSending = message.status == .sending
    let isMessageFailed = message.status == .failed

    var actions: [UIMenuElement] = []

    if message.hasText, includesTextCopy {
      let copyAction = UIAction(title: String(localized: "Copy"), image: UIImage(systemName: "square.on.square")) { _ in
        // A rich body copies its blocks, so headings, lists, code and tables keep their shape.
        if let document = richCopy?(), MessageClipboard.write(document) { return }
        guard let text = fullMessage.displayText else {
          UIPasteboard.general.string = message.text
          return
        }
        MessageTextPasteboard.copy(
          text: text,
          entities: fullMessage.translationEntities ?? message.entities
        )
      }
      actions.append(copyAction)
    }

    // Where the menu can't select in place (text still streaming in, older rows), a sheet
    // offers the text to select from instead.
    if offersSelectText, message.hasText, let text = fullMessage.displayText ?? message.text {
      let entities = fullMessage.translationEntities ?? message.entities
      let canQuote = !message.isServiceMessage && !isMessageSending && !isMessageFailed
      actions.append(UIAction(
        title: String(localized: "Select Text"),
        image: UIImage(systemName: "selection.pin.in.out")
      ) { [weak self] _ in
        guard let presenter = self?.presenter() else { return }
        let sheet = MessageSelectTextSheet.make(
          text: text,
          entities: entities,
          onQuote: canQuote ? { selected in
            ChatState.shared.quote(
              peer: message.peerId,
              id: message.messageId,
              markdown: MessageMarkdown.quoteLines(selected)
            )
          } : nil
        )
        presenter.present(sheet, animated: true)
      })
    }

    let hasPhoto = fullMessage.photoInfo != nil
    let copyPhotoAction = UIAction(
      title: String(localized: "Copy Photo"),
      image: UIImage(systemName: "doc.on.clipboard")
    ) { _ in
      let copy = { (image: UIImage) in
        UIPasteboard.general.image = image
        ToastManager.shared.showToast(String(localized: "Photo copied to clipboard"), type: .success, systemImage: "doc.on.clipboard")
      }
      if let image = photo() {
        copy(image)
      } else if message.sticker != nil {
        Task { @MainActor in
          guard let still = await FileCache.shared.stickerStill(of: fullMessage), let image = UIImage(contentsOfFile: still.path) else {
            ToastManager.shared.showToast(
              String(localized: "Failed to copy photo"), type: .error, systemImage: "exclamationmark.triangle"
            )
            return
          }
          copy(image)
        }
      }
    }

    if isMessageSending {
      if hasPhoto { actions.append(copyPhotoAction) }
      let cancelAction = UIAction(
        title: fullMessage.showsPhotoUploadProgress ? String(localized: "Cancel Upload") : String(localized: "Cancel"),
        image: fullMessage.showsPhotoUploadProgress ? UIImage(systemName: "xmark.circle") : nil,
        attributes: .destructive
      ) { _ in
        PendingMessageCanceller.cancel(fullMessage)
      }
      actions.append(cancelAction)
      return UIMenu(children: actions)
    }

    if isMessageFailed {
      if hasPhoto { actions.append(copyPhotoAction) }
      if let openDocument, let document = fullMessage.documentInfo?.document, let localPath = document.localPath,
         FileManager.default.fileExists(atPath: FileHelpers.getLocalCacheDirectory(for: .documents)
           .appendingPathComponent(localPath).path)
      {
        actions.append(UIAction(title: String(localized: "Open Document"), image: UIImage(systemName: "doc.text.magnifyingglass")) { _ in
          openDocument()
        })
      }
      actions.append(UIAction(title: String(localized: "Resend"), image: UIImage(systemName: "arrow.clockwise")) { [weak self] _ in
        self?.resendMessage(fullMessage)
      })
      actions.append(UIAction(title: String(localized: "Delete"), attributes: .destructive) { [weak self] _ in
        self?.showDeleteConfirmationForFailed(
          messageId: message.messageId, peerId: message.peerId, chatId: message.chatId
        )
      })
      return UIMenu(children: actions)
    }

    if let sticker = message.sticker {
      actions += StickerMenu.messageActions(for: sticker) { [weak self] page in
        let presenter = self?.presenter()
        StickerSheetPresenter.present(
          page, from: presenter, send: ComposeView.stickerSender(for: message.peerId, in: presenter?.viewIfLoaded?.window)
        )
      } as [UIMenuElement]
    }

    actions += GifMenu.elements(for: message, video: fullMessage.videoInfo?.video) { $0.show() }

    if hasPhoto {
      actions.append(copyPhotoAction)
      actions.append(UIAction(
        title: String(localized: "Save Photo"),
        image: UIImage(systemName: "square.and.arrow.down")
      ) { _ in
        let shown = photo()
        // Like the gallery: ask for add-only access, and only say "saved" once Photos has it.
        Task { @MainActor in
          let still = shown == nil ? await FileCache.shared.stickerStill(of: fullMessage) : nil
          guard shown != nil || still != nil else {
            ToastManager.shared.showToast(
              String(localized: "Failed to save photo"), type: .error, systemImage: "exclamationmark.triangle"
            )
            return
          }
          let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
          guard status == .authorized || status == .limited else {
            ToastManager.shared.showToast(String(localized: "Allow photo access in Settings"), type: .error, systemImage: "lock")
            return
          }
          do {
            try await PHPhotoLibrary.shared().performChanges {
              if let shown {
                PHAssetChangeRequest.creationRequestForAsset(from: shown)
              } else if let still {
                // The file, as it keeps what is see-through.
                PHAssetChangeRequest.creationRequestForAssetFromImage(atFileURL: still)
              }
            }
            ToastManager.shared.showToast(String(localized: "Photo saved to Photos Library"), type: .success, systemImage: "photo")
          } catch {
            Log.shared.error("Failed to save photo from the message menu", error: error)
            ToastManager.shared.showToast(
              String(localized: "Failed to save photo"), type: .error, systemImage: "exclamationmark.triangle"
            )
          }
        }
      })
    }

    if includeReactionsAction {
      actions.append(UIAction(title: String(localized: "Reactions"), image: UIImage(systemName: "face.smiling")) { [weak self] _ in
        self?.showReactionEmojiPicker(for: fullMessage)
      })
    }

    actions.append(UIAction(title: String(localized: "Reply"), image: UIImage(systemName: "arrowshape.turn.up.left")) { _ in
      ChatState.shared.setReplyingMessageId(peer: message.peerId, id: message.messageId)
    })

    actions.append(UIAction(
      title: message.isSubthreadPlacement ? String(localized: "Open Subthread") : String(localized: "Reply in Thread"),
      image: UIImage(systemName: "arrowshape.turn.up.left.circle")
    ) { _ in
      ReplyThreadNavigator.open(message: (album?.threadItem(for: fullMessage) ?? fullMessage).message, source: .menu)
    })

    if !message.isSubthreadPlacement {
      actions.append(UIAction(
        title: String(localized: "Forward"),
        image: UIImage(systemName: "arrowshape.turn.up.right")
      ) { [weak self] _ in
        self?.presentForwardSheet(album?.forwardable ?? [fullMessage])
      })
    }

    let pinned = message.pinned == true
    let pinAction = UIAction(
      title: pinned ? String(localized: "Unpin") : String(localized: "Pin"),
      image: UIImage(systemName: pinned ? "pin.slash" : "pin")
    ) { [weak self] _ in
      self?.togglePinMessage(message, unpin: pinned)
    }

    var editAction: UIAction?
    if message.fromId == Auth.shared.getCurrentUserId() ?? 0, message.hasText, !message.isGridTranscript {
      editAction = UIAction(title: String(localized: "Edit"), image: UIImage(systemName: "bubble.and.pencil")) { [weak self] _ in
        ChatState.shared.editMessage(
          peer: message.peerId, id: message.messageId, in: self?.presenter()?.view.window?.windowScene
        )
      }
    }

    // Same rule as the gallery and Chat Info: members can't delete others' messages in a space.
    let deleteAction: UIAction? = MessageDeletePolicy.checker(peer: message.peerId)(message)
      ? UIAction(
        title: String(localized: "Delete"),
        image: UIImage(systemName: "trash"),
        attributes: .destructive
      ) { [weak self] _ in
        self?.showDeleteConfirmation(messageId: message.messageId, peerId: message.peerId, chatId: message.chatId)
      }
      : nil

    var menuChildren: [UIMenuElement] = []
    var basicActions = actions
    if let editAction { basicActions.append(editAction) }
    basicActions.append(pinAction)
    if select != nil, PickedMessages.canPick(message) {
      basicActions.append(UIAction(
        title: String(localized: "Select"), image: UIImage(systemName: "checkmark.circle")
      ) { [weak self] _ in
        self?.select?(fullMessage)
      })
    }
    if !basicActions.isEmpty {
      menuChildren.append(UIMenu(title: "", options: .displayInline, children: basicActions))
    }

    let integrationActions = [notionTaskAction(for: message), linearIssueAction(for: message)].compactMap(\.self)
    if !integrationActions.isEmpty {
      menuChildren.append(UIMenu(
        title: String(localized: "Actions"),
        image: UIImage(systemName: "ellipsis.circle"),
        children: integrationActions
      ))
    }

    if let deleteAction {
      menuChildren.append(UIMenu(title: "", options: .displayInline, children: [deleteAction]))
    }

    if let via = fullMessage.viaPresentation {
      let viaAction = UIAction(
        title: via.detail(senderName: fullMessage.senderInfo?.user.shortDisplayName),
        image: UIImage(systemName: "sparkles"),
        attributes: .disabled
      ) { _ in }
      menuChildren.append(UIMenu(title: "", options: .displayInline, children: [viaAction]))
    }

    if let attribution = fullMessage.acknowledgementAttributionLabel {
      let attributionAction = UIAction(
        title: attribution,
        image: UIImage(systemName: "person.2"),
        attributes: .disabled
      ) { _ in }
      menuChildren.append(UIMenu(title: "", options: .displayInline, children: [attributionAction]))
    }

    return UIMenu(children: menuChildren)
  }

  // MARK: - Reactions

  func reactionPicker(for fullMessage: FullMessage) -> UIView {
    let preferredSkinTone = EmojiSkinTonePreferenceStore.current()
    var seenReactions = Set<String>()
    let usualReactions = ReactionPickerEmojiUsageStore.suggestedEmojis().compactMap { emoji -> String? in
      let preferredEmoji = preferredSkinTone.applying(to: emoji)
      return seenReactions.insert(preferredEmoji).inserted ? preferredEmoji : nil
    }
    let reactions = ReactionPickerEmojis.prioritizingMessageEmojis(
      in: fullMessage.message.text,
      among: usualReactions
    )

    let preferredWidth = ContextMenuAccessoryLayout.reactionPickerWidth(for: containerWidth())

    let containerView = UIView()
    containerView.translatesAutoresizingMaskIntoConstraints = false
    containerView.backgroundColor = .clear

    let containerHeight: CGFloat
    let horizontalGlassInset: CGFloat
    let verticalGlassInset: CGFloat
    if #available(iOS 26.0, *) {
      containerHeight = ContextMenuAccessoryLayout.accessoryHostHeight
      horizontalGlassInset = 0
      verticalGlassInset = (ContextMenuAccessoryLayout.accessoryHostHeight - ContextMenuAccessoryLayout
        .reactionPickerHeight) / 2
    } else {
      containerHeight = ContextMenuAccessoryLayout.reactionPickerHeight
      horizontalGlassInset = 0
      verticalGlassInset = 0
    }

    let effectView: UIVisualEffectView
    if #available(iOS 26.0, *) {
      let glassEffect = UIGlassEffect(style: .regular)
      glassEffect.isInteractive = true
      effectView = UIVisualEffectView(effect: glassEffect)
    } else {
      effectView = UIVisualEffectView(effect: UIBlurEffect(style: .systemMaterial))
    }
    effectView.translatesAutoresizingMaskIntoConstraints = false
    effectView.layer.cornerRadius = ContextMenuAccessoryLayout.reactionPickerHeight / 2
    effectView.layer.cornerCurve = .continuous
    effectView.clipsToBounds = true
    containerView.addSubview(effectView)

    let scrollView = ReactionPickerScrollView()
    scrollView.translatesAutoresizingMaskIntoConstraints = false
    scrollView.showsHorizontalScrollIndicator = false
    scrollView.alwaysBounceHorizontal = true
    effectView.contentView.addSubview(scrollView)

    let stackView = UIStackView()
    stackView.axis = .horizontal
    stackView.alignment = .center
    stackView.spacing = 4
    stackView.translatesAutoresizingMaskIntoConstraints = false
    scrollView.addSubview(stackView)

    for reaction in reactions {
      stackView.addArrangedSubview(reactionButton(
        reaction: reaction,
        messageStableId: fullMessage.id,
        messageId: fullMessage.message.messageId,
        chatId: fullMessage.message.chatId,
        randomId: fullMessage.message.randomId
      ))
    }

    // Only the plus stays fixed; learned reactions scroll with the rest, as on macOS.
    let moreButton = UIButton(type: .system)
    moreButton.translatesAutoresizingMaskIntoConstraints = false
    var moreConfiguration: UIButton.Configuration
    if #available(iOS 26.0, *) {
      moreConfiguration = .glass()
    } else {
      moreConfiguration = .plain()
      moreConfiguration.background.backgroundColor = .tertiarySystemFill
    }
    moreConfiguration.cornerStyle = .capsule
    moreConfiguration.contentInsets = .zero
    moreConfiguration.image = UIImage(systemName: "plus")
    moreConfiguration.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 20, weight: .medium)
    moreConfiguration.baseForegroundColor = .secondaryLabel
    moreButton.configuration = moreConfiguration
    moreButton.accessibilityLabel = String(localized: "More reactions")
    moreButton.accessibilityHint = String(localized: "Opens the emoji picker")
    moreButton.accessibilityIdentifier = "moreReactions"
    moreButton.addAction(UIAction { [weak self] _ in
      self?.showReactionEmojiPicker(for: fullMessage)
    }, for: .touchUpInside)
    // A sibling overlay keeps the native glass deformation outside the capsule's clipping mask.
    containerView.addSubview(moreButton)

    NSLayoutConstraint.activate([
      moreButton.widthAnchor.constraint(equalToConstant: ContextMenuAccessoryLayout.reactionButtonSize),
      moreButton.heightAnchor.constraint(equalToConstant: ContextMenuAccessoryLayout.reactionButtonSize),
      moreButton.trailingAnchor.constraint(
        equalTo: effectView.trailingAnchor, constant: -ContextMenuAccessoryLayout.reactionPickerContentInset
      ),
      moreButton.centerYAnchor.constraint(equalTo: effectView.centerYAnchor),
      containerView.widthAnchor.constraint(equalToConstant: preferredWidth),
      containerView.heightAnchor.constraint(equalToConstant: containerHeight),

      effectView.topAnchor.constraint(equalTo: containerView.topAnchor, constant: verticalGlassInset),
      effectView.leadingAnchor.constraint(equalTo: containerView.leadingAnchor, constant: horizontalGlassInset),
      effectView.trailingAnchor.constraint(equalTo: containerView.trailingAnchor, constant: -horizontalGlassInset),
      effectView.bottomAnchor.constraint(equalTo: containerView.bottomAnchor, constant: -verticalGlassInset),

      scrollView.topAnchor.constraint(equalTo: effectView.contentView.topAnchor),
      scrollView.leadingAnchor.constraint(equalTo: effectView.contentView.leadingAnchor),
      // Run the row's trailing fade under the plus so the two blend; the stack inset
      // below keeps the last reaction clear of the plus at the end of the scroll.
      scrollView.trailingAnchor.constraint(equalTo: moreButton.leadingAnchor, constant: 12),
      scrollView.bottomAnchor.constraint(equalTo: effectView.contentView.bottomAnchor),

      stackView.topAnchor.constraint(
        equalTo: scrollView.contentLayoutGuide.topAnchor,
        constant: ContextMenuAccessoryLayout.reactionPickerContentInset
      ),
      stackView.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor, constant: 4),
      stackView.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor, constant: -16),
      stackView.bottomAnchor.constraint(
        equalTo: scrollView.contentLayoutGuide.bottomAnchor,
        constant: -ContextMenuAccessoryLayout.reactionPickerContentInset
      ),
      stackView.heightAnchor.constraint(equalToConstant: ContextMenuAccessoryLayout.reactionButtonSize),
    ])

    containerView.clipsToBounds = false
    return containerView
  }

  func showReactionEmojiPicker(for fullMessage: FullMessage) {
    guard reactionPickerPresentation == nil,
          let presenter = presenter(),
          let current = currentMessage(
            fullMessage.id, fullMessage.message.messageId, fullMessage.message.chatId, fullMessage.message.randomId
          )
    else { return }

    let selectedEmojis = Set(current.reactions
      .filter { $0.reaction.userId == Auth.shared.getCurrentUserId() }
      .map(\.reaction.emoji))
    let picker = ReactionEmojiPickerSheet(selectedEmojis: selectedEmojis) { [weak self] emoji in
      self?.react(fullMessage.id) { [weak self] in
        self?.toggleReaction(
          emoji,
          messageStableId: fullMessage.id,
          messageId: fullMessage.message.messageId,
          chatId: fullMessage.message.chatId,
          randomId: fullMessage.message.randomId
        )
      }
    }
    // Keep the live menu and preview in place: presenting from the chat would close the menu
    // first and run the two animations one after the other.
    reactionPickerPresentation = ReactionEmojiPickerPresentation(
      picker: picker,
      presenter: presenter,
      over: emojiSheetOverWindow(),
      tintColor: theme.primary.uiColor,
      onDismiss: { [weak self] in
        self?.reactionPickerPresentation = nil
        self?.onEmojiSheetDismissed()
      }
    )
  }

  func toggleReaction(_ emoji: String, messageStableId: Int64, messageId: Int64, chatId: Int64, randomId: Int64?) {
    guard let fullMessage = currentMessage(messageStableId, messageId, chatId, randomId) else { return }
    let message = fullMessage.message
    if fullMessage.reactions
      .contains(where: { $0.reaction.emoji == emoji && $0.reaction.userId == Auth.shared.getCurrentUserId() ?? 0 })
    {
      MessageViewActions.sendReactionMutation(.deleteReaction(emoji: emoji, message: message))
    } else {
      MessageViewActions.sendReactionMutation(.addReaction(emoji: emoji, message: message))
      ReactionPickerEmojiUsageStore.recordPick(emoji)
    }
  }

  private func reactionButton(
    reaction: String,
    messageStableId: Int64,
    messageId: Int64,
    chatId: Int64,
    randomId: Int64?
  ) -> UIButton {
    let button = UIButton(type: .system)
    button.translatesAutoresizingMaskIntoConstraints = false

    var configuration = UIButton.Configuration.plain()
    configuration.contentInsets = NSDirectionalEdgeInsets(top: 1, leading: 1, bottom: 1, trailing: 1)
    configuration.title = reaction
    configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var outgoing = incoming
      outgoing.font = .systemFont(ofSize: ContextMenuAccessoryLayout.reactionEmojiPointSize)
      return outgoing
    }
    button.configuration = configuration
    button.accessibilityLabel = reaction
    button.layer.cornerRadius = ContextMenuAccessoryLayout.reactionButtonSize / 2
    button.clipsToBounds = true
    NSLayoutConstraint.activate([
      button.widthAnchor.constraint(equalToConstant: ContextMenuAccessoryLayout.reactionButtonSize),
      button.heightAnchor.constraint(equalToConstant: ContextMenuAccessoryLayout.reactionButtonSize),
    ])

    button.addAction(UIAction { [weak self, weak button] _ in
      guard let self, let button else { return }
      reactionButtonTouchUp(button)
      react(messageStableId) { [weak self] in
        self?.toggleReaction(
          reaction, messageStableId: messageStableId, messageId: messageId, chatId: chatId, randomId: randomId
        )
      }
    }, for: .touchUpInside)
    button.addTarget(self, action: #selector(reactionButtonTouchDown(_:)), for: .touchDown)
    button.addTarget(
      self,
      action: #selector(reactionButtonTouchUp(_:)),
      for: [.touchUpInside, .touchUpOutside, .touchCancel, .touchDragExit]
    )
    return button
  }

  @objc private func reactionButtonTouchDown(_ sender: UIButton) {
    let generator = UIImpactFeedbackGenerator(style: .light)
    generator.prepare()
    generator.impactOccurred()
    let tint = theme.primary.uiColor
    let updates = {
      sender.transform = CGAffineTransform(scaleX: 0.95, y: 0.95)
      sender.backgroundColor = tint.withAlphaComponent(0.3)
    }
    guard !UIAccessibility.isReduceMotionEnabled else {
      UIView.performWithoutAnimation(updates)
      return
    }
    UIView.animate(withDuration: 0.1, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
      updates()
    }
  }

  @objc private func reactionButtonTouchUp(_ sender: UIButton) {
    let updates = {
      sender.transform = .identity
      sender.backgroundColor = .clear
    }
    guard !UIAccessibility.isReduceMotionEnabled else {
      UIView.performWithoutAnimation(updates)
      return
    }
    UIView.animate(
      withDuration: 0.16,
      delay: 0,
      usingSpringWithDamping: 0.82,
      initialSpringVelocity: 0.4,
      options: [.allowUserInteraction, .beginFromCurrentState],
      animations: updates
    )
  }

  // MARK: - Actions

  func showDeleteConfirmation(messageId: Int64, peerId: Peer, chatId: Int64) {
    MessageViewActions.confirmDeleteMessage(from: presenter()) {
      MessageViewActions.sendDeleteMessage(messageId: messageId, peerId: peerId, chatId: chatId)
    }
  }

  func showDeleteConfirmationForFailed(messageId: Int64, peerId: Peer, chatId: Int64) {
    guard let viewController = presenter() else { return }
    let alert = UIAlertController(
      title: String(localized: "Delete Failed Message"),
      message: String(localized: "Are you sure you want to delete this failed message?"),
      preferredStyle: .alert
    )
    alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
    alert.addAction(UIAlertAction(title: String(localized: "Delete"), style: .destructive) { _ in
      Task {
        // Delete locally without server call since it failed to send
        let _ = try? await AppDatabase.shared.dbWriter.write { db in
          try Message.deleteMessages(db, messageIds: [messageId], chatId: chatId)
        }
        await MainActor.run {
          MessagesPublisher.shared.messagesDeleted(messageIds: [messageId], peer: peerId)
        }
      }
    })
    viewController.present(alert, animated: true)
  }

  func resendMessage(_ fullMessage: FullMessage) {
    Task { @MainActor in
      do { try await FailedMessageResender.resend(fullMessage) }
      catch { ToastManager.shared.showToast(error.localizedDescription, type: .error) }
    }
  }

  func togglePinMessage(_ message: Message, unpin: Bool) {
    Task { @MainActor in
      do {
        _ = try await Api.realtime.send(.pinMessage(peer: message.peerId, messageId: message.messageId, unpin: unpin))
      } catch {
        Log.shared.error("Failed to update pinned message", error: error)
      }
    }
  }

  /// `onForward` runs once the reader has picked where they go.
  func presentForwardSheet(_ messages: [FullMessage], onForward: (() -> Void)? = nil) {
    guard let viewController = presenter() else { return }
    // The chat opens in the window the sheet is in; others showing a chat stay where they are.
    weak var scene = viewController.view.window?.windowScene
    Self.presentForwardSheet(messages, from: viewController, onForward: onForward) { peer in
      var userInfo: [AnyHashable: Any] = [:]
      if let userId = peer.asUserId() { userInfo["peerUserId"] = userId }
      if let threadId = peer.asThreadId() { userInfo["peerThreadId"] = threadId }
      NotificationCenter.default.post(
        name: Notification.Name("NavigateToForwardDestination"), object: scene, userInfo: userInfo
      )
    }
  }

  /// `openChat` goes to the chat the reader picked, whose composer then holds the messages.
  static func presentForwardSheet(
    _ messages: [FullMessage],
    from viewController: UIViewController,
    onForward: (() -> Void)? = nil,
    openChat: @escaping (Peer) -> Void
  ) {
    weak var scene = viewController.view.window?.windowScene
    let rootView = InlineUI.ForwardMessagesSheet(
      messages: messages,
      onSelect: { destination, selection in
        onForward?()
        let destinationPeer = destination.peerId
        ChatState.shared.setForwardingMessages(
          peer: destinationPeer,
          fromPeerId: selection.fromPeerId,
          sourceChatId: selection.sourceChatId,
          messageIds: selection.messageIds,
          in: scene
        )
        openChat(destinationPeer)
      },
      onSend: { destinations, selection in
        onForward?()
        await forwardMessages(destinations: destinations, selection: selection)
      }
    )
    .appDatabase(AppDatabase.shared)
    let hostingController = UIHostingController(rootView: rootView)
    hostingController.modalPresentationStyle = .pageSheet
    viewController.present(hostingController, animated: true)
  }

  private static func forwardMessages(
    destinations: [HomeChatItem],
    selection: InlineUI.ForwardMessagesSheet.ForwardMessagesSelection
  ) async {
    guard !destinations.isEmpty else { return }
    guard !selection.messageIds.isEmpty else {
      Log.shared.error("Forward failed: empty message ids")
      return
    }
    var report = ForwardReport()
    for destination in destinations {
      let destinationPeer = destination.peerId
      do {
        let result = try await Api.realtime.send(.forwardMessages(
          fromPeerId: selection.fromPeerId,
          toPeerId: destinationPeer,
          messageIds: selection.messageIds
        ))
        report.arrived()
        if case let .forwardMessages(response) = result, response.updates.isEmpty {
          _ = await Api.realtime.sendQueued(.getChatHistory(peer: destinationPeer))
        }
      } catch {
        Log.shared.error("Forward failed", error: error)
        report.failed(error)
      }
    }
    if let problem = report.problem {
      ToastManager.shared.showToast(problem, type: .error, systemImage: "exclamationmark.triangle.fill")
      return
    }
    ToastManager.shared.showToast(
      String(localized: "Forwarded to \(destinations.count) chats"), type: .success, systemImage: "arrowshape.turn.up.right"
    )
  }

  private func notionTaskAction(for message: Message) -> UIAction? {
    // Only show "Create Notion Task" if user has integration access
    guard NotionTaskManager.shared.hasAccess else { return nil }
    let spaceId = validSpaceId
    return UIAction(title: String(localized: "Create Notion Task"), image: UIImage(systemName: "circle.badge.plus")) { _ in
      Task {
        await NotionTaskManager.shared.handleWillDoAction(for: message, spaceId: spaceId)
      }
    }
  }

  private func linearIssueAction(for message: Message) -> UIAction? {
    guard let text = message.text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return nil
    }
    // Only show in spaces that have Linear connected (avoid showing action in spaces without Linear).
    // For DMs, only show if the user has Linear connected in at least one space.
    if message.peerId.isThread {
      guard hasLinearConnected else { return nil }
      guard let linearTeamId, !linearTeamId.isEmpty else { return nil }
    } else {
      guard hasLinearConnected else { return nil }
    }

    return UIAction(title: String(localized: "Create Linear Issue"), image: UIImage(systemName: "circle.badge.plus")) { _ in
      Task { [weak self] in
        guard let self else { return }
        if message.peerId.isThread {
          guard hasLinearConnected else { return }
          guard let linearTeamId, !linearTeamId.isEmpty else {
            ToastManager.shared.showToast(
              String(localized: "Select a default Linear team in Space Integrations first."),
              type: .error,
              systemImage: "exclamationmark.triangle"
            )
            return
          }
          await createLinearIssue(text: text, message: message, spaceId: validSpaceId)
          return
        }

        do {
          let integrations = try await InlineRPCClient.shared.integrations(
            userID: Auth.shared.getCurrentUserId() ?? 0,
            spaceID: nil
          )
          guard integrations.hasLinearConnected else {
            ToastManager.shared.showToast(
              String(localized: "No Linear integration found. Connect Linear in one of your spaces."),
              type: .error,
              systemImage: "exclamationmark.triangle"
            )
            return
          }
          guard let linearSpaces = integrations.linearSpaces, !linearSpaces.isEmpty else {
            ToastManager.shared.showToast(
              String(localized: "No accessible Linear integrations found"), type: .error, systemImage: "exclamationmark.triangle"
            )
            return
          }
          showIntegrationSpaceSelectionSheet(
            title: String(localized: "Select Space"),
            message: String(localized: "Choose which space to create the Linear issue in:"),
            spaces: linearSpaces.map { (id: $0.spaceId, name: $0.spaceName) },
            completion: { selectedSpaceId in
              Task { [weak self] in
                guard let self else { return }
                do {
                  let perSpace = try await InlineRPCClient.shared.integrations(
                    userID: Auth.shared.getCurrentUserId() ?? 0,
                    spaceID: selectedSpaceId
                  )
                  guard perSpace.hasLinearConnected else {
                    ToastManager.shared.showToast(
                      String(localized: "Linear isn’t connected for that space."), type: .error, systemImage: "exclamationmark.triangle"
                    )
                    return
                  }
                  guard let teamId = perSpace.linearTeamId, !teamId.isEmpty else {
                    ToastManager.shared.showToast(
                      String(localized: "Select a default Linear team for that space first."),
                      type: .error,
                      systemImage: "exclamationmark.triangle"
                    )
                    return
                  }
                  await createLinearIssue(text: text, message: message, spaceId: selectedSpaceId)
                } catch {
                  ToastManager.shared.showToast(
                    String(localized: "Failed to fetch integrations for that space"), type: .error, systemImage: "exclamationmark.triangle"
                  )
                }
              }
            }
          )
        } catch {
          ToastManager.shared.showToast(
            String(localized: "Failed to fetch integrations"), type: .error, systemImage: "exclamationmark.triangle"
          )
        }
      }
    }
  }

  private func createLinearIssue(text _: String, message: Message, spaceId: Int64?) async {
    ToastManager.shared.showToast(
      String(localized: "Creating Linear issue…"), type: .info, systemImage: "linear-icon", shouldStayVisible: true
    )
    do {
      guard let spaceId else { throw InlineRPCClientError.unexpectedResponse }
      let result = try await InlineRPCClient.shared.createLinearIssue(
        spaceID: spaceId,
        messageID: message.messageId,
        peerID: message.peerId
      )
      guard let link = result.link, let url = URL(string: link) else {
        ToastManager.shared.showToast(
          String(localized: "Failed to create Linear issue"), type: .error, systemImage: "exclamationmark.triangle"
        )
        return
      }
      ToastManager.shared.showToast(
        String(localized: "Linear issue created"),
        type: .success,
        systemImage: "checkmark.circle",
        action: { InAppBrowser.shared.open(url) },
        actionTitle: "Fast Open"
      )
    } catch {
      ToastManager.shared.showToast(
        String(localized: "Failed to create Linear issue"), type: .error, systemImage: "exclamationmark.triangle"
      )
    }
  }

  fileprivate func showIntegrationSpaceSelectionSheet(
    title: String,
    message: String,
    spaces: [(id: Int64, name: String)],
    completion: @escaping @Sendable (Int64) -> Void
  ) {
    guard let viewController = presenter() else { return }
    let alert = UIAlertController(title: title, message: message, preferredStyle: .actionSheet)
    for space in spaces {
      alert.addAction(UIAlertAction(title: space.name, style: .default) { _ in completion(space.id) })
    }
    alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
    // For iPad
    if let popover = alert.popoverPresentationController {
      popover.sourceView = viewController.view
      popover.sourceRect = CGRect(x: viewController.view.bounds.midX, y: viewController.view.bounds.midY, width: 0, height: 0)
      popover.permittedArrowDirections = []
    }
    viewController.present(alert, animated: true)
  }
}

// MARK: - Notion task progress

extension MessageMenuActions: NotionTaskManagerDelegate {
  nonisolated func showErrorToast(_ message: String, systemImage: String) {
    Task { @MainActor in
      ToastManager.shared.showToast(message, type: .error, systemImage: systemImage)
    }
  }

  nonisolated func showSuccessToast(_ message: String, systemImage: String, url: String) {
    Task { @MainActor in
      ToastManager.shared.showToast(
        message,
        type: .success,
        systemImage: systemImage,
        action: {
          if let url = URL(string: url) { InAppBrowser.shared.open(url) }
        },
        actionTitle: "Fast Open"
      )
    }
  }

  nonisolated func showSpaceSelectionSheet(spaces: [NotionSpace], completion: @escaping @Sendable (Int64) -> Void) {
    let spaces = spaces.map { (id: $0.spaceId, name: $0.spaceName) }
    Task { @MainActor [weak self] in
      self?.showIntegrationSpaceSelectionSheet(
        title: String(localized: "Select Space"),
        message: String(localized: "Choose which space to create the Notion task in the selected database:"),
        spaces: spaces,
        completion: completion
      )
    }
  }

  nonisolated func showProgressStep(_ step: Int, message: String, systemImage: String) {
    Task { @MainActor in
      ToastManager.shared.showProgressStep(step, message: message, systemImage: systemImage)
    }
  }

  nonisolated func updateProgressToast(message: String, systemImage: String) {
    Task { @MainActor in
      ToastManager.shared.updateProgressToast(message: message, systemImage: systemImage)
    }
  }
}
