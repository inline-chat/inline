import Auth
import InlineKit
import struct InlineProtocol.MessageEntities
import struct InlineProtocol.MessageEntity
import InlineUI
import Logger
import TextProcessing
import TimelineUIKit
import UIKit

/// What tapping or holding parts of a message does. Mirrors the current view's behavior; the
/// current view's copy goes away with it.
@MainActor
enum MessageViewActions {
  #if DEBUG
  /// The chat harness stands in for the server: (adds, emoji, message id, chat id).
  static var debugReactionMutation: ((Bool, String, Int64, Int64) -> Void)?
  #endif

  /// Queues a reaction change on the durable RealtimeV2 transaction queue (same pattern as macOS).
  static func sendReactionMutation(_ transaction: AddReactionTransaction) {
    #if DEBUG
    if let debug = debugReactionMutation {
      return debug(true, transaction.context.emoji, transaction.context.messageId, transaction.context.chatId)
    }
    #endif
    Task(priority: .userInitiated) { await Api.realtime.sendQueued(transaction) }
  }

  static func sendReactionMutation(_ transaction: DeleteReactionTransaction) {
    #if DEBUG
    if let debug = debugReactionMutation {
      return debug(false, transaction.context.emoji, transaction.context.messageId, transaction.context.chatId)
    }
    #endif
    Task(priority: .userInitiated) { await Api.realtime.sendQueued(transaction) }
  }

  /// Deletes a sent message on the server; it leaves the chat once the server acknowledges,
  /// and stays with an error toast if the server rejects it. Local-only ids (unsent messages)
  /// never reach the server.
  static func sendDeleteMessage(messageId: Int64, peerId: Peer, chatId: Int64) {
    guard messageId > 0 else { return }
    Task(priority: .userInitiated) { @MainActor in
      do {
        try await MessageDeletion.delete(messageIds: [messageId], peerId: peerId, chatId: chatId)
      } catch is CancellationError {
      } catch {
        ToastManager.shared.showToast(MessageDeletion.failureMessage(for: error), type: .error)
      }
    }
  }

  /// The shared Delete confirmation (`MessageDeletion.confirmation`) as a UIKit alert.
  static func confirmDeleteMessage(
    count: Int = 1,
    from presenter: UIViewController?,
    onConfirm: @escaping @MainActor () -> Void
  ) {
    guard let presenter else { return }
    let copy = MessageDeletion.confirmation(count: count)
    let alert = UIAlertController(title: copy.title, message: copy.message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: copy.cancelTitle, style: .cancel))
    alert.addAction(UIAlertAction(title: copy.confirmTitle, style: .destructive) { _ in onConfirm() })
    presenter.present(alert, animated: true)
  }

  /// True when the character carries something tappable.
  static func isInteractive(_ text: NSAttributedString, at index: Int) -> Bool {
    guard index >= 0, index < text.length else { return false }
    let keys: [NSAttributedString.Key] = [
      .mentionUserId, .mentionGroupId, .threadLink, .inlineCode, .botCommand, .emailAddress, .phoneNumber,
    ]
    if keys.contains(where: { text.attribute($0, at: index, effectiveRange: nil) != nil }) {
      return true
    }
    return linkURL(in: text, at: index) != nil
  }

  static func handleTap(
    in text: NSAttributedString,
    at index: Int,
    message: FullMessage,
    spaceId: Int64?,
    presenter: UIViewController?
  ) {
    guard index >= 0, index < text.length else { return }
    let peer = message.message.peerId

    if let userId = text.attribute(.mentionUserId, at: index, effectiveRange: nil) as? Int64 {
      let agentId = text.attribute(.mentionAgentId, at: index, effectiveRange: nil) as? Int64
      openUser(userId, agentId: agentId, peer: peer)
      return
    }
    if let groupId = text.attribute(.mentionGroupId, at: index, effectiveRange: nil) as? Int64 {
      NotificationCenter.default.post(
        name: .userGroupMentionTapped,
        object: nil,
        userInfo: ["target": UserGroupMentionTarget(groupId: groupId, spaceId: spaceId)]
      )
      return
    }
    if let target = text.attribute(.threadLink, at: index, effectiveRange: nil) as? ThreadLinkTarget {
      ThreadLinkNavigator.open(target: target)
      return
    }
    var range = NSRange(location: 0, length: 0)
    if text.attribute(.inlineCode, at: index, effectiveRange: &range) as? Bool == true {
      copy((text.string as NSString).substring(with: range), toast: "Copied code")
      return
    }
    if let command = text.attribute(.botCommand, at: index, effectiveRange: &range) as? String, range.length > 0 {
      sendBotCommand(command.isEmpty ? (text.string as NSString).substring(with: range) : command, message: message)
      return
    }
    if let email = text.attribute(.emailAddress, at: index, effectiveRange: nil) as? String {
      copy(email, toast: "Copied email")
      return
    }
    if let phone = text.attribute(.phoneNumber, at: index, effectiveRange: nil) as? String {
      copy(phone, toast: "Copied number")
      return
    }
    if let url = linkURL(in: text, at: index) {
      if let mention = inlineMentionTarget(from: url) {
        openUser(mention.userId, agentId: mention.agentId, peer: peer)
      } else {
        InAppBrowser.shared.open(url, from: presenter)
      }
    }
  }

  static func toggleReaction(_ emoji: String, on message: FullMessage) {
    let currentUserID = MessageViewContent.currentUserId ?? 0
    let model = message.message
    if message.reactions.contains(where: { $0.reaction.emoji == emoji && $0.reaction.userId == currentUserID }) {
      sendReactionMutation(.deleteReaction(emoji: emoji, message: model))
    } else {
      sendReactionMutation(.addReaction(emoji: emoji, message: model))
    }
  }

  static func canReact(to message: FullMessage) -> Bool {
    message.message.status != .sending && message.message.status != .failed
  }

  /// Adds an emoji tapped in the message's text. It never removes one: that stays with the reaction's pill, and a tap
  /// on an emoji that is already yours, or `isSent` and on its way, sends nothing.
  /// - Returns: false when the message takes no reactions.
  @discardableResult
  static func reactFromText(_ emoji: String, on message: FullMessage, isSent: Bool = false) -> Bool {
    guard canReact(to: message) else { return false }
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    let currentUserID = MessageViewContent.currentUserId ?? 0
    guard !isSent,
          !message.reactions.contains(where: { $0.reaction.emoji == emoji && $0.reaction.userId == currentUserID })
    else { return true }
    sendReactionMutation(.addReaction(emoji: emoji, message: message.message))
    ReactionPickerEmojiUsageStore.recordPick(emoji)
    return true
  }

  /// Whether a tap on `view` already does something: it closes the chat's keyboard, stops the moving list, or is
  /// VoiceOver activating the whole message.
  static func isTapTaken(on view: UIView) -> Bool {
    if UIAccessibility.isVoiceOverRunning { return true }
    var ancestor = view.superview
    while let current = ancestor {
      if let list = current as? TimelineListView<ChatRowID>,
         list.isDecelerating || CACurrentMediaTime() - list.lastFlightCatch < 0.15 { return true }
      if let list = current as? UIScrollView, list.isDecelerating { return true }
      if let chat = current as? ChatContainerView { return chat.isBottomFieldFocused }
      ancestor = current.superview
    }
    return false
  }

  /// Opens where a forwarded message came from: the original message, or the sender's chat
  /// when the original is private. `scene` is the window it was tapped in, which is the one that moves.
  static func openForwardSource(of fullMessage: FullMessage, in scene: UIWindowScene?) {
    let message = fullMessage.message
    guard let forwardedMessageId = message.forwardFromMessageId else { return }

    var forwardPeer: Peer?
    if let peerUserId = message.forwardFromPeerUserId {
      let currentUserId = Auth.shared.getCurrentUserId()
      if let senderId = message.forwardFromUserId, senderId != currentUserId {
        forwardPeer = .user(id: senderId)
      } else {
        forwardPeer = .user(id: peerUserId)
      }
    } else if let threadId = message.forwardFromPeerThreadId {
      forwardPeer = .thread(id: threadId)
    }

    if fullMessage.forwardHeaderIsPrivate,
       let forwardPeer,
       let userId = forwardPeer.asUserId(),
       forwardPeer != message.peerId
    {
      NotificationCenter.default.post(
        name: Notification.Name("NavigateToForwardDestination"),
        object: scene,
        userInfo: ["peerUserId": userId]
      )
      return
    }

    if forwardPeer == nil || forwardPeer == message.peerId {
      NotificationCenter.default.post(
        name: Notification.Name("ScrollToRepliedMessage"),
        object: nil,
        userInfo: [
          "repliedToMessageId": forwardedMessageId, "chatId": message.chatId, "sourceMessageId": message.messageId,
        ]
      )
      return
    }

    if let forwardPeer {
      var userInfo: [AnyHashable: Any] = ["messageId": forwardedMessageId]
      if let userId = forwardPeer.asUserId() {
        userInfo["peerUserId"] = userId
      }
      if let threadId = forwardPeer.asThreadId() {
        userInfo["peerThreadId"] = threadId
      }
      NotificationCenter.default.post(
        name: Notification.Name("NavigateToForwardedMessage"),
        object: scene,
        userInfo: userInfo
      )
    }
  }

  /// "Never show previews from this site", when the chat's space allows exclusions.
  static func neverShowPreviewAction(for attachment: FullAttachment, in message: Message) -> URLPreviewView.NeverShowPreviewAction? {
    guard let url = attachment.urlPreview?.openURL else { return nil }
    guard let context = SpaceUrlPreviewExclusionAccess.context(peer: message.peerId, url: url) else { return nil }
    let peerId = message.peerId
    let messageId = message.messageId
    return URLPreviewView.NeverShowPreviewAction(host: context.pattern.host) {
      Task {
        do {
          _ = try await Api.realtime.send(.addSpaceUrlPreviewExclusion(
            spaceId: context.spaceId,
            host: context.pattern.host,
            pathPrefix: nil,
            peerId: peerId,
            messageId: messageId
          ))
        } catch {
          Log.shared.error("Failed to exclude URL preview host", error: error)
          await MainActor.run {
            ToastManager.shared.showToast(String(localized: "Update failed"), type: .error, systemImage: "exclamationmark.triangle")
          }
        }
      }
    }
  }

  /// Removes a link preview from your own message.
  static func removeURLPreview(_ attachment: FullAttachment, from message: Message) {
    guard let attachmentId = attachment.attachment.attachmentId else {
      Log.shared.error("Missing URL preview attachment id for deletion")
      return
    }
    let peerId = message.peerId
    let messageId = message.messageId
    Task {
      do {
        _ = try await Api.realtime.send(.deleteMessageAttachment(
          peerId: peerId,
          messageId: messageId,
          attachmentId: attachmentId
        ))
      } catch {
        Log.shared.error("Failed to remove URL preview attachment", error: error)
        await MainActor.run {
          ToastManager.shared.showToast(String(localized: "Remove failed"), type: .error, systemImage: "exclamationmark.triangle")
        }
      }
    }
  }

  /// The thread summary's long-press menu. A subthread can also be deleted from here.
  static func threadSummaryMenu(for message: Message, presenter: @escaping () -> UIViewController?) -> UIMenu {
    let isDisabled = message.status == .sending || message.status == .failed
    let attributes: UIMenuElement.Attributes = isDisabled ? [.disabled] : []
    var actions: [UIMenuElement] = [
      UIAction(
        title: message.isSubthreadPlacement ? String(localized: "Open Subthread") : String(localized: "Open Thread"),
        image: UIImage(systemName: "arrow.turn.down.right"),
        attributes: attributes
      ) { _ in ReplyThreadNavigator.open(message: message, source: .menu) },
      UIAction(title: String(localized: "Copy Link"), image: UIImage(systemName: "link"), attributes: attributes) { _ in
        ReplyThreadNavigator.copyLink(message: message)
      },
      UIAction(
        title: String(localized: "Open"),
        subtitle: String(localized: "Add to Open Chats"),
        image: UIImage(systemName: "tray.and.arrow.down"),
        attributes: attributes
      ) { _ in ReplyThreadNavigator.addToInbox(message: message) },
    ]
    if message.isSubthreadPlacement {
      actions.append(UIAction(title: String(localized: "Delete"), image: UIImage(systemName: "trash"), attributes: .destructive) { _ in
        confirmDelete(message, from: presenter())
      })
    }
    return UIMenu(children: actions)
  }

  private static func confirmDelete(_ message: Message, from presenter: UIViewController?) {
    confirmDeleteMessage(from: presenter) {
      sendDeleteMessage(messageId: message.messageId, peerId: message.peerId, chatId: message.chatId)
    }
  }

  /// Scrolls to the message a reply quotes. The reply goes along (`sourceMessageId`): the timeline's scroll
  /// button comes back to it.
  static func openRepliedMessage(of message: Message) {
    guard let repliedId = message.repliedToMessageId else { return }
    NotificationCenter.default.post(
      name: Notification.Name("ScrollToRepliedMessage"),
      object: nil,
      userInfo: ["repliedToMessageId": repliedId, "chatId": message.chatId, "sourceMessageId": message.messageId]
    )
  }

  /// Loads a quoted message that isn't in the local database yet.
  static func fetchRepliedMessageIfNeeded(for message: Message) {
    guard let repliedId = message.repliedToMessageId, repliedId > 0 else { return }
    let peer = message.peerId
    let chatId = message.chatId
    Task.detached(priority: .utility) {
      await TargetMessagesFetcher.shared.ensureCachedOnce(peer: peer, chatId: chatId, messageIds: [repliedId])
    }
  }

  static func toggleAcknowledgement(on message: FullMessage) {
    guard let action = message.acknowledgementAction(currentUserId: Auth.shared.getCurrentUserId()) else { return }
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    let target = message
    Task {
      do {
        try await Api.realtime.send(.acknowledgeMessages(message: target, action: action))
      } catch {
        Log.scoped("Acknowledgement").error("Failed to update Ack", error: error)
        ToastManager.shared.showToast(String(localized: "Could not update Ack"), type: .error, systemImage: "exclamationmark.triangle.fill")
      }
    }
  }

  static func perform(
    _ action: MessageGestureAction,
    on message: FullMessage,
    onReactionsMenu: ((FullMessage) -> Void)?
  ) {
    switch action {
    case .none:
      return
    case .toggleAck:
      toggleAcknowledgement(on: message)
    case .reply:
      guard message.canReply else { return }
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      ChatState.shared.setReplyingMessageId(peer: message.message.peerId, id: message.message.messageId)
    case .reactionsMenu:
      onReactionsMenu?(message)
    case .toggleHeart, .toggleThumbsUp:
      guard let baseEmoji = action.reactionEmoji else { return }
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      toggleReaction(EmojiSkinTonePreferenceStore.current().applying(to: baseEmoji), on: message)
    }
  }

  // MARK: - Helpers

  private static func openUser(_ userId: Int64, agentId: Int64?, peer: Peer) {
    guard let agentId else {
      NotificationCenter.default.post(name: Notification.Name("MentionTapped"), object: nil, userInfo: ["userId": userId])
      return
    }
    Task { @MainActor in
      guard !(await BotAgentMentionNavigator.open(agentId: agentId, botUserId: userId, peer: peer)) else { return }
      NotificationCenter.default.post(name: Notification.Name("MentionTapped"), object: nil, userInfo: ["userId": userId])
    }
  }

  private static func copy(_ string: String, toast: String) {
    UIPasteboard.general.string = string
    ToastManager.shared.showToast(toast, type: .success, systemImage: "doc.on.doc")
  }

  private static func sendBotCommand(_ command: String, message: FullMessage) {
    // Commands that take arguments go into compose instead of getting the bot's usage back.
    if PeerBotCommandsStore.shared.commandTakesArguments(command, peer: message.message.peerId) {
      MessageComposeRequests.shared.post(command, from: message.message)
      return
    }
    var entity = MessageEntity()
    entity.type = .botCommand
    entity.offset = 0
    entity.length = Int64((command as NSString).length)
    var entities = MessageEntities()
    entities.entities = [entity]
    Task {
      do {
        try await Api.realtime.send(.sendMessage(
          text: command,
          peerId: message.message.peerId,
          chatId: message.message.chatId,
          replyToMsgId: nil,
          isSticker: nil,
          entities: entities
        ))
      } catch {
        ToastManager.shared.showToast(String(localized: "Failed to send command"), type: .error, systemImage: "exclamationmark.triangle.fill")
      }
    }
  }

  static func linkURL(in text: NSAttributedString, at index: Int) -> URL? {
    guard index >= 0, index < text.length,
          text.attribute(.mentionUserId, at: index, effectiveRange: nil) == nil
    else { return nil }
    let value = text.attribute(.link, at: index, effectiveRange: nil)
    if let url = value as? URL {
      return LinkDetector.isSupportedLinkURL(url) ? url : nil
    }
    guard let string = value as? String else { return nil }
    if let url = URL(string: string), LinkDetector.isSupportedLinkURL(url) {
      return url
    }
    guard !string.contains("://"),
          let url = URL(string: "https://\(string)"),
          let scheme = url.scheme?.lowercased(),
          ["http", "https"].contains(scheme)
    else { return nil }
    return url
  }

  private static func inlineMentionTarget(from url: URL) -> (userId: Int64, agentId: Int64?)? {
    guard url.scheme?.lowercased() == "inline", url.host?.lowercased() == "user" else { return nil }
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    let agentId = items.first { $0.name.lowercased() == "agent_id" }?.value.flatMap(Int64.init).flatMap { $0 > 0 ? $0 : nil }
    let queryId = items.first { ["id", "user_id"].contains($0.name.lowercased()) }?.value
    if let queryId, let userId = Int64(queryId), userId > 0 {
      return (userId, agentId)
    }
    guard let last = url.pathComponents.last, let userId = Int64(last), userId > 0 else { return nil }
    return (userId, agentId)
  }
}
