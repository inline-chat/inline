import Foundation
import InlineProtocol

/// Sends an album's items in one `sendMultiMedia` call, so the server stores them together:
/// every item or none, back to back, with nothing from anyone else between them.
///
/// Each item stays its own send transaction (its row, upload, progress and status). The album's
/// uploads start together when its sends are made (`TransactionSendMessage.sends`), outside the
/// transaction actor. When an item's upload is done it hands its media here (`arrive`) and
/// waits; the item that completes the set sends the album and the others finish with it. An
/// item's upload or send that will be retried keeps the album waiting. An item that fails for
/// good fails the album, as Telegram does, so the album never lands in pieces; one the user
/// removes leaves it, and the rest still go together. Sends that were never registered (a send
/// recovered after relaunch, a resend) go out alone through `sendMessage`.
final class AlbumSendCoordinator: @unchecked Sendable {
  static let shared = AlbumSendCoordinator()

  enum Arrival: Equatable {
    /// This item sends the album: these items, in order, for these transactions.
    case send(items: [InputMultiMediaItem], transactionIds: [String], replyToMsgId: Int64?)
    /// Another item sent the album, this one included.
    case sent
    /// Not in an album (or the only item left): send through `sendMessage`.
    case alone
  }

  enum AlbumError: Error, Equatable {
    /// Another item of the album failed, so the album was not sent.
    case itemFailed
  }

  private final class Album {
    var order: [String]
    let replyToMsgId: Int64?
    var items: [String: InputMultiMediaItem] = [:]
    var sender: String?
    var waiters: [String: CheckedContinuation<Arrival, Error>] = [:]
    var failed = false
    var sent = false

    init(order: [String], replyToMsgId: Int64?) {
      self.order = order
      self.replyToMsgId = replyToMsgId
    }

    /// When every item is in and no one is sending, the item that sends it.
    func nextSend(by transactionId: String) -> Arrival? {
      guard !sent, !failed, sender == nil, order.allSatisfy({ items[$0] != nil }) else { return nil }
      if order.count == 1 { return .alone }
      sender = transactionId
      return .send(items: order.map { items[$0]! }, transactionIds: order, replyToMsgId: replyToMsgId)
    }
  }

  private let lock = NSLock()
  private var albums: [Int64: Album] = [:]
  private var albumOf: [String: Int64] = [:]

  /// Registers an album's sends, in order, and starts their uploads.
  func register(
    groupedId: Int64,
    transactionIds: [String],
    replyToMsgId: Int64? = nil,
    uploads: [@Sendable () async -> Void]
  ) {
    guard transactionIds.count > 1 else { return }
    lock.withLock {
      albums[groupedId] = Album(order: transactionIds, replyToMsgId: replyToMsgId)
      for id in transactionIds {
        albumOf[id] = groupedId
      }
    }
    for upload in uploads {
      Task(priority: .userInitiated) { await upload() }
    }
  }

  /// Whether this send belongs to an album that has not been sent yet.
  func isRegistered(transactionId: String) -> Bool {
    lock.withLock {
      guard let groupedId = albumOf[transactionId], let album = albums[groupedId] else { return false }
      return !album.sent
    }
  }

  /// Hands over this item's uploaded media. Returns `.send` when this item should send the
  /// album, `.sent` once another item sent it, `.alone` outside an album; throws
  /// `AlbumError.itemFailed` when another item failed for good, or on cancellation.
  func arrive(transactionId: String, item: InputMultiMediaItem) async throws -> Arrival {
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Arrival, Error>) in
        let immediate: Result<Arrival, Error>? = lock.withLock {
          guard let groupedId = albumOf[transactionId], let album = albums[groupedId] else { return .success(.alone) }
          // A retry re-registers the album with only its failed items; an item of the earlier
          // registration still uploading isn't part of it, so it sends alone with its groupedId.
          guard album.order.contains(transactionId) else { return .success(.alone) }
          if Task.isCancelled { return .failure(CancellationError()) }
          if album.failed { return .failure(AlbumError.itemFailed) }
          if album.sent { return .success(.sent) }
          album.items[transactionId] = item
          if let arrival = album.nextSend(by: transactionId) { return .success(arrival) }
          album.waiters[transactionId] = continuation
          return nil
        }
        if let immediate { continuation.resume(with: immediate) }
      }
    } onCancel: {
      let waiter: CheckedContinuation<Arrival, Error>? = lock.withLock {
        guard let groupedId = albumOf[transactionId], let album = albums[groupedId] else { return nil }
        return album.waiters.removeValue(forKey: transactionId)
      }
      waiter?.resume(throwing: CancellationError())
    }
  }

  /// The album was stored: every waiting item finishes with it.
  func sendSucceeded(transactionId: String) {
    let waiters: [CheckedContinuation<Arrival, Error>] = lock.withLock {
      guard let groupedId = albumOf[transactionId], let album = albums[groupedId] else { return [] }
      album.sent = true
      album.sender = nil
      defer { album.waiters.removeAll() }
      return Array(album.waiters.values)
    }
    waiters.forEach { $0.resume(returning: .sent) }
  }

  /// The sender's attempt failed. It sends again when its transaction retries; if it ends
  /// instead, `ended` decides the album.
  func sendFailed(transactionId: String) {
    lock.withLock {
      guard let groupedId = albumOf[transactionId], let album = albums[groupedId],
            album.sender == transactionId else { return }
      album.sender = nil
    }
  }

  enum Ending {
    case succeeded
    /// Failed for good: the album fails with it.
    case failed
    /// Removed by the user (rollback): the album goes on without it.
    case removed
  }

  /// A send's transaction ended. Idempotent; unknown ids are ignored.
  func ended(transactionId: String, _ ending: Ending) {
    var resumes: [(CheckedContinuation<Arrival, Error>, Result<Arrival, Error>)] = []
    lock.withLock {
      guard let groupedId = albumOf.removeValue(forKey: transactionId), let album = albums[groupedId] else { return }
      defer {
        if !albumOf.values.contains(groupedId) { albums[groupedId] = nil }
      }
      if album.sent || album.failed { return }
      switch ending {
        case .succeeded:
          // Only a lone send or a finished album gets here.
          break
        case .failed:
          album.failed = true
          album.sender = nil
          resumes = album.waiters.values.map { ($0, .failure(AlbumError.itemFailed)) }
          album.waiters.removeAll()
        case .removed:
          album.order.removeAll { $0 == transactionId }
          album.items[transactionId] = nil
          if album.sender == transactionId { album.sender = nil }
          // The rest may all be waiting now: the first of them sends.
          if let next = album.order.first(where: { album.waiters[$0] != nil }),
             let arrival = album.nextSend(by: next),
             let waiter = album.waiters.removeValue(forKey: next)
          {
            if arrival == .alone { albumOf[next] = nil }
            resumes = [(waiter, .success(arrival))]
          }
      }
    }
    for (continuation, result) in resumes {
      continuation.resume(with: result)
    }
  }
}

public extension TransactionSendMessage {
  /// Photos, videos and files sent together form albums of at most this many.
  static let maxAlbumSize = 10

  /// The sends for a compose with attachments: one per attachment. Neighbouring photos, videos
  /// and files become albums of up to `maxAlbumSize` (a longer run is split into several);
  /// voice notes are sent alone. Within an album the photos and videos go first, then the
  /// files, as the bubble draws them. The text, reply and entities ride on the first send,
  /// which is the album's caption when it starts one.
  ///
  /// Albums are registered with `AlbumSendCoordinator` here, so admit every returned send.
  static func sends(
    text: String?,
    peerId: Peer,
    chatId: Int64,
    mediaItems: [FileMediaItem],
    replyToMsgId: Int64? = nil,
    entities: MessageEntities? = nil,
    sendMode: MessageSendMode? = nil
  ) -> [TransactionSendMessage] {
    // The caption goes on whichever item is sent first (a photo moved ahead of a file).
    let first = sendOrder(mediaItems).first
    return sends(
      peerId: peerId,
      chatId: chatId,
      items: mediaItems.enumerated().map { index, media in
        AlbumSendItem(media: media, text: index == first ? text : nil, entities: index == first ? entities : nil)
      },
      replyToMsgId: replyToMsgId,
      sendMode: sendMode
    )
  }

  /// As `sends(text:…)`, with each item's own caption (a picker with per-photo captions). The
  /// reply rides on the first send.
  static func sends(
    peerId: Peer,
    chatId: Int64,
    items: [AlbumSendItem],
    replyToMsgId: Int64? = nil,
    sendMode: MessageSendMode? = nil
  ) -> [TransactionSendMessage] {
    var sends: [TransactionSendMessage] = []
    sends.reserveCapacity(items.count)
    // Message rows keep dates to the millisecond, and sends made in one go share one. Spacing them
    // keeps their order after a relaunch, when interrupted sends resume oldest first.
    let firstDate = Date()
    for run in albumSendRuns(items.map(\.media)) {
      let groupedId: Int64? = run.count > 1 ? Int64.random(in: 1 ... Int64.max) : nil
      var ids: [String] = []
      for index in run {
        let item = items[index]
        var send = TransactionSendMessage(
          text: item.text,
          peerId: peerId,
          chatId: chatId,
          mediaItems: [item.media],
          replyToMsgId: sends.isEmpty ? replyToMsgId : nil,
          entities: item.entities,
          sendMode: sendMode,
          groupedId: groupedId
        )
        send.date = firstDate.addingTimeInterval(Double(sends.count) / 1_000)
        ids.append(send.id)
        sends.append(send)
      }
      if let groupedId {
        let albumSends = Array(sends.suffix(ids.count))
        AlbumSendCoordinator.shared.register(
          groupedId: groupedId,
          transactionIds: ids,
          replyToMsgId: albumSends.first?.replyToMsgId,
          // Each upload starts now; the send joins it when it runs. Failures surface there.
          uploads: albumSends.map { send in { _ = try? await send.uploadAttachment() } }
        )
      }
    }
    return sends
  }

  /// Indexes of `media` in the order they are sent, by album: `albumRuns`, each run's photos
  /// and videos first, then its files, each in their order.
  static func albumSendRuns(_ media: [FileMediaItem]) -> [[Int]] {
    albumRuns(media.map(\.isAlbumEligible)).map { run in
      run.filter { media[$0].isAlbumMedia } + run.filter { !media[$0].isAlbumMedia }
    }
  }

  /// Indexes of `media` in the order they are sent.
  static func sendOrder(_ media: [FileMediaItem]) -> [Int] {
    albumSendRuns(media).flatMap(\.self)
  }

  /// Index runs in order: consecutive eligible items in runs of at most `maxAlbumSize`, every
  /// other item alone.
  static func albumRuns(_ eligible: [Bool]) -> [[Int]] {
    var runs: [[Int]] = []
    var current: [Int] = []
    for (index, isEligible) in eligible.enumerated() {
      if isEligible, current.count < maxAlbumSize {
        current.append(index)
        continue
      }
      if !current.isEmpty { runs.append(current) }
      current = isEligible ? [index] : []
      if !isEligible { runs.append([index]) }
    }
    if !current.isEmpty { runs.append(current) }
    return runs
  }
}

/// One attachment of a send with its own caption.
public struct AlbumSendItem: Sendable {
  public var media: FileMediaItem
  public var text: String?
  public var entities: MessageEntities?

  public init(media: FileMediaItem, text: String? = nil, entities: MessageEntities? = nil) {
    self.media = media
    self.text = text
    self.entities = entities
  }
}

extension FileMediaItem {
  /// Photos, videos and documents join albums; voice notes are sent alone.
  var isAlbumEligible: Bool {
    switch self {
      case .photo, .video, .document: true
      case .voice: false
    }
  }

  /// Photos and videos: the album's grid. Documents are its file rows.
  var isAlbumMedia: Bool {
    switch self {
      case .photo, .video: true
      case .document, .voice: false
    }
  }
}
