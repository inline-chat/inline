#if DEBUG
import Foundation
import GRDB
import InlineProtocol

/// Debug builds only: `--sticker-harness <folder>` puts the folder's `.tgs`, `.webm` and `.webp` files in
/// the sticker library as packs, to check stickers without signing in. With `--perf-harness` on macOS it adds
/// a "Sticker Lab" chat, and `--sticker-harness-show picker|packs|pack|telegram|editor` also opens that. With
/// `--chatlist-harness` on iOS the chat ends with stickers. Add `-experimental.stickers YES` to send and pick them.
public enum StickerDebugFixture {
  public static let folder: URL? = argument("--sticker-harness").map { URL(fileURLWithPath: $0, isDirectory: true) }
  public static var shows: String? { argument("--sticker-harness-show") }
  public static var isRequested: Bool { folder != nil }

  public static let peer: Peer = .thread(id: chatId)
  public static let packID: Int64 = 8_900_000
  static let chatId: Int64 = 806

  private static func argument(_ name: String) -> String? {
    let arguments = CommandLine.arguments
    guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
  }

  struct Item {
    var text: String?
    var sticker: Sticker?
    var out: Bool
    /// How many messages above is the one it answers.
    var repliesTo: Int64?
  }

  static func seedChat(_ db: Database, me: Int64, other: Int64, spaceId: Int64, now: Date) throws {
    var chat = Chat(id: chatId, date: now, type: .thread, title: "Sticker Lab", spaceId: spaceId, peerUserId: nil,
                    emoji: "🎨")
    try chat.save(db)
    for userId in [me, other] { try ChatParticipant(chatId: chatId, userId: userId, date: now).save(db) }
    let items = try seedLibrary(db)
    for (index, item) in items.enumerated() {
      try insert(db, item, messageId: Int64(index + 1), chatId: chatId, me: me, other: other,
                 date: now.addingTimeInterval(Double(index - items.count) * 120))
    }
    let last = Int64(items.count)
    chat.lastMsgId = last
    try chat.save(db)
    var dialog = Dialog(optimisticForChat: chat)
    dialog.open = true
    dialog.unreadCount = 0
    dialog.readInboxMaxId = last
    dialog.serverReadInboxMaxId = last
    dialog.readOutboxMaxId = last
    try dialog.save(db)
  }

  static func insert(
    _ db: Database, _ item: Item, messageId: Int64, chatId: Int64, me: Int64, other: Int64, date: Date
  ) throws {
    var message = Message(
      messageId: messageId, fromId: item.out ? me : other, date: date, text: item.text,
      peerUserId: nil, peerThreadId: chatId, chatId: chatId, out: item.out, status: item.out ? .sent : nil,
      repliedToMessageId: item.repliesTo.map { messageId - $0 },
      contentPayload: item.sticker.map { sticker in .with { $0.sticker = sticker } },
      isSticker: item.sticker != nil ? true : nil
    )
    try message.saveMessage(db)
  }

  /// Fills the library; the messages that show some of it.
  static func seedLibrary(_ db: Database) throws -> [Item] {
    let emojis = ["happy": "😀", "hello": "👋", "love": "😍", "no": "😠", "party": "🎉", "sad": "😢", "sleepy": "😴", "wow": "😮"]
    let files = try FileManager.default.contentsOfDirectory(at: folder!, includingPropertiesForKeys: nil)
      .sorted { $0.lastPathComponent < $1.lastPathComponent }
    var packs: [GetStickerPackResult] = []
    for (offset, title) in ["Inline Faces", "Moving Pictures"].enumerated() {
      let id = packID + Int64(offset) * 1_000
      let stickers = try files.filter { ($0.pathExtension == "tgs") == (offset == 0) }.enumerated().compactMap { index, file -> Sticker? in
        guard let read = StickerImportFile(name: file.lastPathComponent, data: try Data(contentsOf: file)),
              read.format != .still || file.pathExtension == "webp"
        else { return nil }
        let sticker = Sticker.with {
          $0.id = id + Int64(index) + 1
          $0.packID = id
          $0.emojis = [emojis[file.deletingPathExtension().lastPathComponent] ?? "🎬"]
          $0.format = read.format
          $0.w = 512
          $0.h = 512
          $0.size = Int32(read.data.count)
        }
        try read.data.write(to: StickerFiles.folder().appendingPathComponent("\(sticker.id)"))
        return sticker
      }
      guard let cover = stickers.first else { continue }
      packs.append(.with {
        $0.pack = .with {
          $0.id = id
          $0.title = title
          $0.slug = "sticker-lab-\(offset)"
          $0.version = 1
          $0.count = Int32(stickers.count)
          $0.cover = cover
          $0.added = true
          $0.editable = offset == 0
        }
        $0.stickers = stickers
      })
    }
    let library = StickerLibrary.with {
      $0.hash = 1
      $0.packs = packs.map(\.pack)
      $0.favorites = Array(packs.flatMap(\.stickers).dropFirst(2).prefix(1))
      $0.recents = Array(packs.flatMap(\.stickers).prefix(5))
    }
    try db.execute(sql: "INSERT OR REPLACE INTO stickerLibrary (id, payload) VALUES (1, ?)", arguments: [library.serializedData()])
    for pack in packs {
      try db.execute(sql: "INSERT OR REPLACE INTO stickerPack (id, payload) VALUES (?, ?)", arguments: [pack.pack.id, pack.serializedData()])
    }
    let stickers = packs.flatMap(\.stickers)
    guard stickers.count >= 5 else { return [] }
    return [
      Item(text: "The build is green again", out: false),
      Item(sticker: stickers[0], out: true),
      Item(sticker: stickers[1], out: false),
      Item(sticker: stickers[4], out: true),
      Item(text: "Shipping it after lunch then", out: true),
      Item(sticker: stickers[2], out: false),
      Item(text: "This one is my favorite", out: true, repliesTo: 1),
    ]
  }
}
#endif
