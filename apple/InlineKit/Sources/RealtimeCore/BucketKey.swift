import InlineProtocol

/// The peer a chat bucket is addressed by. A DM is addressed by the other user,
/// a thread by its chat.
public enum ChatPeer: Hashable, Sendable {
  case user(Int64)
  case chat(Int64)
}

/// One server update sequence.
public enum BucketKey: Hashable, Comparable, Sendable {
  /// The signed-in user's own bucket: dialogs, settings, membership.
  case user
  /// A space's bucket: members, profile, settings.
  case space(Int64)
  /// A chat's bucket: messages, reactions, participants.
  case chat(ChatPeer)

  /// User, then spaces, then DMs, then threads, each by ID. Every
  /// implementation goes through buckets in this order.
  private var rank: (Int, Int64) {
    switch self {
    case .user: (0, 0)
    case let .space(id): (1, id)
    case let .chat(.user(id)): (2, id)
    case let .chat(.chat(id)): (3, id)
    }
  }

  public static func < (left: BucketKey, right: BucketKey) -> Bool {
    left.rank < right.rank
  }

  /// The wire form for `getUpdates`.
  var bucket: UpdateBucket {
    var bucket = UpdateBucket()
    switch self {
    case .user:
      bucket.type = .user(UpdateBucketUser())
    case let .space(id):
      bucket.type = .space(.with { $0.spaceID = id })
    case let .chat(peer):
      bucket.type = .chat(.with {
        switch peer {
        case let .user(id): $0.peerID.type = .user(.with { $0.userID = id })
        case let .chat(id): $0.peerID.type = .chat(.with { $0.chatID = id })
        }
      })
    }
    return bucket
  }

  init?(_ peer: Peer) {
    switch peer.type {
    case let .user(user): self = .chat(.user(user.userID))
    case let .chat(chat): self = .chat(.chat(chat.chatID))
    case nil: return nil
    }
  }

  private init(chat id: Int64) {
    self = .chat(.chat(id))
  }

  /// The bucket a sequenced update belongs to.
  public init?(_ update: Update) {
    switch update.update {
    case let .newMessage(value): self.init(value.message.peerID)
    case let .editMessage(value): self.init(value.message.peerID)
    case let .deleteMessages(value): self.init(value.peerID)
    case let .clearChatHistory_p(value):
      switch value.target {
      case let .peerID(peer): self.init(peer)
      case let .spaceID(id): self = .space(id)
      case nil: return nil
      }
    case let .messageAttachment(value): self.init(value.peerID)
    case let .updateReaction(value):
      guard value.hasReaction else { return nil }
      self.init(chat: value.reaction.chatID)
    case let .deleteReaction(value): self.init(chat: value.chatID)
    case let .deleteChat(value): self.init(value.peerID)
    case .markAsUnread, .userAddedToChat, .userRemovedFromChat:
      self = .user
    case let .spaceMemberAdd(value):
      guard value.hasMember else { return nil }
      self = .space(value.member.spaceID)
    case let .spaceMemberDelete(value): self = .space(value.spaceID)
    case let .spaceMemberUpdate(value):
      guard value.hasMember else { return nil }
      self = .space(value.member.spaceID)
    case .joinSpace, .updateUserStatus, .updateUserSettings, .updatedUser, .chatPermissions,
         .dialogArchived, .dialogNotificationSettings, .dialogFollowMode, .dialogCollapsedMaxID,
         .updateReadMaxID, .unreadActivity, .chatOpen,
         // Each control is one command. Applied outside the bucket, the cursor
         // stays behind it and the next catch-up runs it a second time.
         .agentSessionControl,
         .dialogFolder, .dialogTranslation, .messageActionInvoked, .messageActionAnswered,
         .agentGrant, .agentRuntime, .agentSettings:
      self = .user
    case let .acknowledgement(value):
      guard value.hasPeerID else { return nil }
      self.init(value.peerID)
    case let .agentParticipation(value): self.init(value.participation.peerID)
    // The chat a moved session left carries the update in its own bucket.
    case let .agentSessionState(value):
      self.init(value.hasBucketPeerID ? value.bucketPeerID : value.agentSession.peerID)
    case let .newChat(value): self.init(value.chat.peerID)
    case let .chatMoved(value): self.init(value.chat.peerID)
    case let .participantAdd(value): self.init(chat: value.chatID)
    case let .participantDelete(value): self.init(chat: value.chatID)
    case let .participantGroupAdd(value): self.init(chat: value.chatID)
    case let .participantGroupDelete(value): self.init(chat: value.chatID)
    case let .chatVisibility(value): self.init(chat: value.chatID)
    case let .chatInfo(value): self.init(chat: value.chatID)
    case let .pinnedMessages(value): self.init(value.peerID)
    case let .chatSkipPts(value): self.init(chat: value.chatID)
    case let .spaceProfile(value): self = .space(value.spaceID)
    case let .spaceSettings(value): self = .space(value.spaceID)
    case .updateMessageID, .updateComposeAction, .newMessageNotification, .chatHasNewUpdates,
         .spaceHasNewUpdates, .userHasNewUpdates, .botPresence, .composeSuggestion, nil:
      return nil
    }
  }

  fileprivate init?(_ hint: UpdateChatHasNewUpdates) {
    if let key = BucketKey(hint.peerID) {
      self = key
    } else if hint.chatID != 0 {
      self.init(chat: hint.chatID)
    } else {
      return nil
    }
  }
}

/// The bucket and sequence an update makes durable, if it is sequenced.
public func updateSequence(_ update: Update) -> (bucket: BucketKey, seq: Int64)? {
  guard update.seq > 0, let bucket = BucketKey(update) else { return nil }
  return (bucket, Int64(update.seq))
}

/// The DMs whose chat is known, so an update that names one by its chat finds
/// the bucket named by the user.
struct DirectChats {
  private var users: [Int64: Int64]

  init(_ pairs: [(chatID: Int64, userID: Int64)]) {
    users = Dictionary(pairs.map { ($0.chatID, $0.userID) }, uniquingKeysWith: { $1 })
  }

  /// Returns whether this pair is news.
  mutating func insert(chatID: Int64, userID: Int64) -> Bool {
    users.updateValue(userID, forKey: chatID) != userID
  }

  /// The bucket's one true name.
  func canonical(_ key: BucketKey) -> BucketKey {
    if case let .chat(.chat(id)) = key, let userID = users[id] { .chat(.user(userID)) } else { key }
  }
}

/// How a live update is routed.
enum Routing: Equatable {
  /// A hint that a bucket has news through `target` (`nil`: latest).
  case hint(BucketKey, target: Int64?)
  /// A sequenced update for a bucket.
  case sequenced(BucketKey, seq: Int64)
  /// An unsequenced update applied as it arrives.
  case direct
  /// A sequenced update whose bucket this build cannot tell; state discovery
  /// finds it instead.
  case unknown
  /// Nothing to do: an unsequenced update this build cannot read, or a hint that
  /// names no bucket.
  case ignore

  /// `known` says whether a chat ID already names a thread's bucket.
  init(_ update: Update, directChats: DirectChats, known: (Int64) -> Bool) {
    let seq = Int64(update.seq)
    func hint(_ bucket: BucketKey, _ target: Int32) -> Routing {
      .hint(directChats.canonical(bucket), target: target == 0 ? nil : Int64(target))
    }
    switch update.update {
    case nil:
      self = seq > 0 ? .unknown : .ignore
    case let .chatHasNewUpdates(value):
      self = BucketKey(value).map { hint($0, value.updateSeq) } ?? .ignore
    case let .spaceHasNewUpdates(value):
      self = hint(.space(value.spaceID), value.updateSeq)
    case let .userHasNewUpdates(value):
      self = hint(.user, value.updateSeq)
    // Joining a chat is announced in the user bucket at this sequence.
    case .userAddedToChat where seq > 0:
      self = .hint(.user, target: seq)
    case _ where seq == 0:
      self = .direct
    default:
      guard let bucket = BucketKey(update).map(directChats.canonical) else {
        self = .unknown
        return
      }
      if case let .chat(.chat(id)) = bucket, !update.namesPeer, !known(id) {
        // Named only by its chat, and not a chat seen before: it may be a DM
        // under its other name. Discovery names it properly.
        self = .unknown
      } else {
        self = .sequenced(bucket, seq: seq)
      }
    }
  }
}

extension Update {
  /// The (chat, user) pair of the DM this update's message is in.
  var directChat: (chatID: Int64, userID: Int64)? {
    let message: Message
    switch update {
    case let .newMessage(value): message = value.message
    case let .editMessage(value): message = value.message
    default: return nil
    }
    guard case let .user(user) = message.peerID.type, message.chatID > 0 else { return nil }
    return (message.chatID, user.userID)
  }

  /// Whether it names its chat by peer, which tells a DM from a thread, rather
  /// than by chat ID alone.
  fileprivate var namesPeer: Bool {
    switch update {
    case .updateReaction, .deleteReaction, .participantAdd, .participantDelete, .participantGroupAdd,
         .participantGroupDelete, .chatVisibility, .chatInfo, .chatSkipPts:
      false
    default:
      true
    }
  }

  /// Whether a buffered live update and a fetched one at the same sequence are
  /// the same effect. A live copy can name a DM by the sender's peer while the
  /// stored copy names it for the viewer.
  func hasSameEffect(as other: Update) -> Bool {
    if self == other { return true }
    func same(_ left: Message, _ right: Message) -> Bool {
      left.id == right.id && left.chatID == right.chatID && left.fromID == right.fromID
    }
    switch (update, other.update) {
    case let (.newMessage(left), .newMessage(right)):
      return left.hasMessage && right.hasMessage && same(left.message, right.message)
    case let (.editMessage(left), .editMessage(right)):
      return left.hasMessage && right.hasMessage && same(left.message, right.message)
    case let (.deleteMessages(left), .deleteMessages(right)):
      return !left.messageIds.isEmpty && left.messageIds == right.messageIds
    case let (.messageActionInvoked(left), .messageActionInvoked(right)):
      return left.interactionID == right.interactionID
    case let (.messageActionAnswered(left), .messageActionAnswered(right)):
      return left.interactionID == right.interactionID
    default:
      return false
    }
  }

  /// Whether the server's stored copy of this update can lack something the live
  /// one has: it never keeps a form's secret answers or an answer's private link.
  var isStoredWithoutSecrets: Bool {
    switch update {
    case .messageActionInvoked, .messageActionAnswered: true
    default: false
    }
  }

  /// Whether this fetched update says something else than the live copy of the
  /// same sequence. A skip does not: the server leaves out what a later update
  /// replaces.
  func contradicts(_ live: Update) -> Bool {
    if case .chatSkipPts = update { return false }
    return !hasSameEffect(as: live)
  }
}
