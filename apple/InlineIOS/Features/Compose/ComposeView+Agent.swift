import Combine
import GRDB
import InlineKit
import SwiftUI
import UIKit

/// The agent card.
///
/// While an Agent in Detailed mode gets the message, and in a thread one
/// follows, Compose becomes a card: the plus moves inside, the text spans the
/// card, and a row under it shows the Agents that get the message with their
/// settings, or says that none does. Chats with people, Friendly mode and
/// hidden controls keep the bar. While a turn runs, Stop is its own circle just
/// left of send, in both layouts: send never moves or changes. The shared
/// `ComposeAgentChainModel` decides all of it, as on the Mac.
extension ComposeView {
  /// Height the agent row adds under the text.
  static let agentRowExtraHeight: CGFloat = 34
  static let agentRowHeight: CGFloat = 32

  var showsOutsidePlusButton: Bool {
    !isVoiceActive && !isAgentLayout
  }

  var agentLayoutIsWanted: Bool {
    agentRowState.isAvailable && !isVoiceActive
  }

  /// The Stop circle and the gap that keeps it apart from send.
  static let agentStopSize: CGFloat = 32
  static let agentStopSendGap: CGFloat = 8

  var showsAgentStop: Bool {
    agentRunWork != nil && !isVoiceActive
  }

  func makeAgentRowHostingController() -> UIHostingController<ComposeAgentRowHost> {
    let controller = UIHostingController(rootView: ComposeAgentRowHost(
      state: agentRowState,
      onAttach: { [weak self] in self?.plusTapped() },
      onSettings: { [weak self] agent, frame in self?.presentAgentSettings(agent, from: frame) },
      onUsage: { [weak self] agent, frame in self?.presentAgentUsage(agent, from: frame) }
    ))
    controller.safeAreaRegions = []
    controller.sizingOptions = []
    let view = controller.view!
    view.translatesAutoresizingMaskIntoConstraints = false
    view.backgroundColor = .clear
    view.isHidden = true
    view.alpha = 0
    return controller
  }

  func makeAgentStopHostingController() -> UIHostingController<ComposeAgentStopHost> {
    let controller = UIHostingController(rootView: ComposeAgentStopHost(state: agentRowState))
    controller.safeAreaRegions = []
    controller.sizingOptions = []
    let view = controller.view!
    view.translatesAutoresizingMaskIntoConstraints = false
    view.backgroundColor = .clear
    view.isHidden = true
    view.alpha = 0
    return controller
  }

  // MARK: Model

  func configureAgentChain() {
    guard let peerId else {
      tearDownAgentChain()
      return
    }
    // One model per peer: the chat ID arrives separately and is not needed,
    // since only Agent threads write a preset and their peer carries the ID.
    if let agentChain, agentChain.peer == peerId { return }
    tearDownAgentChain()

    let threadID = peerId.asThreadId()
    let model = ComposeAgentChainModel(
      peer: peerId,
      chatID: chatId,
      peerUser: peerId.asUserId().flatMap(Self.localUser(id:)),
      database: AppDatabase.shared,
      updateAgentContext: { context in
        guard let threadID else { return }
        _ = try await Api.realtime.send(.updateChatInfo(
          chatID: threadID,
          title: nil,
          emoji: nil,
          agentContext: context
        ))
      }
    )
    agentChain = model
    agentRowState.model = model
    // Both publishers fire before the model stores the new value, so only
    // the delivered value is read. Applied in place so an agent DM or thread
    // opens as a card on its first frame.
    model.$isAvailable
      .removeDuplicates()
      .sink { [weak self] available in
        guard let self else { return }
        agentRowState.isAvailable = available
        applyAgentLayout(agentLayoutIsWanted, animated: window != nil)
        #if DEBUG
        if available { applyAgentHarnessOverrides() }
        #endif
      }
      .store(in: &agentCancellables)
    model.$runWork
      .removeDuplicates()
      .sink { [weak self] work in
        guard let self else { return }
        agentRunWork = work
        updateAgentStopButton(animated: window != nil)
      }
      .store(in: &agentCancellables)
    model.start()
    updateAgentDraftTarget()
    updateAgentReplyTarget()
  }

  /// Cancels the model's work without touching layout; safe from deinit.
  func stopAgentChain() {
    agentCancellables.removeAll()
    agentChain?.stop()
  }

  func tearDownAgentChain() {
    stopAgentChain()
    agentChain = nil
    agentRowState.model = nil
    agentRowState.isAvailable = false
    agentRunWork = nil
    applyAgentLayout(false, animated: false)
    updateAgentStopButton(animated: false)
  }

  /// The names in the draft decide who it is for.
  func updateAgentDraftTarget() {
    guard let agentChain else { return }
    agentChain.updateDraft(textView.attributedText ?? NSAttributedString())
  }

  func updateAgentReplyTarget() {
    agentChain?.updateReply(toUserID: replyAuthor)
  }

  /// Who wrote the message this one replies to.
  var replyAuthor: Int64? {
    let replyID = peerId.flatMap { ChatState.shared.getState(peer: $0).replyingMessageId }
    return replyID.flatMap { try? FullMessage.get(messageId: $0, chatId: chatId ?? 0)?.message.fromId }
  }

  /// The memory cache first, then the local database, so a DM whose user is
  /// not warmed yet still resolves its Agent on the first frame.
  private static func localUser(id: Int64) -> User? {
    if let cached = ObjectCache.shared.getCachedUser(id: id)?.user { return cached }
    return try? AppDatabase.shared.reader.read { db in try User.fetchOne(db, id: id) }
  }

  // MARK: Layout

  func applyAgentLayout(_ shown: Bool, animated: Bool) {
    guard shown != isAgentLayout else { return }
    isAgentLayout = shown

    // The side plus first; it flushes layout before its own change.
    updateComposeWidth(showsSideButton: showsOutsidePlusButton, animated: animated)

    // Then the text, the row and the card height in one pass, so the text
    // never squeezes against a row the card has not grown for yet.
    if shown { agentRowView.isHidden = false }
    let change = {
      if shown {
        self.textViewBottomToContentConstraint?.isActive = false
        self.textViewBottomToAgentRowConstraint?.isActive = true
      } else {
        self.textViewBottomToAgentRowConstraint?.isActive = false
        self.textViewBottomToContentConstraint?.isActive = true
      }
      self.applyTrailingConstraints()
      self.agentRowView.alpha = shown ? 1 : 0
      // Measure the text at its new width before sizing the card.
      self.layoutIfNeeded()
      self.updateHeight(animated: animated)
    }
    let finish = { [weak self] in
      guard let self else { return }
      agentRowView.isHidden = !isAgentLayout
    }
    guard animated else {
      change()
      finish()
      return
    }
    UIView.animate(
      withDuration: 0.22,
      delay: 0,
      options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseInOut],
      animations: change
    ) { _ in
      finish()
    }
  }

  /// The text (bar) or the row (card) ends at send, or at Stop while it
  /// shows. Deactivates before activating so no two ever conflict.
  func applyTrailingConstraints() {
    let stop = showsAgentStop
    let card = isAgentLayout
    let off = [
      card || stop ? textViewTrailingToSendConstraint : nil,
      card || !stop ? textViewTrailingToStopConstraint : nil,
      card ? nil : textViewTrailingToContentConstraint,
      stop ? agentRowTrailingToSendConstraint : nil,
      stop ? nil : agentRowTrailingToStopConstraint,
    ]
    let on = [
      !card && !stop ? textViewTrailingToSendConstraint : nil,
      !card && stop ? textViewTrailingToStopConstraint : nil,
      card ? textViewTrailingToContentConstraint : nil,
      stop ? agentRowTrailingToStopConstraint : agentRowTrailingToSendConstraint,
    ]
    for constraint in off.compactMap({ $0 }) where constraint.isActive { constraint.isActive = false }
    for constraint in on.compactMap({ $0 }) where !constraint.isActive { constraint.isActive = true }
  }

  /// Shows Stop beside send while the chat has Agent work; the text or the
  /// row makes room for it in the same pass.
  func updateAgentStopButton(animated: Bool) {
    updateStickerButton()
    let shown = showsAgentStop
    let isShowing = !agentStopView.isHidden && agentStopView.alpha > 0
    guard shown != isShowing else {
      applyTrailingConstraints()
      return
    }
    if shown {
      agentStopView.isHidden = false
      agentStopView.transform = CGAffineTransform(scaleX: 0.6, y: 0.6)
    }
    let change = {
      self.applyTrailingConstraints()
      self.agentStopView.alpha = shown ? 1 : 0
      self.agentStopView.transform = shown ? .identity : CGAffineTransform(scaleX: 0.6, y: 0.6)
      // In the bar the text narrows for Stop and may wrap: measure, then size.
      self.layoutIfNeeded()
      self.updateHeight(animated: animated)
    }
    let finish = { [weak self] in
      guard let self else { return }
      agentStopView.isHidden = !showsAgentStop
      agentStopView.transform = .identity
    }
    guard animated else {
      change()
      finish()
      return
    }
    UIView.animate(
      withDuration: 0.32,
      delay: 0,
      usingSpringWithDamping: 0.82,
      initialSpringVelocity: 0,
      options: [.allowUserInteraction, .beginFromCurrentState],
      animations: change
    ) { _ in
      finish()
    }
  }

  // MARK: Settings

  /// The chip's sheet: model, reasoning, permissions and, before the first
  /// turn, the folder. A half-height sheet on iPhone, a popover on iPad.
  func presentAgentSettings(_ agent: ComposeAgentControls, from globalFrame: CGRect) {
    guard let agentChain, let presenter = attachmentPickerPresenter() else { return }
    agent.prepareUsage()
    let controller = UIHostingController(rootView: ComposeAgentSettingsSheet(
      agent: agent,
      showsUsage: agentChain.agents.count > 1
    ))
    if traitCollection.horizontalSizeClass == .regular {
      controller.modalPresentationStyle = .popover
      controller.preferredContentSize = CGSize(width: 360, height: 460)
      if let popover = controller.popoverPresentationController {
        popover.sourceView = agentRowView
        popover.sourceRect = agentRowView.convert(globalFrame, from: nil)
        popover.permittedArrowDirections = [.down]
      }
    } else {
      controller.modalPresentationStyle = .pageSheet
      if let sheet = controller.sheetPresentationController {
        sheet.detents = [.medium(), .large()]
        sheet.prefersGrabberVisible = true
        sheet.prefersScrollingExpandsWhenScrolledToEdge = false
      }
    }
    presenter.present(controller, animated: true)
  }

  #if DEBUG
  /// The timeline harness's draft and open sheet, for screenshots.
  private func applyAgentHarnessOverrides() {
    if let draft = ComposeDebugOverrides.agentDraft, textView.text.isEmpty {
      ComposeDebugOverrides.agentDraft = nil
      if let userID = ComposeDebugOverrides.agentDraftMention {
        ComposeDebugOverrides.agentDraftMention = nil
        let name = ObjectCache.shared.get([.user(userID)]).user(userID)?.user.displayName ?? ""
        let text = NSMutableAttributedString(
          string: "@\(name)", attributes: [.mentionUserId: userID, .foregroundColor: UIColor.link]
        )
        text.append(NSAttributedString(string: " \(draft)", attributes: [.foregroundColor: UIColor.label]))
        text.addAttribute(.font, value: textView.font ?? .systemFont(ofSize: 17), range: NSRange(location: 0, length: text.length))
        textView.attributedText = text
      } else {
        textView.text = draft
      }
      textViewDidChange(textView)
    }
    guard ComposeDebugOverrides.opensAgentSettings else { return }
    ComposeDebugOverrides.opensAgentSettings = false
    presentHarnessSettings(attempt: 0)
  }

  /// Waits until the card is on screen with nothing presented, then opens.
  private func presentHarnessSettings(attempt: Int) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
      guard let self else { return }
      let presenter = attachmentPickerPresenter()
      let ready = window != nil && isAgentLayout && agentRowView.bounds.width > 0
        && presenter != nil && presenter?.presentedViewController == nil
      guard ready else {
        if attempt < 30 { presentHarnessSettings(attempt: attempt + 1) }
        return
      }
      guard let agent = agentChain?.agents.first else { return }
      presentAgentSettings(agent, from: agentRowView.convert(CGRect(x: 38, y: 0, width: 160, height: 32), to: nil))
    }
  }
  #endif

  // MARK: Usage

  /// The ring's popover: 5-hour and weekly limits, then this thread's context.
  func presentAgentUsage(_ agent: ComposeAgentControls, from globalFrame: CGRect) {
    guard let presenter = attachmentPickerPresenter() else { return }
    agent.prepareUsage()
    let controller = UIHostingController(rootView: ComposeAgentUsageView(agent: agent))
    controller.modalPresentationStyle = .popover
    controller.preferredContentSize = CGSize(width: 300, height: 200)
    controller.sizingOptions = .preferredContentSize
    if let popover = controller.popoverPresentationController {
      popover.sourceView = agentRowView
      popover.sourceRect = agentRowView.convert(globalFrame, from: nil)
      popover.permittedArrowDirections = [.down]
      popover.delegate = agentPopoverDelegate
    }
    presenter.present(controller, animated: true)
  }
}

/// Keeps the usage popover a popover on iPhone instead of a sheet.
final class ComposeAgentPopoverDelegate: NSObject, UIPopoverPresentationControllerDelegate {
  func adaptivePresentationStyle(
    for controller: UIPresentationController,
    traitCollection: UITraitCollection
  ) -> UIModalPresentationStyle {
    .none
  }
}
