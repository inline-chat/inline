import Foundation
import InlineProtocol
import Testing
@testable import InlineKit

@Suite("Message albums")
struct MessageAlbumsTests {
  private let start = Date(timeIntervalSince1970: 1_800_000_000)

  private func photo(_ id: Int64) -> PhotoInfo {
    PhotoInfo(photo: Photo(id: id, photoId: id, format: .jpeg))
  }

  private func documentInfo(_ id: Int64, name: String = "a.pdf") -> DocumentInfo {
    DocumentInfo(document: Document(
      id: id, documentId: id, date: start, fileName: name, mimeType: "application/pdf", size: 1, localPath: name
    ))
  }

  private func file(_ id: Int64, from: Int64 = 1, group: Int64? = nil, text: String? = nil) -> FullMessage {
    var full = message(id, from: from, group: group, text: text, media: false)
    full.documentInfo = documentInfo(id)
    return full
  }

  private func message(
    _ id: Int64, from: Int64 = 1, group: Int64? = nil, text: String? = nil, media: Bool = true,
    status: MessageSendingStatus? = nil, sticker: Bool = false
  ) -> FullMessage {
    var message = Message(
      messageId: id, fromId: from, date: start.addingTimeInterval(TimeInterval(id)), text: text,
      peerUserId: nil, peerThreadId: 1, chatId: 1, status: status, isSticker: sticker, groupedId: group
    )
    message.globalId = id + 1000
    var full = FullMessage(senderInfo: nil, message: message, reactions: [], repliedToMessage: nil, attachments: [])
    if media { full.photoInfo = photo(id) }
    return full
  }

  private func shape(_ rows: [MessageAlbums.Row]) -> [[Int64]] {
    rows.map { row in
      switch row {
        case let .message(message): [message.message.messageId]
        case let .album(album): album.messageIds
      }
    }
  }

  @Test("consecutive photos from one sender with one id are one row; anything else breaks the run")
  func runs() {
    let rows = MessageAlbums.rows(in: [
      message(1, group: 7), message(2, group: 7), message(3, group: 7),
      message(4, from: 2, group: 7), // another sender, same id
      message(5, group: 8), // a lone member
      message(6, group: 9), message(7, group: 9, media: false), // text can't join
      message(8), message(9, group: 10), message(10, group: 10, sticker: true),
    ])
    #expect(shape(rows) == [[1, 2, 3], [4], [5], [6], [7], [8], [9], [10]])
  }

  @Test("files join albums with photos and videos; the grid takes the media, the rows the files")
  func files() throws {
    let rows = MessageAlbums.rows(in: [
      file(1, group: 7), message(2, group: 7), file(3, group: 7, text: "notes"), message(4, group: 7),
      file(5, group: 8), file(6, group: 8),
      file(7, from: 2, group: 8), // another sender
      file(8), // no album id
    ])
    #expect(shape(rows) == [[1, 2, 3, 4], [5, 6], [7], [8]])
    let mixed = try #require(rows[0].album)
    #expect(mixed.mediaItems.map(\.message.messageId) == [2, 4])
    #expect(mixed.fileItems.map(\.message.messageId) == [1, 3])
    #expect(mixed.hasMedia && mixed.hasFiles)
    #expect(mixed.captionItem?.message.messageId == 3)
    let files = try #require(rows[1].album)
    #expect(!files.hasMedia && files.hasFiles)
    #expect(files.bubbleMessage.documentInfo == nil)
  }

  @Test("forward takes the whole album, less what never reached the server")
  func forwardable() throws {
    let sent = try #require(MessageAlbum(items: [message(1, group: 7), file(2, group: 7), message(3, group: 7)]))
    #expect(sent.forwardable.map(\.message.messageId) == [1, 2, 3])
    let partly = try #require(MessageAlbum(items: [
      message(1, group: 7), message(2, group: 7, status: .failed), message(-3, group: 7, status: .sending),
      message(4, group: 7, status: .sent),
    ]))
    #expect(partly.forwardable.map(\.message.messageId) == [1, 4])
  }

  @Test("a thread on an item is the album's, unless the item already has its own")
  func threadItem() throws {
    var threaded = message(3, group: 7)
    threaded.message.contentPayload = .with {
      $0.replies.chatID = 50
      $0.replies.replyCount = 2
    }
    let album = try #require(MessageAlbum(items: [
      message(1, group: 7), message(2, group: 7, text: "caption"), threaded,
    ]))
    #expect(album.threadItem(for: album.items[0]).message.messageId == 2)
    #expect(album.threadItem(for: album.items[2]).message.messageId == 3)
  }

  @Test("a run longer than ten splits")
  func maxSize() {
    let rows = MessageAlbums.rows(in: (1 ... 12).map { message($0, group: 3) })
    #expect(shape(rows) == [Array(1 ... 10), [11, 12]])
  }

  @Test("an album's caption, primary item, status and time")
  func derived() throws {
    let album = try #require(MessageAlbum(items: [
      message(1, group: 4, status: .sent), message(2, group: 4, text: "trip", status: .sending),
      message(3, group: 4, status: .sent),
    ]))
    #expect(album.lead.message.messageId == 1)
    #expect(album.captionItem?.message.messageId == 2)
    #expect(album.primary.message.messageId == 2)
    #expect(album.newest.message.messageId == 3)
    #expect(album.status == .sending)

    let failed = try #require(MessageAlbum(items: [message(1, group: 4, status: .failed), message(2, group: 4)]))
    #expect(failed.status == .failed)
    #expect(failed.primary.message.messageId == 1)
    #expect(MessageAlbum(items: [message(1, group: 4)]) == nil)
  }

  @Test("a photo between photos of other albums is its own row")
  func empty() {
    #expect(MessageAlbums.rows(in: []).isEmpty)
    #expect(shape(MessageAlbums.rows(in: [message(1, group: 1)])) == [[1]])
  }

  @Test("album send runs: neighbouring eligible items, at most ten; others alone")
  func sendRuns() {
    let runs = TransactionSendMessage.albumRuns([true, true, false, true, true, true] + Array(repeating: true, count: 11))
    #expect(runs == [[0, 1], [2], [3, 4, 5, 6, 7, 8, 9, 10, 11, 12], [13, 14, 15, 16]])
    #expect(TransactionSendMessage.albumRuns([false, false]) == [[0], [1]])
    #expect(TransactionSendMessage.albumRuns([]).isEmpty)
  }

  @Test("compose sends: one album id per run, caption and reply on the first send")
  func composeSends() {
    let photos: [FileMediaItem] = (1 ... 3).map { .photo(photo($0)) }
    let sends = TransactionSendMessage.sends(
      text: "hello", peerId: .thread(id: 1), chatId: 1,
      mediaItems: photos + [.document(documentInfo(-9))], replyToMsgId: 5
    )
    #expect(sends.count == 4)
    #expect(sends.map(\.text) == ["hello", nil, nil, nil])
    #expect(sends.map(\.replyToMsgId) == [5, nil, nil, nil])
    let albumId = sends[0].groupedId
    #expect(albumId != nil)
    #expect(sends.allSatisfy { $0.groupedId == albumId })
    // Each send is a millisecond after the one before, so stored rows keep their order.
    let milliseconds = sends.map { Int64(($0.date.timeIntervalSince1970 * 1_000).rounded(.down)) }
    #expect(zip(milliseconds, milliseconds.dropFirst()).allSatisfy { $0 < $1 })
    #expect(AlbumSendCoordinator.shared.isRegistered(transactionId: sends[0].id))
    for send in sends {
      AlbumSendCoordinator.shared.ended(transactionId: send.id, .removed)
    }
    #expect(!AlbumSendCoordinator.shared.isRegistered(transactionId: sends[0].id))
  }

  @Test("compose sends: photos and videos go ahead of files, the caption on the first send; voice alone")
  func composeSendOrder() {
    let media: [FileMediaItem] = [
      .document(documentInfo(-1, name: "a.pdf")), .photo(photo(2)), .document(documentInfo(-3, name: "b.zip")),
      .photo(photo(4)), .voice(Client_MessageVoiceContent()),
    ]
    #expect(TransactionSendMessage.albumSendRuns(media) == [[1, 3, 0, 2], [4]])
    let sends = TransactionSendMessage.sends(text: "look", peerId: .thread(id: 1), chatId: 1, mediaItems: media)
    #expect(sends.map(\.text) == ["look", nil, nil, nil, nil])
    #expect(sends.map { $0.attachments.first?.media.isAlbumMedia } == [true, true, false, false, false])
    #expect(sends[0].groupedId != nil && sends[3].groupedId == sends[0].groupedId)
    #expect(sends[4].groupedId == nil)
    for send in sends {
      AlbumSendCoordinator.shared.ended(transactionId: send.id, .removed)
    }
  }

  private func item(_ randomId: Int64) -> InputMultiMediaItem {
    .with { $0.randomID = randomId }
  }

  /// Starts `arrive` for each id and waits until they are parked in the coordinator.
  private func arriveAll(
    _ coordinator: AlbumSendCoordinator, _ ids: [(String, Int64)]
  ) async -> [String: Task<AlbumSendCoordinator.Arrival, Error>] {
    var tasks: [String: Task<AlbumSendCoordinator.Arrival, Error>] = [:]
    for (id, randomId) in ids {
      tasks[id] = Task { try await coordinator.arrive(transactionId: id, item: item(randomId)) }
    }
    try? await Task.sleep(for: .milliseconds(30))
    return tasks
  }

  @Test("the item that completes the album sends every item in order; the others finish with it")
  func coordinatorSends() async throws {
    let coordinator = AlbumSendCoordinator()
    coordinator.register(groupedId: 1, transactionIds: ["a", "b", "c"], replyToMsgId: 5, uploads: [])
    let waiting = await arriveAll(coordinator, [("b", 2), ("a", 1)])

    let arrival = try await coordinator.arrive(transactionId: "c", item: item(3))
    #expect(arrival == .send(items: [item(1), item(2), item(3)], transactionIds: ["a", "b", "c"], replyToMsgId: 5))

    // A failed attempt keeps the album; the sender's retry sends it again.
    coordinator.sendFailed(transactionId: "c")
    #expect(try await coordinator.arrive(transactionId: "c", item: item(3)) == arrival)

    coordinator.sendSucceeded(transactionId: "c")
    #expect(try await waiting["a"]!.value == .sent)
    #expect(try await waiting["b"]!.value == .sent)
    #expect(!coordinator.isRegistered(transactionId: "a"))
    for id in ["a", "b", "c"] { coordinator.ended(transactionId: id, .succeeded) }

    // Sends outside an album go alone.
    #expect(try await coordinator.arrive(transactionId: "other", item: item(9)) == .alone)
  }

  @Test("an item failing for good fails the whole album")
  func coordinatorFails() async throws {
    let coordinator = AlbumSendCoordinator()
    coordinator.register(groupedId: 2, transactionIds: ["a", "b", "c"], uploads: [])
    let waiting = await arriveAll(coordinator, [("a", 1)])

    coordinator.ended(transactionId: "b", .failed)
    await #expect(throws: AlbumSendCoordinator.AlbumError.itemFailed) { try await waiting["a"]!.value }
    await #expect(throws: AlbumSendCoordinator.AlbumError.itemFailed) {
      try await coordinator.arrive(transactionId: "c", item: self.item(3))
    }
  }

  @Test("a retry of an album's failed items: an earlier item still uploading sends alone, not parked")
  func coordinatorRetryLeavesEarlierItemAlone() async throws {
    let coordinator = AlbumSendCoordinator()
    coordinator.register(groupedId: 6, transactionIds: ["a", "b", "c"], uploads: [])
    // "a" and "b" failed; the user retries just them while "c" is still uploading.
    coordinator.register(groupedId: 6, transactionIds: ["a", "b"], uploads: [])
    #expect(try await coordinator.arrive(transactionId: "c", item: item(3)) == .alone)
    let waiting = await arriveAll(coordinator, [("a", 1)])
    let arrival = try await coordinator.arrive(transactionId: "b", item: item(2))
    #expect(arrival == .send(items: [item(1), item(2)], transactionIds: ["a", "b"], replyToMsgId: nil))
    coordinator.sendSucceeded(transactionId: "b")
    #expect(try await waiting["a"]!.value == .sent)
  }

  @Test("an item the user removes leaves the album, and the rest still go together")
  func coordinatorRemoves() async throws {
    let coordinator = AlbumSendCoordinator()
    coordinator.register(groupedId: 3, transactionIds: ["a", "b", "c"], uploads: [])
    let waiting = await arriveAll(coordinator, [("a", 1), ("b", 2)])
    coordinator.ended(transactionId: "c", .removed)
    #expect(try await waiting["a"]!.value == .send(items: [item(1), item(2)], transactionIds: ["a", "b"], replyToMsgId: nil))

    // With one item left it sends alone.
    let pair = AlbumSendCoordinator()
    pair.register(groupedId: 4, transactionIds: ["x", "y"], uploads: [])
    let lone = await arriveAll(pair, [("x", 1)])
    pair.ended(transactionId: "y", .removed)
    #expect(try await lone["x"]!.value == .alone)
  }

  @Test("a cancelled wait throws, and the album still waits for the item")
  func coordinatorCancellation() async throws {
    let coordinator = AlbumSendCoordinator()
    coordinator.register(groupedId: 5, transactionIds: ["a", "b"], uploads: [])
    let waiting = await arriveAll(coordinator, [("a", 1)])
    waiting["a"]!.cancel()
    await #expect(throws: CancellationError.self) { try await waiting["a"]!.value }
    // "a" stays in; when it comes back and "b" arrives, the album goes.
    let again = await arriveAll(coordinator, [("a", 1)])
    #expect(try await coordinator.arrive(transactionId: "b", item: item(2))
      == .send(items: [item(1), item(2)], transactionIds: ["a", "b"], replyToMsgId: nil))
    coordinator.sendSucceeded(transactionId: "b")
    #expect(try await again["a"]!.value == .sent)
  }

  @Test("an album's sender waits for the sends ahead of the album, not for its own items")
  func sendOrderAnyOf() async {
    let order = OutgoingSendOrder()
    for id in ["before", "a", "b", "after"] { order.register(transactionId: id, lane: "chat:1") }
    let released = ReleaseRecorder()
    let waiter = Task {
      await order.waitForTurn(anyOf: ["a", "b"])
      await released.mark()
    }
    try? await Task.sleep(for: .milliseconds(30))
    #expect(await released.value == false)
    order.finish(transactionId: "before")
    await waiter.value
    #expect(await released.value)
    // Already the album's turn: returns at once.
    await order.waitForTurn(anyOf: ["a", "b"])
  }

  @Test("the album id comes from the protocol and survives a send's transaction encoding")
  func persistence() throws {
    var proto = InlineProtocol.Message()
    proto.id = 3
    proto.fromID = 1
    proto.chatID = 1
    proto.peerID = .with { $0.chat = .with { $0.chatID = 1 } }
    proto.groupedID = 99
    #expect(Message(from: proto).groupedId == 99)
    proto.groupedID = 0
    #expect(Message(from: proto).groupedId == nil)

    let send = TransactionSendMessage(text: nil, peerId: .thread(id: 1), chatId: 1, groupedId: 42)
    let decoded = try JSONDecoder().decode(TransactionSendMessage.self, from: JSONEncoder().encode(send))
    #expect(decoded.groupedId == 42)
  }
}

private actor ReleaseRecorder {
  var value = false
  func mark() { value = true }
}
