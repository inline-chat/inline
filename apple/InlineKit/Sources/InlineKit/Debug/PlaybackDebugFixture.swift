#if DEBUG
import Foundation
import GRDB

/// Debug builds only: `--playback-harness <folder>` ends a harness chat with media that really plays,
/// to check chat playback, the viewers and the progress lines without signing in. Use it with
/// `--chatlist-harness` on iOS, and with `--perf-harness` on macOS, where it opens "Playback Lab"
/// (`--playback-harness-viewer` also opens the landscape video).
///
/// The folder holds `landscape` and `portrait` (`.mp4`, each with a `.jpg` of its first frame),
/// `recording.m4a` (52 minutes, shown as left partway) and `song.m4a`.
public enum PlaybackDebugFixture {
  public static let folder: URL? = {
    let arguments = CommandLine.arguments
    guard let index = arguments.firstIndex(of: "--playback-harness"), index + 1 < arguments.count else { return nil }
    return URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
  }()

  public static var isRequested: Bool { folder != nil }
  public static var opensViewer: Bool { CommandLine.arguments.contains("--playback-harness-viewer") }

  public static let peer: Peer = .thread(id: chatId)
  static let chatId: Int64 = 805
  static let messageCount = 5

  /// The landscape video of "Playback Lab", with its message.
  public static func landscapeVideo(_ database: AppDatabase = .shared) -> FullMessage? {
    try? database.reader.read { db in
      try FullMessage.queryRequest()
        .filter(Column("chatId") == chatId && Column("messageId") == 3)
        .fetchOne(db)
    }
  }

  static func seedChat(_ db: Database, me: Int64, other: Int64, spaceId: Int64, now: Date) throws {
    var chat = Chat(id: chatId, date: now, type: .thread, title: "Playback Lab", spaceId: spaceId, peerUserId: nil,
                    emoji: "🎬")
    try chat.save(db)
    for userId in [me, other] { try ChatParticipant(chatId: chatId, userId: userId, date: now).save(db) }
    let count = Int64(messageCount)
    for id in 1 ... count {
      try insert(db, number: Int(id), messageId: id, chatId: chatId, me: me, other: other,
                 date: now.addingTimeInterval(Double(id - count) * 120))
    }
    chat.lastMsgId = count
    try chat.save(db)
    var dialog = Dialog(optimisticForChat: chat)
    dialog.open = true
    dialog.unreadCount = 0
    dialog.readInboxMaxId = count
    dialog.serverReadInboxMaxId = count
    dialog.readOutboxMaxId = count
    try dialog.save(db)
  }

  /// `number` runs from 1 to `messageCount`.
  static func insert(
    _ db: Database, number: Int, messageId: Int64, chatId: Int64, me: Int64, other: Int64, date: Date
  ) throws {
    var text: String?
    var videoId: Int64?
    var documentId: Int64?
    var out = false
    var position: (mediaId: Int64, time: Double, duration: Double)?
    switch number {
      case 1:
        text = "Here are the clips and the recording from today."
      case 2:
        out = true
        videoId = try video(db, name: "portrait", width: 720, height: 1_280, duration: 38, number: number, date: date).videoId
      case 3:
        text = "Walkthrough of the new onboarding"
        let video = try video(db, name: "landscape", width: 1_280, height: 720, duration: 64, number: number, date: date)
        videoId = video.videoId
        position = (video.id ?? video.videoId, 27, 64)
      case 4:
        let document = try audio(db, name: "recording", title: "Design review.m4a", number: number, date: date)
        documentId = document.documentId
        position = (document.id ?? document.documentId, 1_092, 3_120)
      default:
        out = true
        documentId = try audio(db, name: "song", title: "Night drive.m4a", number: number, date: date).documentId
    }
    var message = Message(
      messageId: messageId, fromId: out ? me : other, date: date, text: text,
      peerUserId: nil, peerThreadId: chatId, chatId: chatId, out: out, status: out ? .sent : nil,
      videoId: videoId, documentId: documentId
    )
    try message.saveMessage(db)
    if let position {
      try MediaPlaybackPositionRecord(
        userId: me, chatId: chatId, messageId: messageId, mediaId: position.mediaId,
        position: position.time, duration: position.duration, updatedAt: date
      ).insert(db)
    }
  }

  private static func video(
    _ db: Database, name: String, width: Int, height: Int, duration: Int, number: Int, date: Date
  ) throws -> Video {
    let thumbnail = try Photo(photoId: 9_900_000 + Int64(number), date: date, format: .jpeg).insertAndFetch(db)
    var size = PhotoSize(photoId: thumbnail.id ?? 0, type: "f", width: width, height: height)
    size.localPath = copy("\(name).jpg", to: .photos)
    try size.insert(db)
    return try Video(
      videoId: 7_900_000 + Int64(number), date: date, width: width, height: height, duration: duration,
      size: 7_000_000, thumbnailPhotoId: thumbnail.id, cdnUrl: nil, localPath: copy("\(name).mp4", to: .videos)
    ).insertAndFetch(db)
  }

  private static func audio(_ db: Database, name: String, title: String, number: Int, date: Date) throws -> Document {
    let id = 6_900_000 + Int64(number)
    return try Document(
      id: id, documentId: id, date: date, fileName: title, mimeType: "audio/mp4", size: 13_018_011, cdnUrl: nil,
      localPath: copy("\(name).m4a", to: .documents), thumbnailPhotoId: nil
    ).insertAndFetch(db)
  }

  /// Copies a file of the folder into the app's media cache; its local path there.
  private static func copy(_ name: String, to directory: FileLocalCacheDirectory) -> String? {
    guard let source = folder?.appendingPathComponent(name) else { return nil }
    let localPath = "playback-harness-\(name)"
    let destination = FileHelpers.getLocalCacheDirectory(for: directory).appendingPathComponent(localPath)
    try? FileManager.default.removeItem(at: destination)
    do {
      try FileManager.default.copyItem(at: source, to: destination)
      return localPath
    } catch {
      return nil
    }
  }
}
#endif
