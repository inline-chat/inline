import AsyncAlgorithms
import Foundation
import InlineProtocol
@testable import RealtimeV2

/// A small in-memory server for the model-based sync test. It is the oracle: after any schedule,
/// the replica must end up equal to it.
///
/// It answers the way `server/src/functions/updates.getUpdates.ts` and `updates.getUpdatesState.ts` do:
///
/// - a page accounts for every sequence it advances, as an update or a skipped sequence;
/// - chat pages re-read the current message, so a deleted message replays as `chatSkipPts`;
/// - a non-empty page carries sidecars with the chat's current sequence and unread count, even when
///   the page itself ends earlier;
/// - a dialog that was never read has no `readMaxID` (`encodeDialog.ts`);
/// - discovery pushes its hints before its result, for buckets changed at or after the given date;
/// - a read on another device is pushed without a sequence and journaled in the user bucket with the
///   unread count at that moment.
///
/// It is the far side of a connection. Pushes and RPC results share one ordered wire, as on a socket.
/// Nothing but pongs moves by itself: the test decides when a call is served, when a frame is delivered
/// and when the connection dies.
actor SyncServerModel: Transport {
  enum Bucket: Hashable, Sendable {
    case user
    case chat(Int64)

    var key: BucketKey {
      switch self {
        case .user: .user
        case let .chat(id): .chat(peer: SyncServerModel.peer(id))
      }
    }
  }

  struct Message: Sendable {
    let id: Int64
    let fromID: Int64
    let date: Int64
    var text: String
    var editDate: Int64?
    var rev: Int64 = 0
  }

  struct Chat: Sendable {
    let id: Int64
    var title: String
    var messages: [Int64: Message] = [:]
    var nextMessageID: Int64 = 1
    var readMaxID: Int64 = 0

    func unreadCount(selfID: Int64) -> Int {
      messages.values.count { $0.fromID != selfID && $0.id > readMaxID }
    }
  }

  private enum Record {
    case newMessage(Int64)
    case editMessage(Int64)
    case deleteMessages([Int64])
    case title(String)
    case read(chatID: Int64, maxID: Int64, unreadCount: Int)
    case irrelevant
  }

  private struct Entry {
    let seq: Int64
    let date: Int64
    let record: Record
  }

  struct Frame: Sendable {
    enum Body: Sendable {
      case push([InlineProtocol.Update])
      case result(callID: UInt64, InlineProtocol.RpcResult.OneOf_Result)
    }

    let body: Body
    /// When the server built it, on the model's own clock of changes.
    let version: Int
    /// Chats whose current unread count this frame states in a form the client can order.
    let toldChats: [Int64]

    var isPush: Bool {
      if case .push = body { true } else { false }
    }

    var isLiveUpdate: Bool {
      guard case let .push(updates) = body else { return false }
      return !updates.contains { if case .chatHasNewUpdates = $0.update { true } else { false } }
    }
  }

  private struct Call {
    let label: String
    let input: RpcCall.OneOf_Input?
  }

  struct State: Sendable {
    let chats: [Int64: Chat]
    let heads: [Bucket: (seq: Int64, date: Int64)]
    /// Sequence of each message's `newMessage` record, per chat.
    let messageSequences: [Int64: [Int64: Int64]]
    /// Chats where a deletion lowered the unread count and no later frame has stated it to the client.
    let unknowableUnread: Set<Int64>
    let unexpectedCalls: [String]
  }

  nonisolated let events = AsyncChannel<TransportEvent>()

  let selfID: Int64
  private let pageLimit: Int
  private(set) var now: Int64
  /// Whether a client that connects gets through.
  private var isReachable = false
  private(set) var isConnected = false
  /// Events leave in order and never hold back who causes them.
  private let outbox: AsyncStream<TransportEvent>.Continuation
  private var messageID: UInt64 = 0
  private var chats: [Int64: Chat] = [:]
  private var journals: [Bucket: [Entry]] = [:]
  private var version = 0
  private var unreadChangedSilentlyAt: [Int64: Int] = [:]
  private var unreadToldAt: [Int64: Int] = [:]
  private var calls: [UInt64: Call] = [:]
  private var inbox: [UInt64] = []
  private var wire: [Frame] = []
  private var unexpectedCalls: [String] = []

  init(selfID: Int64, now: Int64, pageLimit: Int) {
    self.selfID = selfID
    self.now = now
    self.pageLimit = pageLimit
    let (stream, continuation) = AsyncStream.makeStream(of: TransportEvent.self)
    outbox = continuation
    Task { [events] in
      for await event in stream { await events.send(event) }
      events.finish()
    }
  }

  deinit { outbox.finish() }

  // MARK: - Server events

  func addChat(id: Int64, title: String) {
    chats[id] = Chat(id: id, title: title)
  }

  func advance(seconds: Int64) {
    now += seconds
  }

  func post(chatID: Int64, fromID: Int64, text: String) -> Int64 {
    let id = chats[chatID]!.nextMessageID
    chats[chatID]!.nextMessageID += 1
    chats[chatID]!.messages[id] = Message(id: id, fromID: fromID, date: now, text: text)
    journalAndPush(.newMessage(id), in: .chat(chatID))
    return id
  }

  func edit(chatID: Int64, messageID: Int64, text: String) {
    chats[chatID]!.messages[messageID]!.text = text
    chats[chatID]!.messages[messageID]!.editDate = now
    chats[chatID]!.messages[messageID]!.rev += 1
    journalAndPush(.editMessage(messageID), in: .chat(chatID))
  }

  func delete(chatID: Int64, messageIDs: [Int64]) {
    let chat = chats[chatID]!
    let removesUnread = messageIDs.contains { id in
      guard let message = chat.messages[id] else { return false }
      return message.fromID != selfID && id > chat.readMaxID
    }
    for id in messageIDs { chats[chatID]!.messages[id] = nil }
    journalAndPush(.deleteMessages(messageIDs), in: .chat(chatID))
    // The push does not say that the unread count fell, and the client does not lower it itself
    // (`UnreadDrift.deletedUnreadMessage`).
    if removesUnread { unreadChangedSilentlyAt[chatID] = version }
  }

  func rename(chatID: Int64, title: String) {
    chats[chatID]!.title = title
    journalAndPush(.title(title), in: .chat(chatID))
  }

  /// The account's other device reads a chat. Returns false when the read changes nothing.
  func readOnOtherDevice(chatID: Int64, maxID: Int64) -> Bool {
    guard maxID > chats[chatID]!.readMaxID else { return false }
    chats[chatID]!.readMaxID = maxID
    let unread = chats[chatID]!.unreadCount(selfID: selfID)
    let entry = journal(.read(chatID: chatID, maxID: maxID, unreadCount: unread), in: .user)
    var live = update(for: entry, in: .user)!
    live.clearSeq()
    live.clearDate()
    push([live], toldChats: [chatID])
    return true
  }

  /// A user-bucket record with nothing for this client to apply.
  func addIrrelevantRecord() {
    _ = journal(.irrelevant, in: .user)
  }

  func liveMessageIDs(chatID: Int64) -> [Int64] {
    chats[chatID]!.messages.keys.sorted()
  }

  func state() -> State {
    var heads: [Bucket: (seq: Int64, date: Int64)] = [:]
    var sequences: [Int64: [Int64: Int64]] = [:]
    for (bucket, entries) in journals {
      if let last = entries.last { heads[bucket] = (last.seq, last.date) }
      guard case let .chat(chatID) = bucket else { continue }
      for entry in entries {
        if case let .newMessage(id) = entry.record { sequences[chatID, default: [:]][id] = entry.seq }
      }
    }
    let unknowable = unreadChangedSilentlyAt.filter { $0.value > unreadToldAt[$0.key, default: 0] }.keys
    return State(
      chats: chats, heads: heads, messageSequences: sequences,
      unknowableUnread: Set(unknowable), unexpectedCalls: unexpectedCalls
    )
  }

  // MARK: - Connection

  /// Clients get through again.
  func connect() { isReachable = true }

  /// The socket dies: every frame on the wire and every unanswered call goes with it.
  func disconnect() {
    isReachable = false
    if hangUp() { outbox.yield(.disconnected(errorDescription: "lost")) }
  }

  private func hangUp() -> Bool {
    wire.removeAll()
    inbox.removeAll()
    calls.removeAll()
    defer { isConnected = false }
    return isConnected
  }

  // MARK: - Schedule controls

  var isQuiet: Bool { calls.isEmpty && wire.isEmpty }

  /// Answers one waiting call from the state at this moment. `pick` chooses among concurrent calls.
  func serve(pick: UInt64) -> String? {
    guard !inbox.isEmpty else { return nil }
    let id = inbox.remove(at: Int(pick % UInt64(inbox.count)))
    guard let call = calls[id] else { return nil }
    version += 1
    var told: [Int64] = []
    guard let result = answer(call, toldChats: &told) else {
      unexpectedCalls.append(call.label)
      fail(id)
      return "unexpected \(call.label)"
    }
    wire.append(Frame(body: .result(callID: id, result), version: version, toldChats: told))
    return call.label
  }

  /// Answers the first waiting call whose label starts with `prefix`, if the client has made it.
  func serve(_ prefix: String) -> Bool {
    guard let index = waitingIndex(prefix) else { return false }
    return serve(pick: UInt64(index)) != nil
  }

  func isWaiting(_ prefix: String) -> Bool {
    waitingIndex(prefix) != nil
  }

  private func waitingIndex(_ prefix: String) -> Int? {
    inbox.firstIndex { calls[$0]?.label.hasPrefix(prefix) == true }
  }

  /// The server fails one waiting call; the connection stays up.
  func failCall(pick: UInt64) -> String? {
    guard !inbox.isEmpty else { return nil }
    let id = inbox.remove(at: Int(pick % UInt64(inbox.count)))
    guard let call = calls[id] else { return nil }
    fail(id)
    return call.label
  }

  private func fail(_ id: UInt64) {
    calls[id] = nil
    emit(.rpcError(.with {
      $0.reqMsgID = id
      $0.code = 500
    }))
  }

  func takeFrame() -> Frame? {
    wire.isEmpty ? nil : wire.removeFirst()
  }

  /// Sends the frame, or a push twice, as a server that is not sure it arrived does.
  func deliver(_ frame: Frame, twice: Bool = false) {
    for chatID in frame.toldChats {
      unreadToldAt[chatID] = max(unreadToldAt[chatID, default: 0], frame.version)
    }
    switch frame.body {
      case let .push(updates):
        for _ in 0 ..< (twice ? 2 : 1) {
          emit(.message(.with { $0.payload = .update(.with { $0.updates = updates }) }))
        }
      case let .result(callID, result):
        guard calls.removeValue(forKey: callID) != nil else { return }
        emit(.rpcResult(.with {
          $0.reqMsgID = callID
          $0.result = result
        }))
    }
  }

  /// Swaps the first two neighbouring pushes. Results keep their place: a hint always precedes the
  /// discovery result that promised it.
  func reorderPushes() -> Bool {
    for index in wire.indices.dropLast() where wire[index].isPush && wire[index + 1].isPush {
      wire.swapAt(index, index + 1)
      return true
    }
    return false
  }

  /// Loses the next live update while the connection stays up, as delivery between server instances can.
  /// Discovery hints are never lost alone: the caller's socket gets them before the result, and the
  /// server closes a socket that rejects a frame. The client relies on that; it only checks that some
  /// target arrived, not all of them.
  func losePush() -> Bool {
    guard let index = wire.firstIndex(where: \.isLiveUpdate) else { return false }
    wire.remove(at: index)
    return true
  }

  // MARK: - Transport

  /// The connection is signed in once it is open.
  func isApplicationAuthenticatedOnConnect() -> Bool { true }

  func start() {
    guard !isConnected else { return }
    outbox.yield(.connecting)
    isConnected = isReachable
    outbox.yield(isReachable ? .connected : .disconnected(errorDescription: "unreachable"))
  }

  func stop() {
    if hangUp() { outbox.yield(.disconnected(errorDescription: "stopped")) }
  }

  func send(_ message: ClientMessage) throws {
    guard isConnected else { throw TransportError.notConnected }
    switch message.body {
      case let .ping(ping): emit(.pong(.with { $0.nonce = ping.nonce }))
      case let .rpcCall(call):
        calls[message.id] = Call(label: Self.label(method: call.method, input: call.input), input: call.input)
        inbox.append(message.id)
      default: break
    }
  }

  private func emit(_ body: ServerProtocolMessage.OneOf_Body) {
    messageID += 1
    let id = messageID
    outbox.yield(.message(.with {
      $0.id = id
      $0.body = body
    }))
  }

  // MARK: - Answers

  private func answer(_ call: Call, toldChats: inout [Int64]) -> InlineProtocol.RpcResult.OneOf_Result? {
    switch call.input {
      case let .getUpdatesState(input)?:
        return .getUpdatesState(discover(since: input.hasDate ? input.date : 0))
      case let .getUpdates(input)?:
        return getUpdates(input, toldChats: &toldChats).map { .getUpdates($0) }
      default:
        return nil
    }
  }

  private func discover(since: Int64) -> InlineProtocol.GetUpdatesStateResult {
    var hints: [InlineProtocol.Update] = []
    if since > 0, since <= now {
      for chatID in chats.keys.sorted() {
        guard let head = journals[.chat(chatID)]?.last, head.date >= since else { continue }
        hints.append(.with {
          $0.update = .chatHasNewUpdates(.with {
            $0.peerID = Self.peer(chatID)
            $0.updateSeq = Int32(head.seq)
          })
        })
      }
    }
    if !hints.isEmpty { push(hints, toldChats: []) }
    return .with {
      $0.date = now
      $0.seq = Int32(journals[.user]?.last?.seq ?? 0)
      $0.updatesFound = !hints.isEmpty
    }
  }

  private func getUpdates(
    _ input: InlineProtocol.GetUpdatesInput,
    toldChats: inout [Int64]
  ) -> InlineProtocol.GetUpdatesResult? {
    guard let bucket = Self.bucket(input.bucket) else { return nil }
    let journal = journals[bucket] ?? []
    let head = Int64(journal.count)
    let start = input.startSeq
    // The server rejects an end before the start.
    guard input.seqEnd <= 0 || input.seqEnd >= start else { return nil }
    let bounded = input.seqEnd > 0 ? min(head, input.seqEnd) : head
    let latest = max(bounded, start)
    let limit = input.limit > 0 ? min(Int(input.limit), pageLimit) : pageLimit
    let entries = journal.filter { $0.seq > start && $0.seq <= bounded }.prefix(limit)

    var updates: [InlineProtocol.Update] = []
    var skipped: [InlineProtocol.SyncSkippedSequence] = []
    var sidecarChats: Set<Int64> = []
    for entry in entries {
      if let update = update(for: entry, in: bucket) {
        updates.append(update)
        switch (bucket, entry.record) {
          case let (.chat(chatID), _): sidecarChats.insert(chatID)
          case let (.user, .read(chatID, _, _)): sidecarChats.insert(chatID)
          default: break
        }
      } else {
        skipped.append(.with {
          $0.seq = entry.seq
          $0.reason = .irrelevantToBucket
        })
      }
    }
    let pageEnd = entries.last?.seq ?? start
    if case let .chat(chatID) = bucket, !updates.isEmpty, pageEnd == head { toldChats.append(chatID) }

    return .with {
      $0.updates = updates
      $0.skippedSequences = skipped
      $0.seq = pageEnd
      $0.date = entries.last?.date ?? 0
      $0.final = latest <= pageEnd
      $0.resultType = updates.isEmpty ? .empty : .slice
      if !updates.isEmpty {
        $0.sidecars = .with { sidecars in
          sidecars.chats = sidecarChats.sorted().map { encodeChat($0) }
          sidecars.dialogs = sidecarChats.sorted().map { encodeDialog($0) }
        }
      }
    }
  }

  // MARK: - Journal

  private func journal(_ record: Record, in bucket: Bucket) -> Entry {
    version += 1
    let entry = Entry(seq: Int64(journals[bucket]?.count ?? 0) + 1, date: now, record: record)
    journals[bucket, default: []].append(entry)
    return entry
  }

  private func journalAndPush(_ record: Record, in bucket: Bucket) {
    let entry = journal(record, in: bucket)
    if let update = update(for: entry, in: bucket) { push([update], toldChats: []) }
  }

  private func push(_ updates: [InlineProtocol.Update], toldChats: [Int64]) {
    guard isConnected else { return }
    wire.append(Frame(body: .push(updates), version: version, toldChats: toldChats))
  }

  /// The update a record is served as right now, or nil when the bucket skips it.
  private func update(for entry: Entry, in bucket: Bucket) -> InlineProtocol.Update? {
    let payload: InlineProtocol.Update.OneOf_Update
    switch (bucket, entry.record) {
      case let (.chat(chatID), .newMessage(id)):
        payload = encodeMessage(chatID: chatID, id: id).map { message in .newMessage(.with { $0.message = message }) }
          ?? .chatSkipPts(.with { $0.chatID = chatID })
      case let (.chat(chatID), .editMessage(id)):
        payload = encodeMessage(chatID: chatID, id: id).map { message in .editMessage(.with { $0.message = message }) }
          ?? .chatSkipPts(.with { $0.chatID = chatID })
      case let (.chat(chatID), .deleteMessages(ids)):
        payload = .deleteMessages(.with {
          $0.messageIds = ids
          $0.peerID = Self.peer(chatID)
        })
      case let (.chat(chatID), .title(title)):
        payload = .chatInfo(.with {
          $0.chatID = chatID
          $0.title = title
        })
      case let (.user, .read(chatID, maxID, unreadCount)):
        payload = .updateReadMaxID(.with {
          $0.peerID = Self.peer(chatID)
          $0.readMaxID = maxID
          $0.unreadCount = Int32(unreadCount)
        })
      default:
        return nil
    }
    return .with {
      $0.seq = Int32(entry.seq)
      $0.date = entry.date
      $0.update = payload
    }
  }

  // MARK: - Encoders

  private func encodeMessage(chatID: Int64, id: Int64) -> InlineProtocol.Message? {
    guard let message = chats[chatID]?.messages[id] else { return nil }
    return .with {
      $0.id = message.id
      $0.chatID = chatID
      $0.peerID = Self.peer(chatID)
      $0.fromID = message.fromID
      $0.out = message.fromID == selfID
      $0.message = message.text
      $0.date = message.date
      $0.rev = message.rev
      if let editDate = message.editDate { $0.editDate = editDate }
    }
  }

  private func encodeChat(_ id: Int64) -> InlineProtocol.Chat {
    let chat = chats[id]!
    return .with {
      $0.id = id
      $0.peerID = Self.peer(id)
      $0.title = chat.title
      $0.date = 1
      $0.seq = Int32(journals[.chat(id)]?.last?.seq ?? 0)
      if let last = chat.messages.keys.max() { $0.lastMsgID = last }
    }
  }

  private func encodeDialog(_ id: Int64) -> InlineProtocol.Dialog {
    let chat = chats[id]!
    return .with {
      $0.peer = Self.peer(id)
      $0.chatID = id
      $0.archived = false
      $0.pinned = false
      $0.unreadCount = Int32(chat.unreadCount(selfID: selfID))
      if chat.readMaxID > 0 { $0.readMaxID = chat.readMaxID }
    }
  }

  static func peer(_ chatID: Int64) -> InlineProtocol.Peer {
    .with { $0.chat.chatID = chatID }
  }

  private static func bucket(_ bucket: InlineProtocol.UpdateBucket) -> Bucket? {
    switch bucket.type {
      case .user?:
        return .user
      case let .chat(chat)?:
        guard case let .chat(peer)? = chat.peerID.type else { return nil }
        return .chat(peer.chatID)
      default:
        return nil
    }
  }

  private static func label(method: InlineProtocol.Method, input: RpcCall.OneOf_Input?) -> String {
    guard case let .getUpdates(input)? = input else { return "\(method)" }
    let name = switch bucket(input.bucket) {
      case .user?: "user"
      case let .chat(id)?: "chat \(id)"
      case nil: "unknown bucket"
    }
    return "getUpdates \(name) \(input.startSeq)...\(input.seqEnd)"
  }
}
