import Auth
import InlineIOSUI
import InlineKit
import InlineProtocol
import InlineUI
import Logger
import SwiftUI
import UIKit

/// The composer's sticker button, the picker it puts in the keyboard's place, and the stickers offered
/// for an emoji.
extension ComposeView {
  func makeStickerButton() -> UIButton {
    let button = UIButton(type: .system)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.tintColor = .secondaryLabel
    button.addAction(UIAction { [weak self] _ in self?.toggleStickerKeyboard() }, for: .primaryActionTriggered)
    return button
  }

  func installStickerButton(in content: UIView) {
    guard !StickerKeyboardView.Tab.enabled.isEmpty else { return }
    content.addSubview(stickerButton)
    NSLayoutConstraint.activate([
      stickerButton.trailingAnchor.constraint(equalTo: sendButton.leadingAnchor, constant: -2),
      stickerButton.centerYAnchor.constraint(equalTo: sendButton.centerYAnchor),
      stickerButton.widthAnchor.constraint(equalToConstant: 40),
      stickerButton.heightAnchor.constraint(equalToConstant: 40),
    ])
    // Touching the text while stickers are up brings the keyboard back.
    let tap = UITapGestureRecognizer(target: self, action: #selector(textTappedOverStickers))
    tap.cancelsTouchesInView = false
    tap.delegate = stickerTapDelegate
    textView.addGestureRecognizer(tap)
    NotificationCenter.default.addObserver(
      self, selector: #selector(noteKeyboardHeight), name: UIResponder.keyboardDidShowNotification, object: nil
    )
    updateStickerButton()
  }

  private var showsStickerKeyboard: Bool { textView.inputView is StickerKeyboardView }

  /// The button has the text's place while there is no text.
  func updateStickerButton() {
    guard stickerButton.superview != nil else { return }
    let tabs = StickerKeyboardView.Tab.enabled
    let isShown = !tabs.isEmpty && trailingControlState == .voice && !isAgentLayout && !showsAgentStop && textView.suggestionText == nil
    stickerButton.isHidden = !isShown
    let symbol = showsStickerKeyboard ? "keyboard" : "face.smiling"
    stickerButton.setImage(
      UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium)), for: .normal
    )
    stickerButton.accessibilityLabel = showsStickerKeyboard ? String(localized: "Keyboard") : tabs.map(\.title).formatted(.list(type: .and))
    updateStickerSuggestions()
  }

  private func toggleStickerKeyboard() {
    if showsStickerKeyboard { showSystemKeyboard() } else { showStickerKeyboard() }
  }

  private func showStickerKeyboard() {
    // Both may have been turned off since the button was last updated.
    guard !StickerKeyboardView.Tab.enabled.isEmpty else { return updateStickerButton() }
    textView.inputView = StickerKeyboardView(height: stickerKeyboardHeight, stickers: StickerPickerActions(
      send: { [weak self] sticker, silently in self?.sendSticker(sticker, sendMode: silently ? .modeSilent : nil) },
      open: { [weak self] in self?.openStickers($0) },
      search: { [weak self] in self?.searchStickers() }
    ), gifs: GifPickerActions(
      send: { [weak self] gif, silently in self?.sendGif(gif, sendMode: silently ? .modeSilent : nil) },
      notice: { $0.show() },
      search: { [weak self] in self?.searchGifs() }
    ))
    textView.reloadInputViews()
    textView.becomeFirstResponder()
    updateStickerButton()
  }

  /// Puts the keyboard back, also for the next time the text is edited.
  func showSystemKeyboard() {
    guard showsStickerKeyboard else { return }
    textView.inputView = nil
    textView.reloadInputViews()
    updateStickerButton()
  }

  @objc private func textTappedOverStickers() { showSystemKeyboard() }

  @objc private func noteKeyboardHeight(_ notification: Notification) {
    guard textView.isFirstResponder, !showsStickerKeyboard,
          let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
    else { return }
    // A hardware keyboard leaves only a bar, and a landscape one is short.
    if frame.height > 200 { stickerKeyboardHeight = min(frame.height, 420) }
  }

  private func openStickers(_ page: StickerSheetPage) {
    StickerSheetPresenter.present(page, from: activeTopViewController()) { [weak self] in self?.sendSticker($0) }
  }

  private func searchStickers() {
    var close: (() -> Void)?
    let controller = StickerSearchController(actions: StickerPickerActions(
      send: { [weak self] sticker, silently in
        close?()
        self?.sendSticker(sticker, sendMode: silently ? .modeSilent : nil)
      },
      open: { page in
        close?()
        // Once the search is gone, so the sheet has something to stand on.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in self?.openStickers(page) }
      },
      search: nil
    ))
    close = { [weak controller] in controller?.dismiss(animated: true) }
    controller.sheetPresentationController?.prefersGrabberVisible = true
    activeTopViewController()?.present(controller, animated: true)
  }

  private func searchGifs() {
    var close: (() -> Void)?
    let controller = GifSearchController(actions: GifPickerActions(
      send: { [weak self] gif, silently in
        close?()
        self?.sendGif(gif, sendMode: silently ? .modeSilent : nil)
      },
      notice: { $0.show() },
      search: nil
    ))
    // A sheet covers the app's toasts, so it shows its own.
    let sheet = UIHostingController(rootView: GifSearchSheet(controller: controller).ignoresSafeArea().toastView())
    close = { [weak sheet] in sheet?.dismiss(animated: true) }
    sheet.sheetPresentationController?.prefersGrabberVisible = true
    activeTopViewController()?.present(sheet, animated: true)
  }

  /// Sends a sticker from a pack. It answers the message being replied to, and leaves the draft alone.
  func sendSticker(_ sticker: InlineProtocol.Sticker, sendMode: MessageSendMode? = nil) {
    sendPicked { SendMessageTransaction(text: nil, peerId: $0, chatId: $1, replyToMsgId: $2, sticker: sticker, sendMode: sendMode) }
  }

  /// Sends a GIF, in the same way.
  func sendGif(_ gif: PickableGif, sendMode: MessageSendMode? = nil) {
    sendPicked {
      SendMessageTransaction(
        text: nil, peerId: $0, chatId: $1, replyToMsgId: $2, gif: gif.stored, remoteVideo: gif.remoteVideo, sendMode: sendMode
      )
    }
  }

  private func sendPicked(_ make: (InlineKit.Peer, Int64, Int64?) -> SendMessageTransaction) {
    guard let peerId, let chatId else { return }
    let replyToMsgId = ChatState.shared.getState(peer: peerId).replyingMessageId
    let transaction = make(peerId, chatId, replyToMsgId)
    // With no reply to clear, this would bring up the keyboard for an edit or a forward that waits.
    if replyToMsgId != nil { ChatState.shared.clearReplyingMessageId(peer: peerId) }
    IntentDonationCoordinator.donateOutgoing(peerId: peerId, chatId: chatId)
    Task {
      do { try await Api.realtime.send(transaction) } catch {
        Log.shared.error("Failed to send a sticker or GIF", error: error)
      }
    }
  }

  // MARK: Suggestions

  /// Offers stickers while the draft is one emoji.
  func updateStickerSuggestions() {
    guard stickerButton.superview != nil, ExperimentalFeatureFlags.stickersEnabled else { return }
    let text = (textView.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let isEditing = peerId.map { ChatState.shared.getState(peer: $0).editingMessageId != nil } ?? false
    let isWriting = textView.isFirstResponder && attachmentItems.isEmpty && !isEditing && !text.isEmpty && text.utf8.count <= 64
    let stickers = isWriting ? StickerLibraryStore.shared.shelf.suggestions(forDraft: text) : []
    guard !stickers.isEmpty, let parent = superview else {
      stickerSuggestions?.removeFromSuperview()
      stickerSuggestions = nil
      return
    }
    let strip = stickerSuggestions ?? ComposeStickerSuggestionsView { [weak self] sticker in
      guard let self else { return }
      // The emoji only looked for this sticker.
      textView.text = ""
      textViewDidChange(textView)
      sendSticker(sticker)
    }
    strip.show(stickers)
    guard strip.superview == nil else { return }
    stickerSuggestions = strip
    parent.addSubview(strip)
    NSLayoutConstraint.activate([
      strip.leadingAnchor.constraint(equalTo: composeAndButtonContainer.leadingAnchor),
      strip.trailingAnchor.constraint(equalTo: composeAndButtonContainer.trailingAnchor),
      strip.bottomAnchor.constraint(equalTo: composeAndButtonContainer.topAnchor, constant: -8),
      strip.heightAnchor.constraint(equalToConstant: 76),
    ])
  }

  // MARK: Sending from a message's pack

  private static let onScreen = NSHashTable<ComposeView>.weakObjects()

  func noteOnScreen() { if window != nil { Self.onScreen.add(self) } else { Self.onScreen.remove(self) } }

  /// Sends into the chat `window` shows, also while it is being searched. Nil where the user can't write.
  /// A chat can be open in several windows.
  static func stickerSender(for peer: InlineKit.Peer, in window: UIWindow?) -> ((InlineProtocol.Sticker) -> Void)? {
    guard let window, let composer = onScreen.allObjects.first(where: {
      $0.peerId == peer && $0.window === window && $0.takesMessages
    }) else { return nil }
    return { [weak composer] sticker in
      guard let composer, composer.takesMessages else { return }
      // Search ends, as it does for a reply.
      composer.onNeedsPlace?()
      composer.sendSticker(sticker)
    }
  }
}

/// Lets the tap that brings the keyboard back work beside the text view's own.
final class ComposeStickerTapDelegate: NSObject, UIGestureRecognizerDelegate {
  func gestureRecognizer(_: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith _: UIGestureRecognizer) -> Bool { true }
}

final class ComposeStickerSuggestionsView: UIView {
  private let strip = StickerStripView(frame: .zero)

  init(onSelect: @escaping (InlineProtocol.Sticker) -> Void) {
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    let background: UIVisualEffectView
    if #available(iOS 26.0, *) {
      background = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    } else {
      background = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
    }
    background.frame = bounds
    background.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    background.layer.cornerRadius = 20
    background.layer.cornerCurve = .continuous
    background.clipsToBounds = true
    addSubview(background)
    strip.frame = bounds
    strip.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    strip.onSelect = onSelect
    background.contentView.addSubview(strip)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ stickers: [InlineProtocol.Sticker]) { strip.show(stickers) }
}

/// The GIF search in a SwiftUI view, which can show toasts.
private struct GifSearchSheet: UIViewControllerRepresentable {
  let controller: GifSearchController

  func makeUIViewController(context _: Context) -> GifSearchController { controller }
  func updateUIViewController(_: GifSearchController, context _: Context) {}
}

extension GifNotice {
  @MainActor
  func show() {
    ToastManager.shared.showToast(
      text, type: isError ? .error : .success, systemImage: isError ? "exclamationmark.triangle" : "checkmark"
    )
  }
}
