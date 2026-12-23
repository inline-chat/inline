#if DEBUG
import AVFoundation
import Foundation
import GRDB
import InlineProtocol
import os

/// Debug builds only: `--gif-harness <folder>` stands in for the server and for KLIPY with the folder's
/// `NAME.mp4` clips and `NAME.jpg` stills, to check GIFs without signing in or using a network. With
/// `--perf-harness` on macOS it adds a "GIF Lab" chat, and `--gif-harness-show picker` also opens the picker.
/// With `--chatlist-harness` on iOS the chat ends with GIFs. `-gifs.loadsFromKlipy NO` has KLIPY turned off, and
/// `--gif-harness-staff` can publish. With a KLIPY key in the environment as `GIF_HARNESS_KLIPY_KEY`, the real KLIPY
/// answers; the server still has a stand-in.
public enum GifDebugFixture {
  public static let folder: URL? = argument("--gif-harness").map { URL(fileURLWithPath: $0, isDirectory: true) }
  public static var shows: String? { argument("--gif-harness-show") }
  public static var searches: String? { argument("--gif-harness-search") }
  public static var sends: Bool { CommandLine.arguments.contains("--gif-harness-send") }
  static let klipyKey = ProcessInfo.processInfo.environment["GIF_HARNESS_KLIPY_KEY"].flatMap { $0.isEmpty ? nil : $0 }
  public static var shots: URL? { argument("--gif-harness-shots").map { URL(fileURLWithPath: $0, isDirectory: true) } }
  public static var isRequested: Bool { folder != nil }
  public static let peer: Peer = .thread(id: chatId)
  static let chatId: Int64 = 807

  private static func argument(_ name: String) -> String? {
    let arguments = CommandLine.arguments
    guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
  }

  struct Clip: Sendable {
    var name: String
    var width: Int32
    var height: Int32
  }

  static let clips: [Clip] = {
    guard let folder, let files = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
    else { return [] }
    return files.filter { $0.pathExtension == "mp4" }.sorted { $0.lastPathComponent < $1.lastPathComponent }.compactMap { file in
      let made = OSAllocatedUnfairLock<CGSize?>(initialState: nil)
      let done = DispatchSemaphore(value: 0)
      Task.detached {
        let size = try? await AVURLAsset(url: file).loadTracks(withMediaType: .video).first?.load(.naturalSize)
        made.withLock { $0 = size }
        done.signal()
      }
      done.wait()
      return made.withLock { $0 }.map {
        Clip(name: file.deletingPathExtension().lastPathComponent, width: Int32($0.width), height: Int32($0.height))
      }
    }
  }()

  /// The clips as stored GIFs, their files in place.
  static let gifs: [Gif] = clips.enumerated().map { index, clip in
    let id = Int64(8_700_001 + index)
    if let folder, let file = try? GifFiles.folder().appendingPathComponent("\(id).mp4"),
       !FileManager.default.fileExists(atPath: file.path)
    {
      try? FileManager.default.copyItem(at: folder.appendingPathComponent("\(clip.name).mp4"), to: file)
    }
    return .with {
      $0.id = id
      $0.video = .with {
        $0.id = id + 1_000
        $0.w = clip.width
        $0.h = clip.height
        $0.duration = 2
        $0.isAnimated = true
      }
      if index.isMultiple(of: 2) { $0.title = clip.name.drop { $0.isNumber || $0 == "-" }.capitalized }
    }
  }

  static func klipys(_ clip: Clip) -> RemoteVideo {
    .with {
      $0.url = "https://static.klipy.com/lab/md/\(clip.name).mp4"
      $0.stillURL = "https://static.klipy.com/lab/sm/\(clip.name).jpg"
      $0.w = clip.width
      $0.h = clip.height
      $0.isAnimated = true
      $0.provider = KlipyPreferences.provider
      $0.providerID = clip.name
      $0.pageURL = "https://klipy.com/gifs/\(clip.name)"
      $0.title = clip.name.drop { $0.isNumber || $0 == "-" }.capitalized
    }
  }

  // MARK: The library

  static let config = GetGifSearchConfigResult.with {
    $0.klipyAppKey = klipyKey ?? "lab"
    $0.canEditLibrary = CommandLine.arguments.contains("--gif-harness-staff")
  }

  static func search(_ query: String) -> SearchGifsResult {
    .with { $0.gifs = gifs.filter { $0.hasTitle && (query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)) } }
  }

  // MARK: The chat

  struct Item {
    var text: String?
    var gif: Gif?
    var remote: RemoteVideo?
    var out: Bool
    /// How many messages above is the one it answers.
    var repliesTo: Int64?
  }

  static func items() -> [Item] {
    guard gifs.count >= 8 else { return [] }
    // The real KLIPY doesn't have the folder's clips.
    guard klipyKey == nil else { return [Item(text: "Release is out", out: false), Item(gif: gifs[0], out: true)] }
    return [
      Item(text: "Release is out", out: false),
      Item(gif: gifs[0], out: true),
      Item(remote: klipys(clips[2]), out: false),
      Item(text: "That took a while", remote: klipys(clips[8]), out: true),
      Item(text: "Nice work everyone", gif: gifs[6], out: false),
      Item(text: "Saving this one", out: true, repliesTo: 3),
      Item(remote: klipys(clips[9]), out: true),
      Item(gif: gifs[1], out: false),
    ]
  }

  static func insert(
    _ db: Database, _ item: Item, messageId: Int64, chatId: Int64, me: Int64, other: Int64, date: Date
  ) throws {
    try item.gif?.saveVideo(db)
    var message = Message(
      messageId: messageId, fromId: item.out ? me : other, date: date, text: item.text,
      peerUserId: nil, peerThreadId: chatId, chatId: chatId, out: item.out, status: item.out ? .sent : nil,
      repliedToMessageId: item.repliesTo.map { messageId - $0 },
      videoId: item.gif?.video.id,
      contentPayload: item.remote.map { remote in .with { $0.remoteVideo = remote } }
    )
    try message.saveMessage(db)
  }

  static func seedChat(_ db: Database, me: Int64, other: Int64, spaceId: Int64, now: Date) throws {
    var chat = Chat(id: chatId, date: now, type: .thread, title: "GIF Lab", spaceId: spaceId, peerUserId: nil, emoji: "🎞️")
    try chat.save(db)
    for userId in [me, other] { try ChatParticipant(chatId: chatId, userId: userId, date: now).save(db) }
    let items = items()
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

  // MARK: KLIPY

  /// Answers for KLIPY's API and files from the folder. Anything else fails: the harness has no network.
  final class KlipyStandIn: URLProtocol, @unchecked Sendable {
    override static func canInit(with _: URLRequest) -> Bool { true }
    override static func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
      guard let url = request.url, let answer = Self.answer(url), let response = HTTPURLResponse(
        url: url, statusCode: 200, httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": answer.type, "Content-Length": "\(answer.data.count)"]
      ) else {
        client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
        return
      }
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: answer.data)
      client?.urlProtocolDidFinishLoading(self)
    }

    private static func answer(_ url: URL) -> (data: Data, type: String)? {
      if url.host() == "static.klipy.com" {
        guard let data = folder.flatMap({ try? Data(contentsOf: $0.appendingPathComponent(url.lastPathComponent)) })
        else { return nil }
        return (data, url.pathExtension == "jpg" ? "image/jpeg" : "video/mp4")
      }
      guard url.host() == "api.klipy.com" else { return nil }
      let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
      let words = query?.first { $0.name == "q" }?.value
      let page = query?.first { $0.name == "page" }?.value.flatMap { Int($0) } ?? 1
      // Trending has them in another order than the library.
      let found = (clips.dropFirst(3) + clips.prefix(3)).filter { words == nil || $0.name.contains(words!.lowercased()) }
      let items: [[String: Any]] = found.enumerated().map { index, clip in
        func files(_ size: String) -> [String: Any] {
          ["mp4", "jpg"].reduce(into: [:]) {
            $0[$1] = ["url": "https://static.klipy.com/lab/\(size)/\(clip.name).\($1)", "width": clip.width, "height": clip.height]
          }
        }
        return ["id": 9_000 + page * 100 + index, "slug": clip.name, "title": clip.name, "type": "gif", "file": ["md": files("md"), "sm": files("sm")]]
      }
      let body: [String: Any] = ["result": true, "data": ["data": items, "has_next": words == nil && page < 4]]
      return (try? JSONSerialization.data(withJSONObject: body)).map { ($0, "application/json") }
    }
  }
}
#endif
