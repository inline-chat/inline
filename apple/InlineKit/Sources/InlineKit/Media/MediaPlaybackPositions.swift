import Auth
import Combine
import Foundation
import GRDB
import Logger

/// A video, voice message or audio file in a message, as playback positions name it.
public struct MediaPlaybackKey: Hashable, Sendable {
  public enum Kind: Hashable, Sendable {
    case video, voice, audioFile
  }

  public let kind: Kind
  public let chatId: Int64
  public let messageId: Int64
  public let mediaId: Int64

  /// Nil for a message still being sent, which has no lasting identity yet.
  public init?(kind: Kind, chatId: Int64, messageId: Int64, mediaId: Int64) {
    guard messageId > 0 else { return nil }
    self.kind = kind
    self.chatId = chatId
    self.messageId = messageId
    self.mediaId = mediaId
  }

  public init?(video: VideoInfo, in message: Message) {
    self.init(kind: .video, chatId: message.chatId, messageId: message.messageId, mediaId: video.id)
  }

  public init?(_ item: AudioPlaybackItem) {
    let kind: Kind? = switch item.kind {
      case .voice: .voice
      case .audioFile: .audioFile
      case .music: nil
    }
    guard let kind else { return nil }
    self.init(kind: kind, chatId: item.chatId, messageId: item.messageId, mediaId: item.mediaId)
  }
}

public struct MediaPlaybackPosition: Equatable, Sendable {
  public let time: Double
  public let duration: Double

  /// How much has been played, for a progress line.
  public var fraction: Double { duration > 0 ? min(max(time / duration, 0), 1) : 0 }
}

/// What is worth continuing. Songs always start over, so audio files need to be long enough to
/// be a podcast, a mix or a recording.
public enum MediaPlaybackPositionPolicy {
  static let edge: Double = 5

  public static func minimumDuration(for kind: MediaPlaybackKey.Kind) -> Double {
    switch kind {
      case .video: 20
      case .voice: 5 * 60
      case .audioFile: 10 * 60
    }
  }

  /// The position to keep, or nil when the next play should start over: the media is short, or
  /// it was left near either end.
  public static func position(
    kind: MediaPlaybackKey.Kind, time: Double, duration: Double
  ) -> MediaPlaybackPosition? {
    guard time.isFinite, duration.isFinite, duration >= minimumDuration(for: kind),
          time > edge, time < duration - edge
    else { return nil }
    return MediaPlaybackPosition(time: time, duration: duration)
  }
}

/// Where long media was left, per account, kept in the local database so it survives a relaunch.
/// Players report as they play; chats read it for the progress line.
@MainActor
public final class MediaPlaybackPositionStore {
  public static let shared = MediaPlaybackPositionStore(database: .shared)

  /// How often a player should report while it plays.
  public static let saveInterval: Double = 2
  /// Positions kept per account; the least recently played go first.
  static let maximumPositions = 500

  /// Sends the media whose position was saved or cleared.
  public let changes = PassthroughSubject<MediaPlaybackKey, Never>()

  private struct Slot: Hashable {
    let chatId: Int64
    let messageId: Int64
  }

  private let accountId: @MainActor () -> Int64?
  private let database: AppDatabase
  private var records: [Slot: MediaPlaybackPositionRecord] = [:]
  /// Whose positions `records` holds, and whether they came from the database on disk.
  private var loaded: (account: Int64, isPersistent: Bool)?

  /// `accountId` is nil while signed out, and from the moment a logout begins.
  init(
    database: AppDatabase,
    accountId: @escaping @MainActor () -> Int64? = { (try? Auth.shared.handle.beginAccountMutation())?.userID }
  ) {
    self.database = database
    self.accountId = accountId
  }

  /// Forgets what is in memory, for a logout or a local data reset that empties the table.
  public func reset() {
    records = [:]
    loaded = nil
  }

  public func position(for key: MediaPlaybackKey) -> MediaPlaybackPosition? {
    guard loadIfNeeded() != nil,
          let record = records[Slot(chatId: key.chatId, messageId: key.messageId)], record.mediaId == key.mediaId
    else { return nil }
    return MediaPlaybackPositionPolicy.position(kind: key.kind, time: record.position, duration: record.duration)
  }

  /// Keeps `time`, or clears the position when the media should start over next time. Unknown
  /// times (the media never loaded) change nothing.
  public func report(_ key: MediaPlaybackKey, time: Double, duration: Double) {
    guard time.isFinite, duration.isFinite, duration > 0 else { return }
    guard let position = MediaPlaybackPositionPolicy.position(kind: key.kind, time: time, duration: duration) else {
      clear(key)
      return
    }
    guard let account = loadIfNeeded() else { return }
    let slot = Slot(chatId: key.chatId, messageId: key.messageId)
    if let saved = records[slot], saved.mediaId == key.mediaId, saved.position == position.time { return }
    let record = MediaPlaybackPositionRecord(
      userId: account, chatId: key.chatId, messageId: key.messageId, mediaId: key.mediaId,
      position: position.time, duration: position.duration, updatedAt: Date()
    )
    records[slot] = record
    write { db in try record.save(db) }
    changes.send(key)
  }

  public func clear(_ key: MediaPlaybackKey) {
    guard let account = loadIfNeeded(),
          records.removeValue(forKey: Slot(chatId: key.chatId, messageId: key.messageId)) != nil
    else { return }
    write { db in
      _ = try MediaPlaybackPositionRecord
        .filter(Column("userId") == account && Column("chatId") == key.chatId && Column("messageId") == key.messageId)
        .deleteAll(db)
    }
    changes.send(key)
  }

  /// The signed-in account, with its positions in memory. They are read once, on the first use,
  /// because a chat draws its progress lines in its first frame, and again only after a failed
  /// read or once the real database replaces the temporary one used while the keychain is locked.
  private func loadIfNeeded() -> Int64? {
    guard let account = accountId() else { return nil }
    let isPersistent = database.isPersistent
    if let loaded, loaded.account == account, loaded.isPersistent == isPersistent { return account }
    reset()
    do {
      let saved = try database.reader.read { db in
        try MediaPlaybackPositionRecord
          .filter(Column("userId") == account)
          .order(Column("updatedAt").desc)
          .fetchAll(db)
      }
      for record in saved.prefix(Self.maximumPositions) {
        records[Slot(chatId: record.chatId, messageId: record.messageId)] = record
      }
      let stale = Array(saved.dropFirst(Self.maximumPositions))
      if !stale.isEmpty {
        write { db in for record in stale { try record.delete(db) } }
      }
      loaded = (account, isPersistent)
    } catch {
      Log.shared.error("Failed to read media playback positions", error: error)
    }
    return account
  }

  /// The writer runs these one at a time in the order they were submitted, so a save followed
  /// by a clear cannot land the other way round.
  private func write(_ updates: @escaping @Sendable (Database) throws -> Void) {
    database.dbWriter.asyncWrite(updates) { _, result in
      if case let .failure(error) = result {
        Log.shared.error("Failed to write media playback position", error: error)
      }
    }
  }
}

/// One row of the `mediaPlaybackPosition` table.
struct MediaPlaybackPositionRecord: Codable, FetchableRecord, PersistableRecord, Sendable {
  static let databaseTableName = "mediaPlaybackPosition"

  var userId: Int64
  var chatId: Int64
  var messageId: Int64
  var mediaId: Int64
  var position: Double
  var duration: Double
  var updatedAt: Date
}
