import AsyncAlgorithms
import Combine
import Foundation
import InlineKit

enum MessageListAction {
  case scrollToMsg(ScrollToMessageRequest)
  case scrollToBottom
}

enum ScrollToMessageReason: String, Sendable, Codable {
  case reply
  case pinned
  case forwarded
  case media
  case link
  case search
  /// Jumping to an unseen mention or reply from the @ button.
  case mention
  /// Jumping to an unseen reaction from the heart button.
  case reaction
  case unknown
}

struct ScrollToMessageRequest: Sendable, Equatable {
  let messageId: Int64
  let reason: ScrollToMessageReason
  /// Text of the message to highlight instead of the whole row, such as a search match.
  var quote: String? = nil
  /// The reply that was clicked, when that is what asked for the jump: the scroll button goes back to it.
  var replyMessageId: Int64? = nil
}

class ChatState {
  struct ChatStateData: Codable {
    var replyingToMsgId: Int64?
    /// Saved so an edit in progress survives a relaunch: the edited text is kept in the draft.
    var editingMsgId: Int64?
    /// The reply an edit interrupted. It comes back with the draft when the edit is over.
    var replyBeforeEdit: Int64?
    var endedEdit: EndedEdit?
    var forwardContext: ForwardContext?
    var sendSilently: Bool

    enum CodingKeys: String, CodingKey {
      case replyingToMsgId
      case editingMsgId
      case replyBeforeEdit
      case endedEdit
      case forwardContext
      case sendSilently
    }

    init(
      replyingToMsgId: Int64? = nil,
      editingMsgId: Int64? = nil,
      forwardContext: ForwardContext? = nil,
      sendSilently: Bool = false
    ) {
      self.replyingToMsgId = replyingToMsgId
      self.editingMsgId = editingMsgId
      self.forwardContext = forwardContext
      self.sendSilently = sendSilently
    }

    init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      replyingToMsgId = try container.decodeIfPresent(Int64.self, forKey: .replyingToMsgId)
      editingMsgId = try container.decodeIfPresent(Int64.self, forKey: .editingMsgId)
      replyBeforeEdit = try container.decodeIfPresent(Int64.self, forKey: .replyBeforeEdit)
      endedEdit = try container.decodeIfPresent(EndedEdit.self, forKey: .endedEdit)
      forwardContext = try container.decodeIfPresent(ForwardContext.self, forKey: .forwardContext)
      sendSilently = try container.decodeIfPresent(Bool.self, forKey: .sendSilently) ?? false
    }

    func encode(to encoder: Encoder) throws {
      var container = encoder.container(keyedBy: CodingKeys.self)
      try container.encodeIfPresent(replyingToMsgId, forKey: .replyingToMsgId)
      try container.encodeIfPresent(editingMsgId, forKey: .editingMsgId)
      try container.encodeIfPresent(replyBeforeEdit, forKey: .replyBeforeEdit)
      try container.encodeIfPresent(endedEdit, forKey: .endedEdit)
      try container.encodeIfPresent(forwardContext, forKey: .forwardContext)
      try container.encode(sendSilently, forKey: .sendSilently)
    }
  }

  // Static
  let peerId: Peer
  let chatId: Int64

  // MARK: - State

  private var data: ChatStateData

  @MainActor public var events = AsyncChannel<MessageListAction>()

  public var replyingToMsgId: Int64? {
    data.replyingToMsgId
  }

  public var editingMsgId: Int64? {
    data.editingMsgId
  }

  public var forwardContext: ForwardContext? {
    data.forwardContext
  }
  public var sendSilently: Bool {
    data.sendSilently
  }

  /// A reply, an edit or a forward shows in the bar over the composer.
  var hasMessageBar: Bool {
    data.replyingToMsgId != nil || data.editingMsgId != nil || data.forwardContext != nil
  }

  enum EndedEdit: String, Codable {
    /// Something else took its place, such as a forward into this chat.
    case replaced
    /// Its message was deleted before this launch.
    case messageGone
  }

  /// An edit is over and no composer has put the draft back yet, as when the chat is closed: until then
  /// the saved draft holds the edited text.
  var endedEdit: EndedEdit? { data.endedEdit }

  func draftReturned() {
    guard data.endedEdit != nil else { return }
    data.endedEdit = nil
    save()
  }

  public let replyingToMsgIdPublisher = PassthroughSubject<Int64?, Never>()
  public let editingMsgIdPublisher = PassthroughSubject<Int64?, Never>()
  public let forwardContextPublisher = PassthroughSubject<ForwardContext?, Never>()
  public let sendSilentlyPublisher = PassthroughSubject<Bool, Never>()
  /// Quote lines for the composer to place before what is already typed.
  public let quotePublisher = PassthroughSubject<String, Never>()
  /// Text for the composer to add after what is already typed, such as a widget's prompt.
  public let promptPublisher = PassthroughSubject<String, Never>()

  struct ForwardContext: Codable {
    var fromPeerId: Peer
    var sourceChatId: Int64
    var messageIds: [Int64]
  }

  init(peerId: Peer, chatId: Int64) {
    self.peerId = peerId
    self.chatId = chatId
    data = ChatStateData()
    if let loadedData = load() {
      data = loadedData
    }
    dropEditingIfMessageIsGone()
  }

  /// Forgets a saved edit whose message no longer exists locally, so send doesn't edit
  /// a missing message. The composer goes back to the draft the edit interrupted; without
  /// one, the edited text stays in it as a plain draft.
  private func dropEditingIfMessageIsGone() {
    guard let editingMsgId = data.editingMsgId else { return }
    let message = try? FullMessage.get(messageId: editingMsgId, chatId: chatId)
    guard message == nil else { return }
    data.endedEdit = .messageGone
    data.editingMsgId = nil
    data.replyingToMsgId = data.replyBeforeEdit
    data.replyBeforeEdit = nil
    save()
  }

  /// Scroll to a message by ID and highlight
  public func scrollTo(
    msgId: Int64, reason: ScrollToMessageReason = .unknown, quote: String? = nil, fromReply replyMessageId: Int64? = nil
  ) {
    Task { @MainActor in
      await events.send(.scrollToMsg(ScrollToMessageRequest(
        messageId: msgId, reason: reason, quote: quote, replyMessageId: replyMessageId
      )))
    }
  }

  /// Scroll to end of chat view
  public func scrollToBottom() {
    Task { @MainActor in
      await events.send(.scrollToBottom)
    }
  }

  public func setReplyingToMsgId(_ id: Int64) {
    clearForwarding()
    // The bar holds one of them: replying ends an edit, as editing ends a reply.
    guard data.editingMsgId == nil else { return endEdit(reply: id) }
    data.replyingToMsgId = id
    replyingToMsgIdPublisher.send(id)
    save()
  }

  /// Replies to a message and starts the composer with `markdown` quote lines.
  public func quote(_ markdown: String, replyingTo id: Int64) {
    setReplyingToMsgId(id)
    quotePublisher.send(markdown)
  }

  /// Replies to a message with `text` in the composer for the user to review and send.
  public func prefillPrompt(_ text: String, replyingTo id: Int64) {
    setReplyingToMsgId(id)
    promptPublisher.send(text)
  }

  public func clearReplyingToMsgId() {
    guard data.replyingToMsgId != nil else { return }
    data.replyingToMsgId = nil
    replyingToMsgIdPublisher.send(nil)
    save()
  }

  public func setEditingMsgId(_ id: Int64) {
    // Going from one edit to another keeps the first reply, as the composer keeps the first draft.
    let reply = data.editingMsgId == nil ? data.replyingToMsgId : data.replyBeforeEdit
    clearReplyingToMsgId()
    clearForwarding()
    data.replyBeforeEdit = reply
    data.editingMsgId = id
    editingMsgIdPublisher.send(id)
    save()
  }

  /// Ends the edit, if there is one, and goes back to the reply it interrupted.
  public func clearEditingMsgId() {
    endEdit(reply: data.replyBeforeEdit)
  }

  /// Ends the edit and leaves the composer replying to `reply`. Both are set before either is published:
  /// the bar goes from one to the other without closing.
  private func endEdit(reply: Int64?) {
    guard data.editingMsgId != nil else { return }
    data.editingMsgId = nil
    data.replyBeforeEdit = nil
    data.replyingToMsgId = reply
    data.endedEdit = .replaced
    editingMsgIdPublisher.send(nil)
    if let reply { replyingToMsgIdPublisher.send(reply) }
    save()
  }

  /// The bar's close button or Escape. An edit gives way to the reply it interrupted, which stays.
  func closeMessageBar() {
    if data.editingMsgId != nil {
      clearEditingMsgId()
    } else {
      clearReplyingToMsgId()
      clearForwarding()
    }
  }

  /// Leaves the composer with no reply, edit or forward.
  func clearMessageBar() {
    endEdit(reply: nil)
    clearReplyingToMsgId()
    clearForwarding()
  }

  public func setForwardingMessages(
    fromPeerId: Peer,
    sourceChatId: Int64,
    messageIds: [Int64]
  ) {
    endEdit(reply: nil)
    clearReplyingToMsgId()
    data.forwardContext = ForwardContext(
      fromPeerId: fromPeerId,
      sourceChatId: sourceChatId,
      messageIds: messageIds
    )
    forwardContextPublisher.send(data.forwardContext)
    save()
  }

  public func clearForwarding() {
    guard data.forwardContext != nil else { return }
    data.forwardContext = nil
    forwardContextPublisher.send(nil)
    save()
  }

  public func setSendSilently(_ enabled: Bool) {
    guard data.sendSilently != enabled else { return }
    data.sendSilently = enabled
    sendSilentlyPublisher.send(enabled)
    save()
  }

  public func toggleSendSilently() {
    setSendSilently(!data.sendSilently)
  }

  // MARK: - Persistance

  private var userDefaultsKey: String {
    "chat_state_\(peerId)"
  }

  private func load() -> ChatStateData? {
    guard let data = UserDefaults.standard.data(forKey: userDefaultsKey),
          let parsed = try? JSONDecoder().decode(ChatStateData.self, from: data)
    else {
      return nil
    }

    return parsed
  }

  private func save() {
    guard let data = try? JSONEncoder().encode(data) else {
      return
    }
    UserDefaults.standard.set(data, forKey: userDefaultsKey)
  }
}
