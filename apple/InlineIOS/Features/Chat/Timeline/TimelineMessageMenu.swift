import InlineIOSUI
import InlineKit
import TextProcessing
import UIKit

/// The custom message menu on the timeline list: a hold on a bubble shrinks it under the finger,
/// then lifts it into `MessageContextMenuController` with the reaction bar and the actions from
/// `MessageMenuActions`, the same ones the collection view list offers.
///
/// As the collection view does, the list uses UIKit's menu instead (a `UIContextMenuInteraction`
/// with the same actions and reaction bar) when the custom menu is turned off, while VoiceOver runs
/// (`MessageContextMenuRollout.prefersSystemMenuNow`), and after two holds in a row failed to open it.
@MainActor
final class TimelineMessageMenu: NSObject {
  let actions: MessageMenuActions
  private weak var list: TimelineListView<ChatRowID>?
  /// The row a given id shows, from the host's snapshot.
  private let row: (ChatRowID) -> ChatRow?
  private let gesture: MessageContextMenuHoldGesture
  private var press: Press?
  /// The menu for the press, built while the bubble shrinks so the hold only has to show it.
  private var prepared: Prepared?
  private(set) var controller: MessageContextMenuController?
  private var sourceID: ChatRowID?
  private let feedback = UIImpactFeedbackGenerator(style: .medium)
  /// The menu this chat picked when it opened; `.system` after the custom one kept failing.
  private var implementation = MessageContextMenuRollout.implementation(isPreview: false)
  private var failures = 0
  private var systemInteraction: UIContextMenuInteraction?
  /// The open system menu: its configuration, the row it is for, and the preview taken when it
  /// was asked for (before UIKit hides the bubble).
  private var system: (configuration: UIContextMenuConfiguration, id: ChatRowID, preview: UITargetedPreview?)?
  private var systemPresented = false
  /// The row UIKit's menu holds live: lifting its bubble, or flying the preview back onto it. Changing the
  /// row then tears the preview, so the host holds its updates until the menu lets go, as the collection
  /// view did; while the menu shows its own preview, rows update under it.
  private(set) var liveSourceID: ChatRowID? {
    didSet {
      // A new row held lets go of the one before, which takes its update.
      if let oldValue, oldValue != liveSourceID { onLiveSourceReleased?(oldValue) }
      liveSourceTimeout?.cancel()
      guard liveSourceID != nil else { return }
      // Whatever happens to the menu, a row is never held for long.
      let timeout = DispatchWorkItem { [weak self] in self?.releaseLiveSource() }
      liveSourceTimeout = timeout
      DispatchQueue.main.asyncAfter(deadline: .now() + 2, execute: timeout)
    }
  }

  private var liveSourceTimeout: DispatchWorkItem?
  /// UIKit's menu let go of a row it held live.
  var onLiveSourceReleased: ((ChatRowID) -> Void)?

  #if DEBUG
  /// The harness's stand-ins for the user's hold action and for VoiceOver, never stored.
  static var debugHoldAction: MessageGestureAction?
  static var debugPrefersSystemMenu = false
  #endif

  /// The hold action the user picked; anything but the menu shows the rows' actions button.
  static var holdAction: MessageGestureAction {
    #if DEBUG
    if let debugHoldAction { return debugHoldAction }
    #endif
    return INUserSettings.current.messageGestures.holdAction
  }

  /// A hold opens UIKit's menu instead of the custom one.
  var usesSystemMenu: Bool {
    #if DEBUG
    if Self.debugPrefersSystemMenu { return true }
    #endif
    return implementation == .system || MessageContextMenuRollout.prefersSystemMenuNow
  }

  /// The keyboard is up, so the menu draws in its window over it.
  var isKeyboardVisible: () -> Bool = { false }
  /// The safe area and the navigation bar, as last laid out (the bar can report 0 mid-transition).
  var navigationInset: () -> CGFloat = { 0 }
  /// A reaction picked from UIKit's menu: the menu closes once the row shows it, or after a while.
  private var pendingSystemReaction: (id: ChatRowID, timeout: DispatchWorkItem)?
  /// A reaction picked from the custom menu: it closes once the row shows it, or after 0.25 s.
  private var pendingCustomReaction: ChatRowID?

  /// Off while messages are being picked: a hold does nothing then.
  var isEnabled = true

  /// The menu is about to show; the container notes whether the composer has focus.
  var onWillDisplay: (() -> Void)?
  /// The menu is gone; the container gives the composer its focus back.
  var onDidEnd: (() -> Void)?

  private struct Press {
    let id: ChatRowID
    /// The message the menu is for: on an album, the item under the finger.
    let message: FullMessage
    weak var row: TimelineRowView?
    weak var view: UIView?
    /// A message view's bubble container is placed by frame, so it shrinks through its sublayers;
    /// the older view's bubble takes a transform.
    let shrinksSublayers: Bool
    var keyPath: String { shrinksSublayers ? "sublayerTransform" : "transform" }
    /// The bubble's scale at the end of the press.
    var scale: CGFloat { view.map { MessageContextMenuMotion.pressedScale(forWidth: $0.bounds.width) } ?? 1 }
  }

  private struct Prepared {
    let controller: MessageContextMenuController
    /// The row and message it was built from; a change to either builds it again.
    let row: ChatRow
    let message: FullMessage
    let size: CGSize
    let keyboardVisible: Bool
    let livePreview: Bool
    let selectableText: Bool
    /// The controller is in its window, laid out.
    var isInWindow = false
  }

  init(list: TimelineListView<ChatRowID>, actions: MessageMenuActions, row: @escaping (ChatRowID) -> ChatRow?) {
    self.list = list
    self.actions = actions
    self.row = row
    gesture = MessageContextMenuHoldGesture(target: nil, action: nil)
    super.init()
    gesture.addTarget(self, action: #selector(handleHold(_:)))
    gesture.acceptsTouch = { [weak self] point in
      guard let self, isEnabled, let list = self.list, controller == nil, !systemPresented, !usesSystemMenu,
            !list.isDecelerating, !list.isTracking, CACurrentMediaTime() - list.lastFlightCatch > 0.15
      else { return false }
      return target(at: point) != nil
    }
    gesture.onPressBegan = { [weak self] point in self?.beginPress(at: point) ?? false }
    gesture.onPressCancelled = { [weak self] in self?.abandonPress(animated: true) }
    list.addGestureRecognizer(gesture)
    UIContextMenuInteraction.swizzle_delegate_getAccessoryViewsForConfigurationIfNeeded()
    updateSystemInteraction()
    // VoiceOver can start or stop while the chat is open.
    NotificationCenter.default.addObserver(
      self, selector: #selector(updateSystemInteraction), name: UIAccessibility.voiceOverStatusDidChangeNotification,
      object: nil
    )
  }

  var isActive: Bool { controller != nil || systemPresented }

  /// Whether a row view is the one the open menu lifted out, so it stays hidden when reconfigured.
  func isSource(_ id: ChatRowID) -> Bool { sourceID == id }

  func dismissImmediately() {
    abandonPress(animated: false)
    gesture.cancelPress()
    controller?.dismiss(animated: false)
    systemInteraction?.dismissMenu()
  }

  func dismiss() {
    controller?.dismiss()
    systemInteraction?.dismissMenu()
  }

  // MARK: - Targeting

  private struct Target {
    let id: ChatRowID
    let message: FullMessage
    let row: TimelineRowView
  }

  /// The message under `point` (in the list's coordinates) when a hold there should open its
  /// menu. Links, inner menus (reaction pills, attachments) keep their own long press.
  private func target(at point: CGPoint) -> Target? {
    guard let list else { return nil }
    for placement in list.layout.visible {
      guard let frame = list.presentedFrame(for: placement.id), frame.contains(point),
            let content = row(placement.id)?.content, let rowMessage = TimelineMessagesView.actionMessage(of: content),
            let rowView = list.view(for: placement.id) as? TimelineRowView
      else { continue }
      // On an album, the menu is for the photo, video or file under the finger.
      let message = rowView.shownMessageView.flatMap { $0.albumItem(at: list.convert(point, to: $0)) } ?? rowMessage
      // A service row with nothing to offer keeps no menu.
      if message.message.isServiceMessage, !actions.hasServiceMenu(for: message.message) { return nil }
      // The actions button keeps its own touches.
      if rowView.isActionsButton(at: list.convert(point, to: rowView)) { return nil }
      let host: UIView
      if let messageView = rowView.shownMessageView {
        if messageView.linkURL(at: list.convert(point, to: messageView)) != nil { return nil }
        host = messageView
      } else if let legacy = rowView.shownLegacyView {
        if legacy.linkURL(atPointInMessageView: list.convert(point, to: legacy)) != nil { return nil }
        host = legacy
      } else {
        return nil
      }
      var view = host.hitTest(list.convert(point, to: host), with: nil)
      while let current = view, current !== host {
        if current.interactions.contains(where: { $0 is UIContextMenuInteraction }) { return nil }
        view = current.superview
      }
      return Target(id: placement.id, message: message, row: rowView)
    }
    return nil
  }

  /// The hold action the user picked instead of the menu, when there is one.
  private func customHoldAction(for message: FullMessage) -> MessageGestureAction? {
    Self.customHoldAction(for: message)
  }

  /// The hold action the user picked instead of the menu for a message, as `MessageCell` decides it.
  static func customHoldAction(for message: FullMessage) -> MessageGestureAction? {
    let action = holdAction
    guard action != .reactionsMenu, action != .none, message.canReply else { return nil }
    return action
  }

  // MARK: - Press

  private func sourceView(for row: TimelineRowView) -> (view: UIView, shrinksSublayers: Bool)? {
    if let messageView = row.shownMessageView { return (messageView.bubbleContentView, true) }
    guard let legacy = row.shownLegacyView else { return nil }
    let view: UIView = legacy.fullMessage.message.isServiceMessage ? legacy.serviceContainerView : legacy.bubbleView
    return (view, false)
  }

  private func beginPress(at point: CGPoint) -> Bool {
    guard controller == nil, let list, !list.isTracking, let target = target(at: point) else { return false }
    let source = customHoldAction(for: target.message) == nil ? sourceView(for: target.row) : nil
    let press = Press(
      id: target.id, message: target.message, row: target.row, view: source?.view,
      shrinksSublayers: source?.shrinksSublayers ?? false
    )
    self.press = press
    feedback.prepare()
    if source != nil {
      shrink(press)
      prepareMenu()
    }
    return true
  }

  /// Builds the pressed message's menu in two turns of the run loop, so a finger that starts to
  /// scroll instead is answered in between.
  private func prepareMenu() {
    DispatchQueue.main.async { [weak self] in
      guard let self, let press, prepared == nil, let rowView = press.row, let window = list?.window,
            let geometry = geometry(for: rowView)
      else { return }
      // Without the keyboard's window the menu puts the keyboard away, which only an opening menu may do.
      if isKeyboardVisible(), KeyboardHostWindow.find(covering: window) == nil { return }
      prepared = makeMenu(id: press.id, message: press.message, rowView: rowView, geometry: geometry, in: window)
      DispatchQueue.main.async { [weak self] in
        guard let self, press != nil, let menu = prepared, !menu.isInWindow, let window = list?.window else { return }
        menu.controller.prepare(
          from: window, overKeyboardIn: menu.keyboardVisible ? KeyboardHostWindow.find(covering: window) : nil
        )
        prepared?.isInWindow = true
      }
    }
  }

  /// Shrinks the bubble for the length of the press. The render server runs it, so it stays smooth
  /// while the menu is built; the layer itself keeps its full size for the preview and its frame.
  private func shrink(_ press: Press) {
    guard let view = press.view else { return }
    let animation = CABasicAnimation(keyPath: press.keyPath)
    animation.fromValue = NSValue(caTransform3D: CATransform3DIdentity)
    animation.toValue = NSValue(caTransform3D: CATransform3DMakeScale(press.scale, press.scale, 1))
    animation.duration = gesture.motion.pressDuration
    animation.timingFunction = CAMediaTimingFunction(name: .linear)
    animation.fillMode = .forwards
    animation.isRemovedOnCompletion = false
    view.layer.add(animation, forKey: Self.pressAnimationKey)
    // On screen before the menu's work starts.
    CATransaction.flush()
  }

  private static let pressAnimationKey = "contextMenu.press"

  /// Releases the press; an abandoned hold eases the bubble back to full size.
  private func endPress(animated: Bool) {
    guard let press else { return }
    self.press = nil
    guard let layer = press.view?.layer else { return }
    let shown = layer.presentation()?.value(forKeyPath: press.keyPath)
    layer.removeAnimation(forKey: Self.pressAnimationKey)
    guard animated, let shown else { return }
    let animation = CABasicAnimation(keyPath: press.keyPath)
    animation.fromValue = shown
    animation.toValue = NSValue(caTransform3D: CATransform3DIdentity)
    animation.duration = 0.2
    animation.timingFunction = CAMediaTimingFunction(name: .easeOut)
    layer.add(animation, forKey: Self.pressAnimationKey)
  }

  /// Drops a press that won't open its menu, with what was built for it.
  private func abandonPress(animated: Bool) {
    endPress(animated: animated)
    prepared?.controller.discard()
    prepared = nil
  }

  // MARK: - Hold

  @objc private func handleHold(_ gesture: MessageContextMenuHoldGesture) {
    switch gesture.state {
      case .began: activate(gesture)
      case .changed: controller?.trackHold(at: gesture.location(in: nil))
      case .ended: controller?.endHold()
      default: break
    }
  }

  private func activate(_ gesture: MessageContextMenuHoldGesture) {
    guard let press, let list, let rowView = list.view(for: press.id) as? TimelineRowView, rowView === press.row,
          let content = row(press.id)?.content, let rowMessage = TimelineMessagesView.actionMessage(of: content)
    else {
      abandonPress(animated: true)
      return
    }
    // The pressed album item as the row has it now, else the row's own message.
    let message = content.messages.first { $0.id == press.message.id } ?? rowMessage
    // The hold owns the finger now: the list's drag and the row's own gestures let go.
    cancelGestures(in: rowView)
    for recognizer in list.gestureRecognizers ?? [] where recognizer !== gesture { cancel(recognizer) }
    if let action = customHoldAction(for: message) {
      endPress(animated: false)
      if let messageView = rowView.shownMessageView {
        messageView.performMessageGestureAction(action, at: gesture.location(in: messageView))
      } else {
        MessageViewActions.perform(action, on: message, onReactionsMenu: { [weak self] in
          self?.actions.showReactionEmojiPicker(for: $0)
        })
      }
      return
    }
    let pressedScale = press.scale
    // The frame and the bitmap are taken at full size.
    endPress(animated: false)
    guard present(id: press.id, message: message, rowView: rowView, pressedScale: pressedScale) else {
      failures += 1
      if failures >= 2 { fallBackToSystemMenu() }
      return
    }
    failures = 0
    controller?.beginHold(at: gesture.location(in: nil))
    feedback.impactOccurred()
  }

  /// The row's actions button: the menu a hold opens on the row's message, without the hold.
  func open(_ id: ChatRowID) {
    guard controller == nil, !systemPresented, let list, let rowView = list.view(for: id) as? TimelineRowView,
          let content = row(id)?.content, let message = TimelineMessagesView.actionMessage(of: content)
    else { return }
    abandonPress(animated: false)
    gesture.cancelPress()
    _ = present(id: id, message: message, rowView: rowView, pressedScale: 1)
  }

  /// UIKit's pull-down menu for the actions button while the list uses the system menu: the
  /// message's actions with a Reactions item, as the collection view's cells offer them.
  func pullDownMenu(_ id: ChatRowID) -> UIMenu {
    guard let content = row(id)?.content, let message = TimelineMessagesView.actionMessage(of: content)
    else { return UIMenu(children: []) }
    if message.message.isServiceMessage { return actions.serviceMenu(for: message.message) }
    return actions.actionsMenu(
      for: message,
      in: content.album,
      photo: { [weak self] in Self.photo(in: self?.list?.view(for: id) as? TimelineRowView, for: message) },
      openDocument: { [weak self] in Self.openDocument(in: self?.list?.view(for: id) as? TimelineRowView, for: message) },
      richCopy: { [weak self] in Self.richCopy(in: self?.list?.view(for: id) as? TimelineRowView, for: message) },
      includeReactionsAction: true
    )
  }

  /// Hands this chat to UIKit's menu after holds keep failing to open the custom one, so a hold
  /// always opens a menu.
  private func fallBackToSystemMenu() {
    guard implementation == .custom else { return }
    implementation = .system
    updateSystemInteraction()
    MessageContextMenuRollout.didFallBack(reason: "\(failures) holds in a row didn't open (timeline)") // l10n-ignore: diagnostics
  }

  private func cancel(_ recognizer: UIGestureRecognizer) {
    guard recognizer.isEnabled else { return }
    recognizer.isEnabled = false
    recognizer.isEnabled = true
  }

  private func cancelGestures(in view: UIView) {
    for recognizer in view.gestureRecognizers ?? [] where recognizer !== gesture { cancel(recognizer) }
    for subview in view.subviews { cancelGestures(in: subview) }
  }

  // MARK: - Presenting

  /// The view the preview is drawn from, the bubble's rect in it rounded out to whole pixels, and
  /// the bubble's outline in that rect.
  private func geometry(for rowView: TimelineRowView) -> (view: UIView, rect: CGRect, path: UIBezierPath)? {
    let sourceView: UIView
    let path: UIBezierPath
    if let messageView = rowView.shownMessageView {
      sourceView = messageView.bubbleContentView
      path = messageView.bubbleView.visiblePath()
    } else if let legacy = rowView.shownLegacyView, legacy.fullMessage.message.isServiceMessage {
      sourceView = legacy.serviceContainerView
      path = UIBezierPath(roundedRect: sourceView.bounds, cornerRadius: sourceView.layer.cornerRadius)
    } else if let legacy = rowView.shownLegacyView {
      sourceView = legacy.bubbleView
      path = legacy.bubbleView.visiblePath()
    } else {
      return nil
    }
    // The tail can reach a fraction of a point outside the bubble's bounds.
    let extent = sourceView.bounds.union(path.bounds)
    let scale = sourceView.window?.screen.scale ?? sourceView.traitCollection.displayScale
    let rect = CGRect(
      x: floor(extent.minX * scale) / scale,
      y: floor(extent.minY * scale) / scale,
      width: (ceil(extent.maxX * scale) - floor(extent.minX * scale)) / scale,
      height: (ceil(extent.maxY * scale) - floor(extent.minY * scale)) / scale
    )
    path.apply(CGAffineTransform(translationX: -rect.minX, y: -rect.minY))
    return (sourceView, rect, path)
  }

  private func snapshot(of view: UIView, in rect: CGRect) -> UIView? {
    let wasHidden = view.isHidden
    view.isHidden = false
    defer { view.isHidden = wasHidden }
    guard let snapshot = view.sendAnimationLayerSnapshotView(in: rect),
          let image = (snapshot as? UIImageView)?.image,
          let sample = image.sendAnimationVisibleAlphaSample(), sample.visible > 0
    else { return nil }
    return snapshot
  }

  private func present(id: ChatRowID, message fullMessage: FullMessage, rowView: TimelineRowView, pressedScale: CGFloat) -> Bool {
    let ready = prepared
    prepared = nil
    guard let window = list?.window else {
      ready?.controller.discard()
      MessageContextMenuRollout.didFailToPresent(reason: "no window") // l10n-ignore: diagnostics
      return false
    }
    guard let geometry = geometry(for: rowView) else {
      ready?.controller.discard()
      MessageContextMenuRollout.didFailToPresent(reason: "no preview geometry") // l10n-ignore: diagnostics
      return false
    }
    let keyboardVisible = isKeyboardVisible()
    let menu: Prepared
    if let ready, ready.message == fullMessage, ready.row == row(id), ready.size == geometry.rect.size,
       ready.keyboardVisible == keyboardVisible
    {
      menu = ready
    } else {
      // Not built yet, or the message changed during the press.
      ready?.controller.discard()
      guard let made = makeMenu(id: id, message: fullMessage, rowView: rowView, geometry: geometry, in: window)
      else { return false }
      menu = made
    }
    let controller = menu.controller
    self.controller = controller
    onWillDisplay?()
    if !menu.isInWindow {
      // With the keyboard up the menu draws inside the keyboard's window, over the keyboard, and the
      // composer keeps focus, as in Telegram. Without that window it puts the keyboard away, and the
      // container brings it back when the menu closes.
      let keyboardWindow = keyboardVisible ? KeyboardHostWindow.find(covering: window) : nil
      if keyboardVisible, keyboardWindow == nil { window.endEditing(true) }
      controller.prepare(from: window, overKeyboardIn: keyboardWindow)
    }
    guard controller.open(frame: geometry.view.convert(geometry.rect, to: window), pressedScale: pressedScale) else {
      // The window changed size under the prepared menu.
      self.controller = nil
      onDidEnd?()
      MessageContextMenuRollout.didFailToPresent(reason: "prepared menu gone") // l10n-ignore: diagnostics
      return false
    }
    MessageContextMenuRollout.didPresent(
      overKeyboard: controller.isOverKeyboard,
      livePreview: menu.livePreview,
      selectableText: menu.selectableText
    )
    return true
  }

  /// Builds the menu for a row's message, not yet in a window. Nil when the bubble can't be drawn.
  private func makeMenu(
    id: ChatRowID, message fullMessage: FullMessage, rowView: TimelineRowView,
    geometry: (view: UIView, rect: CGRect, path: UIBezierPath), in window: UIWindow
  ) -> Prepared? {
    guard let row = row(id) else { return nil }
    let messageView = rowView.shownMessageView
    let livePreview = messageView?.makeContextMenuPreview(extent: geometry.rect)
    guard let preview = livePreview ?? snapshot(of: geometry.view, in: geometry.rect) else {
      MessageContextMenuRollout.didFailToPresent(reason: "empty preview timeline") // l10n-ignore: diagnostics
      return nil
    }
    let frame = geometry.view.convert(geometry.rect, to: window)
    let message = fullMessage.message
    let selectableText = messageView?.contextMenuSelectableText(
      extent: geometry.rect,
      colors: .forBubble(outgoing: message.out == true, tint: actions.theme.primary.uiColor)
    )
    let actions = actions
    let album = row.content.album

    let controller = MessageContextMenuController(
      source: MessageContextMenuController.Source(
        preview: preview,
        frame: frame,
        alignment: frame.midX > window.bounds.midX ? .right : .left,
        selectableText: selectableText,
        currentFrame: { [weak self] in
          guard let self, let list = self.list, let window = list.window,
                let rowView = list.view(for: id) as? TimelineRowView,
                let geometry = self.geometry(for: rowView)
          else { return nil }
          let frame = geometry.view.convert(geometry.rect, to: window)
          return frame.intersects(list.convert(list.bounds, to: window)) ? frame : nil
        },
        setHidden: { [weak self] hidden in
          guard let self else { return }
          sourceID = hidden ? id : nil
          (self.list?.view(for: id) as? TimelineRowView)?.isMenuSourceHidden = hidden
        }
      ),
      content: MessageContextMenuController.Content(
        menu: { [weak rowView] hasTextSelection in
          if message.isServiceMessage { return actions.serviceMenu(for: message) }
          return actions.actionsMenu(
            for: fullMessage,
            in: album,
            photo: { [weak rowView] in Self.photo(in: rowView, for: fullMessage) },
            openDocument: { [weak rowView] in Self.openDocument(in: rowView, for: fullMessage) },
            richCopy: { [weak rowView] in Self.richCopy(in: rowView, for: fullMessage) },
            includesTextCopy: !hasTextSelection,
            offersSelectText: selectableText == nil
          )
        },
        // An album's reactions sit on its caption (or first) item, which the bubble shows.
        accessory: message.isServiceMessage ? nil : actions.reactionPicker(for: reactionTarget(id) ?? fullMessage),
        quoteSelection: message.isServiceMessage || message.status == .sending || message.status == .failed
          ? nil
          : { text in
            ChatState.shared.quote(peer: message.peerId, id: message.messageId, markdown: MessageMarkdown.quoteLines(text))
          }
      )
    )
    // While the bubble flies back onto its row, the row keeps its shape (`liveSourceID`).
    controller.onWillDismiss = { [weak self, weak controller] in
      guard let self, self.controller === controller else { return }
      pendingCustomReaction = nil
      liveSourceID = id
    }
    controller.onDidDismiss = { [weak self, weak controller] in
      MessageContextMenuRollout.didDismiss()
      guard let self, self.controller === controller else { return }
      self.controller = nil
      releaseLiveSource()
      onDidEnd?()
    }
    return Prepared(
      controller: controller,
      row: row,
      message: fullMessage,
      size: geometry.rect.size,
      keyboardVisible: isKeyboardVisible(),
      livePreview: livePreview != nil,
      selectableText: selectableText != nil
    )
  }

  // MARK: - Reactions from the open menu

  /// Picks a reaction from the open menu: the menu stays up a moment so the bubble flies back onto
  /// the reacted row instead of the reaction popping in after it lands.
  func react(_ toggle: () -> Void) {
    if systemPresented, let id = system?.id {
      // UIKit's menu returns its preview to the row once it shows the reaction (`rowsDidUpdate`), noted
      // before the toggle in case the row updates inside it.
      pendingSystemReaction?.timeout.cancel()
      let timeout = DispatchWorkItem { [weak self] in
        self?.pendingSystemReaction = nil
        self?.systemInteraction?.dismissMenu()
      }
      pendingSystemReaction = (id, timeout)
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: timeout)
      toggle()
      return
    }
    pendingCustomReaction = controller == nil ? nil : sourceID
    // The reacted row keeps its shape until the bubble lands on it, then takes the reaction with its own
    // motion: the chips slide as the new one grows in, instead of the row changing under the bubble.
    if controller != nil, let sourceID { liveSourceID = sourceID }
    toggle()
    guard let controller else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self, weak controller] in
      guard let self, let controller, self.controller === controller, !controller.isDismissing else { return }
      controller.dismiss()
    }
  }
}

// MARK: - UIKit's menu

extension TimelineMessageMenu: UIContextMenuInteractionDelegate {
  /// Rows changed: a row that now shows the reaction picked from UIKit's menu closes it.
  func rowsDidUpdate(_ ids: Set<ChatRowID>) {
    // The bubble the menu lifted no longer matches its row: it fades onto the row as it lands.
    if let controller, !controller.isDismissing, let source = sourceID, source != liveSourceID, ids.contains(source) {
      controller.fadesPreviewOnLanding = true
    }
    if let id = pendingCustomReaction, ids.contains(id), let controller {
      // The row has the reaction: the bubble flies back onto its new shape now.
      pendingCustomReaction = nil
      DispatchQueue.main.async { [weak controller] in
        guard let controller, !controller.isDismissing else { return }
        controller.dismiss()
      }
    }
    guard let pending = pendingSystemReaction, ids.contains(pending.id) else { return }
    pending.timeout.cancel()
    pendingSystemReaction = nil
    DispatchQueue.main.async { [weak self] in self?.systemInteraction?.dismissMenu() }
  }

  /// UIKit's menu stays below the navigation bar and off the screen's sides, as the collection view
  /// asked for it (UIKit's private style hook).
  @objc func _contextMenuInteraction(
    _: UIContextMenuInteraction, styleForMenuWithConfiguration _: UIContextMenuConfiguration
  ) -> Any? {
    guard let list, let window = list.window else { return nil }
    let barBottom = list.navigationBarBottom(in: window)
    let known = navigationInset()
    let top = barBottom > 0 ? barBottom : known > 0 ? known : window.safeAreaInsets.top
    let styleClass = NSClassFromString("_UIContextMenuStyle") as? NSObject.Type
    guard let style = styleClass?.perform(NSSelectorFromString("defaultStyle"))?.takeUnretainedValue() as? NSObject
    else { return nil }
    style.setValue(
      UIEdgeInsets(top: top, left: 30, bottom: 0, right: 30),
      forKey: "preferredEdgeInsets"
    )
    return style
  }

  /// The interaction is on the list only while the system menu is in use, so it never competes
  /// with the custom menu's hold.
  @objc private func updateSystemInteraction() {
    guard let list else { return }
    if usesSystemMenu, systemInteraction == nil {
      let interaction = UIContextMenuInteraction(delegate: self)
      list.addInteraction(interaction)
      systemInteraction = interaction
    } else if !usesSystemMenu, let interaction = systemInteraction, !systemPresented {
      list.removeInteraction(interaction)
      systemInteraction = nil
    }
  }

  private static func photo(in rowView: TimelineRowView?, for message: FullMessage) -> UIImage? {
    // An album item's own tile.
    if let tile = rowView?.shownMessageView?.albumView?.tileView(messageId: message.message.messageId) {
      return (tile as? NewPhotoView)?.getCurrentImage()
    }
    return rowView?.shownMessageView?.contextMenuPhotoImage ?? rowView?.shownLegacyView?.newPhotoView.getCurrentImage()
  }

  /// Where a reaction from this row's menu goes: the row's own message, or an album's primary item.
  private func reactionTarget(_ id: ChatRowID) -> FullMessage? {
    row(id).flatMap { TimelineMessagesView.actionMessage(of: $0.content) }
  }

  /// The row's rich body as copy blocks, while the row still shows `message`.
  static func richCopy(in rowView: TimelineRowView?, for message: FullMessage) -> MessageClipboardDocument? {
    guard let messageView = rowView?.shownMessageView, messageView.content?.message.id == message.id else { return nil }
    return messageView.wholeMessageClipboardDocument()
  }

  /// Opens `message`'s file: the row's own, or one of an album's files.
  private static func openDocument(in rowView: TimelineRowView?, for message: FullMessage) {
    if let messageView = rowView?.shownMessageView {
      messageView.openContextMenuDocument(messageId: message.message.messageId)
    } else {
      rowView?.shownLegacyView?.documentView.openFile()
    }
  }

  func contextMenuInteraction(
    _: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint
  ) -> UIContextMenuConfiguration? {
    // A configuration UIKit asked for but never showed (the finger moved off) is let go.
    if let stale = system, !systemPresented {
      (stale.configuration.identifier as? ContextMenuIdentifierUIView)?.removeFromSuperview()
      system = nil
      releaseLiveSource()
    }
    guard isEnabled, usesSystemMenu, controller == nil, system == nil, let list, !list.isTracking, !list.isDecelerating,
          let target = target(at: location)
    else { return nil }
    if let action = customHoldAction(for: target.message) {
      if let messageView = target.row.shownMessageView {
        messageView.performMessageGestureAction(action, at: list.convert(location, to: messageView))
      } else {
        MessageViewActions.perform(action, on: target.message, onReactionsMenu: { [weak self] in
          self?.actions.showReactionEmojiPicker(for: $0)
        })
      }
      return nil
    }
    let id = target.id
    let fullMessage = target.message
    let message = fullMessage.message
    let menu: UIMenu
    var identifier: ContextMenuIdentifierUIView?
    if message.isServiceMessage {
      menu = actions.serviceMenu(for: message)
    } else {
      menu = actions.actionsMenu(
        for: fullMessage,
        in: row(id)?.content.album,
        photo: { [weak self] in Self.photo(in: self?.list?.view(for: id) as? TimelineRowView, for: fullMessage) },
        openDocument: { [weak self] in Self.openDocument(in: self?.list?.view(for: id) as? TimelineRowView, for: fullMessage) },
        richCopy: { [weak self] in Self.richCopy(in: self?.list?.view(for: id) as? TimelineRowView, for: fullMessage) }
      )
      // The reaction bar under the preview, as the collection view's system menu shows it.
      let view = ContextMenuIdentifierUIView(
        accessoryView: actions.reactionPicker(for: reactionTarget(id) ?? fullMessage),
        configuration: ContextMenuAccessoryConfiguration(
          location: .below, trackingAxis: .vertical, attachment: .center,
          alignment: message.out == true ? .trailing : .leading,
          attachmentOffset: -16, alignmentOffset: 0, gravity: 0
        )
      )
      list.addSubview(view)
      identifier = view
    }
    // The bitmap is taken now, before UIKit starts hiding the bubble; a late capture can be empty.
    let preview = bitmapPreview(for: target.row)
    let image = (preview?.view as? UIImageView)?.image
    let visiblePath = preview?.parameters.visiblePath
    let configuration = UIContextMenuConfiguration(identifier: identifier, previewProvider: {
      guard let image, let visiblePath else { return nil }
      let controller = UIViewController()
      controller.view = MessageContextMenuPreviewView(image: image, visiblePath: visiblePath)
      controller.preferredContentSize = image.size
      return controller
    }, actionProvider: { _ in menu })
    system = (configuration, id, preview)
    systemPresented = false
    return configuration
  }

  func contextMenuInteraction(
    _: UIContextMenuInteraction, configuration: UIContextMenuConfiguration,
    highlightPreviewForItemWithIdentifier _: any NSCopying
  ) -> UITargetedPreview? {
    guard let system, system.configuration === configuration else { return nil }
    // The press and lift animate the bubble itself while it is on screen.
    if let live = livePreview(for: system.id) {
      liveSourceID = system.id
      return live
    }
    return system.preview
  }

  func contextMenuInteraction(
    _: UIContextMenuInteraction, configuration: UIContextMenuConfiguration,
    dismissalPreviewForItemWithIdentifier _: any NSCopying
  ) -> UITargetedPreview? {
    guard let system, system.configuration === configuration else { return nil }
    // The menu returns to the row's bubble where it is now; never to another row.
    setSourceHidden(false, id: system.id)
    let live = livePreview(for: system.id)
    if live != nil { liveSourceID = system.id }
    return live
  }

  func contextMenuInteraction(
    _: UIContextMenuInteraction, willDisplayMenuFor configuration: UIContextMenuConfiguration,
    animator _: (any UIContextMenuInteractionAnimating)?
  ) {
    guard let system, system.configuration === configuration else { return }
    systemPresented = true
    // The menu draws its own preview from here on.
    setSourceHidden(true, id: system.id)
    releaseLiveSource()
    onWillDisplay?()
  }

  func contextMenuInteraction(
    _: UIContextMenuInteraction, willEndFor configuration: UIContextMenuConfiguration,
    animator: (any UIContextMenuInteractionAnimating)?
  ) {
    (configuration.identifier as? ContextMenuIdentifierUIView)?.removeFromSuperview()
    guard let system, system.configuration === configuration else { return }
    pendingSystemReaction?.timeout.cancel()
    pendingSystemReaction = nil
    let id = system.id
    let presented = systemPresented
    let finish = { [weak self] in
      guard let self, self.system?.configuration === configuration else { return }
      setSourceHidden(false, id: id)
      self.system = nil
      systemPresented = false
      releaseLiveSource()
      updateSystemInteraction()
      if presented { onDidEnd?() }
    }
    if let animator {
      animator.addAnimations { [weak self] in self?.setSourceHidden(false, id: id) }
      animator.addCompletion(finish)
    } else {
      finish()
    }
  }

  private func releaseLiveSource() {
    liveSourceID = nil
  }

  private func setSourceHidden(_ hidden: Bool, id: ChatRowID) {
    sourceID = hidden ? id : nil
    (list?.view(for: id) as? TimelineRowView)?.isMenuSourceHidden = hidden
  }

  /// The row's bubble itself, shaped by its outline, for the lift and the return.
  private func livePreview(for id: ChatRowID) -> UITargetedPreview? {
    guard let rowView = list?.view(for: id) as? TimelineRowView, let geometry = geometry(for: rowView),
          let window = geometry.view.window else { return nil }
    let parameters = UIPreviewParameters()
    parameters.backgroundColor = .clear
    let path = geometry.path
    path.apply(CGAffineTransform(translationX: geometry.rect.minX, y: geometry.rect.minY))
    parameters.visiblePath = path
    parameters.shadowPath = path
    let target = UIPreviewTarget(
      container: window,
      center: geometry.view.convert(CGPoint(x: geometry.view.bounds.midX, y: geometry.view.bounds.midY), to: window)
    )
    return Self.unmasked(UITargetedPreview(view: geometry.view, parameters: parameters, target: target))
  }

  /// A bitmap of the bubble, independent of the row, for when the row is gone or reused.
  private func bitmapPreview(for rowView: TimelineRowView) -> UITargetedPreview? {
    guard let geometry = geometry(for: rowView), let window = geometry.view.window,
          let snapshot = snapshot(of: geometry.view, in: geometry.rect) else { return nil }
    let parameters = UIPreviewParameters()
    parameters.backgroundColor = .clear
    parameters.visiblePath = geometry.path
    parameters.shadowPath = geometry.path
    let target = UIPreviewTarget(
      container: window,
      center: geometry.view.convert(CGPoint(x: geometry.rect.midX, y: geometry.rect.midY), to: window)
    )
    return Self.unmasked(UITargetedPreview(view: snapshot, parameters: parameters, target: target))
  }

  /// The unmasked platter style used for chat bubbles' irregular outlines (UIKit's KVC key).
  private static func unmasked(_ preview: UITargetedPreview) -> UITargetedPreview {
    preview.setValue(true, forKey: "prefersUnmaskedPlatterStyle")
    return preview
  }
}

extension UIView {
  /// Where the navigation bar of the controller this view is in ends, in window coordinates, or 0
  /// when there is none. Not the window's top inset plus the bar's height: with a vertical toolbar
  /// (an iPhone Duo) the status bar moves to the side, the window's top inset drops to 0, and the bar
  /// still sits below the top edge.
  func navigationBarBottom(in window: UIWindow) -> CGFloat {
    var responder: UIResponder? = self
    while let next = responder?.next {
      if let controller = next as? UIViewController {
        guard let bar = controller.navigationController?.navigationBar, bar.frame.height > 0 else { return 0 }
        return bar.convert(bar.bounds, to: window).maxY
      }
      responder = next
    }
    return 0
  }
}
