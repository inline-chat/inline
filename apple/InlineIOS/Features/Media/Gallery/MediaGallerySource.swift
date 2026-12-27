import Combine
import Foundation
import InlineKit
import Logger
import InlineUI
import Nuke
import UIKit

/// One page in the media gallery.
struct MediaGalleryItem: Hashable {
  enum Kind: Hashable {
    case photo
    case video
  }

  /// Unique within one gallery. Chat items use the message id, which also orders them.
  let id: Int64
  let kind: Kind
  /// The full-resolution photo, or the playable video.
  let mediaURL: URL?
  /// Tried when `mediaURL` is a local file that's missing.
  let fallbackURL: URL?
  /// A small image for the thumbnail strip and the page placeholder (a video's poster frame).
  let thumbnailURL: URL?
  /// Pixel size, used to lay out the page before the image arrives.
  let pixelSize: CGSize?
  let strippedThumbnail: Data?
  let duration: Int?
  let message: Message?
  /// The video, which can play from its native download before it is on disk.
  let video: VideoInfo?
  /// The photo, which downloads natively into the media cache when it isn't on disk.
  let photo: PhotoInfo?

  static func photo(url: URL, id: Int64 = 0) -> MediaGalleryItem {
    MediaGalleryItem(
      id: id, kind: .photo, mediaURL: url, fallbackURL: nil, thumbnailURL: nil, pixelSize: nil,
      strippedThumbnail: nil, duration: nil, message: nil
    )
  }

  static func video(url: URL, id: Int64 = 0) -> MediaGalleryItem {
    MediaGalleryItem(
      id: id, kind: .video, mediaURL: url, fallbackURL: nil, thumbnailURL: nil, pixelSize: nil,
      strippedThumbnail: nil, duration: nil, message: nil
    )
  }

  init(
    id: Int64,
    kind: Kind,
    mediaURL: URL?,
    fallbackURL: URL?,
    thumbnailURL: URL?,
    pixelSize: CGSize?,
    strippedThumbnail: Data?,
    duration: Int?,
    message: Message?,
    video: VideoInfo? = nil,
    photo: PhotoInfo? = nil
  ) {
    self.id = id
    self.kind = kind
    self.mediaURL = mediaURL
    self.fallbackURL = fallbackURL
    self.thumbnailURL = thumbnailURL
    self.pixelSize = pixelSize
    self.strippedThumbnail = strippedThumbnail
    self.duration = duration
    self.message = message
    self.video = video
    self.photo = photo
  }

  /// A chat message's photo or video, or nil for stickers and other media.
  init?(message: Message, photo: PhotoInfo?, video: VideoInfo?) {
    guard message.isSticker != true else { return nil }

    if let photo {
      let best = photo.bestPhotoSize()
      let urls = MediaGalleryURLs.photo(photo)
      guard urls.primary != nil else { return nil }
      self.init(
        id: message.messageId,
        kind: .photo,
        mediaURL: urls.primary,
        fallbackURL: urls.fallback,
        thumbnailURL: MediaGalleryURLs.smallPhoto(photo),
        pixelSize: MediaGalleryURLs.size(width: best?.width, height: best?.height),
        strippedThumbnail: InlineTinyThumbnailDecoder.strippedBytes(from: photo),
        duration: nil,
        message: message,
        photo: photo.displayed(in: nil)
      )
      return
    }

    if let video {
      let urls = MediaGalleryURLs.video(video)
      guard urls.primary != nil else { return nil }
      self.init(
        id: message.messageId,
        kind: .video,
        mediaURL: urls.primary,
        fallbackURL: urls.fallback,
        thumbnailURL: video.thumbnail.flatMap { MediaGalleryURLs.photo($0).primary },
        pixelSize: MediaGalleryURLs.size(width: video.video.width, height: video.video.height),
        strippedThumbnail: InlineTinyThumbnailDecoder.strippedBytes(from: video.thumbnail),
        duration: video.video.duration,
        message: message,
        video: video
      )
      return
    }

    return nil
  }

  /// The full photo on disk, downloaded natively into the media cache (resumable, kept for the
  /// bubble and the next open) when only its link is known. Nil when it isn't a remote photo or the
  /// download fails; the caller then loads the link.
  func downloadFullPhoto() async -> URL? {
    guard kind == .photo, let photo, let message, let mediaURL, !mediaURL.isFileURL else { return nil }
    return await FileCache.shared.downloadAndWait(photo: photo, reloadMessageOnFinish: message, priority: .userInitiated)
  }

  /// The id the chat list uses for this message's cell.
  var messageStableId: Int64? {
    guard let message else { return nil }
    return message.globalId ?? message.messageId
  }

  /// True when the page would load from an expired remote link.
  /// A local file comes first, so only a remote primary link counts.
  var hasExpiredRemoteURL: Bool {
    guard let mediaURL, !mediaURL.isFileURL else { return false }
    return MediaGalleryURLs.isExpired(mediaURL) || MediaGalleryURLs.isExpired(thumbnailURL)
  }

  /// The stripped thumbnail with the bubble's blur and saturation, at the photo's aspect ratio.
  /// Cached, so repeated reads return the same image.
  var strippedImage: UIImage? {
    InlineTinyThumbnailImage.blurred(strippedBytes: strippedThumbnail)
  }

  /// The photo the chat bubble already decoded, from the memory cache. Bubbles load the local
  /// file with this request, so a photo that's been on screen opens without waiting.
  var bubbleCachedImage: UIImage? {
    guard kind == .photo,
          let fileURL = [mediaURL, fallbackURL].compactMap({ $0 }).first(where: \.isFileURL)
    else { return nil }
    let request = ImageRequest(url: fileURL, processors: [.resize(width: 300)])
    return ImagePipeline.shared.cache.cachedImage(for: request, caches: .memory)?.image
  }
}

enum MediaGalleryURLs {
  /// The full photo: its local file first (no disk check, so this stays cheap), with the CDN as
  /// fallback. A smaller size a bubble downloaded is only the fallback for a remote full photo;
  /// it is never opened as the photo itself while the full one can be fetched.
  static func photo(_ info: PhotoInfo) -> (primary: URL?, fallback: URL?) {
    let full = info.displayed(in: nil)
    let best = full.bestPhotoSize()
    let cdn = best?.cdnUrl.flatMap(URL.init(string:))
    let smallerLocal = full.localPhotoSizeCandidates().first?.localPath
      .map { FileCache.getUrl(for: .photos, localPath: $0) }
    if let localPath = best?.localPath, !localPath.isEmpty {
      return (FileCache.getUrl(for: .photos, localPath: localPath), cdn)
    }
    if let cdn { return (cdn, smallerLocal) }
    return (smallerLocal, nil)
  }

  static func video(_ info: VideoInfo) -> (primary: URL?, fallback: URL?) {
    let cdn = info.video.cdnUrl.flatMap(URL.init(string:))
    if let localPath = info.video.localPath, !localPath.isEmpty {
      return (FileCache.getUrl(for: .videos, localPath: localPath), cdn)
    }
    return (cdn, nil)
  }

  /// The smallest regular size with a source, for strip thumbnails.
  static func smallPhoto(_ info: PhotoInfo) -> URL? {
    let candidates = info.sizes.filter { $0.type != "s" && ($0.localPath != nil || $0.cdnUrl != nil) }
    let smallest = candidates.min { ($0.width ?? 0) * ($0.height ?? 0) < ($1.width ?? 0) * ($1.height ?? 0) }
    if let localPath = smallest?.localPath, !localPath.isEmpty {
      return FileCache.getUrl(for: .photos, localPath: localPath)
    }
    return smallest?.cdnUrl.flatMap(URL.init(string:)) ?? photo(info).primary
  }

  static func size(width: Int?, height: Int?) -> CGSize? {
    guard let width, let height, width > 0, height > 0 else { return nil }
    return CGSize(width: width, height: height)
  }

  private static let amzDateFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(identifier: "UTC")
    formatter.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
    return formatter
  }()

  /// Media links are signed and expire after a week. Reads the expiry from either
  /// format the server signs: the media proxy's `exp`, or R2's `X-Amz-Date` plus `X-Amz-Expires`.
  static func isExpired(_ url: URL?, margin: TimeInterval = 5 * 60) -> Bool {
    guard let url, !url.isFileURL,
          let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
    else { return false }
    func value(_ name: String) -> String? {
      items.first { $0.name.caseInsensitiveCompare(name) == .orderedSame }?.value
    }
    let deadline = Date().addingTimeInterval(margin)
    if let exp = value("exp").flatMap(TimeInterval.init) {
      return Date(timeIntervalSince1970: exp) < deadline
    }
    if let signed = value("X-Amz-Date").flatMap(amzDateFormatter.date(from:)),
       let lifetime = value("X-Amz-Expires").flatMap(TimeInterval.init)
    {
      return signed.addingTimeInterval(lifetime) < deadline
    }
    return false
  }
}

/// Feeds the gallery its pages, oldest first.
@MainActor
protocol MediaGallerySource: AnyObject {
  var items: [MediaGalleryItem] { get }
  /// True when no older pages remain to load.
  var isComplete: Bool { get }
  /// The 1-based position of the page at `index` among all of the source's media, and their
  /// total, or nil while unknown.
  func position(at index: Int) -> (index: Int, total: Int)?
  var onChange: (() -> Void)? { get set }
  func start()
  func stop()
  /// Called as the visible page changes, so older pages load before the user reaches them.
  func pageDidChange(to index: Int)
  /// Drops a page, for example after its message is deleted.
  func remove(id: Int64)
  /// Asks the server for fresh media links after a page fails to load.
  /// Returns true while a refresh for `id` is pending; false once one has been tried.
  func refreshLinks(id: Int64) -> Bool
  /// Called with the ids whose refresh finished, so waiting pages can try again.
  var onLinksRefreshed: ((Set<Int64>) -> Void)? { get set }
}

/// A fixed list, for single photos and attachments.
@MainActor
final class StaticMediaGallerySource: MediaGallerySource {
  private(set) var items: [MediaGalleryItem]
  let isComplete = true
  var onChange: (() -> Void)?

  init(items: [MediaGalleryItem]) {
    self.items = items
  }

  func start() {}
  func stop() {}
  func pageDidChange(to index: Int) {}

  func position(at index: Int) -> (index: Int, total: Int)? {
    items.indices.contains(index) ? (index + 1, items.count) : nil
  }

  func remove(id: Int64) {
    items.removeAll { $0.id == id }
    onChange?()
  }

  var onLinksRefreshed: ((Set<Int64>) -> Void)?

  func refreshLinks(id: Int64) -> Bool {
    false
  }
}

/// Every photo and video in a chat, paged from the local cache and the server.
///
/// The tapped message is shown at once. Newer media arrives first because the window
/// starts at the latest page; older pages load until the tapped message is reached and
/// again whenever the user nears the oldest loaded page. After a jump that can take many
/// pages, so a second window starts at the tapped message and its neighbors show meanwhile.
@MainActor
final class ChatMediaGallerySource: MediaGallerySource {
  private let viewModel: ChatMediaViewModel
  /// From the tapped message back. Used only when history is missing between it and the latest.
  private let olderNeighbors: ChatMediaViewModel
  /// Loaded media right after the tapped message.
  private var newerNeighbors: [MediaMessage] = []
  private let db: AppDatabase
  private let chatId: Int64
  private let peer: Peer
  private let anchor: MediaGalleryItem
  private var refreshingIds = Set<Int64>()
  private var refreshedIds = Set<Int64>()
  private var cancellables = Set<AnyCancellable>()
  private var removedIds = Set<Int64>()
  private var anchorLoaded = false
  private var isLoadingMore = false
  private var isLoadingOlderNeighbors = false
  private var currentIndex = 0
  /// The chat's media count from the server, and pages removed here since it arrived.
  private var serverTotal: Int?
  private var removedSinceCount = 0
  private var countTask: Task<Void, Never>?
  private var neighborsTask: Task<Void, Never>?

  private(set) var items: [MediaGalleryItem]
  var onChange: (() -> Void)?
  var onLinksRefreshed: ((Set<Int64>) -> Void)?

  /// How close to the oldest loaded page the user gets before the next page loads.
  private let prefetchDistance = 10

  init(chatId: Int64, peer: Peer, anchor: MediaGalleryItem, db: AppDatabase = .shared) {
    viewModel = ChatMediaViewModel(db: db, chatId: chatId, peer: peer, excludeStickerMedia: true)
    olderNeighbors = ChatMediaViewModel(
      db: db, chatId: chatId, peer: peer, excludeStickerMedia: true, newestID: anchor.id
    )
    self.db = db
    self.chatId = chatId
    self.peer = peer
    self.anchor = anchor
    items = [anchor]
  }

  var isComplete: Bool {
    anchorLoaded && !viewModel.hasMore
  }

  func start() {
    viewModel.$rows
      .sink { [weak self] rows in self?.rebuild(rows) }
      .store(in: &cancellables)
    viewModel.$loadState
      .removeDuplicates()
      .sink { [weak self] _ in
        // `@Published` emits before the value changes; read state on the next turn.
        // The gallery re-reads `isComplete` for its counter.
        DispatchQueue.main.async {
          self?.onChange?()
          self?.loadMoreIfNeeded()
        }
      }
      .store(in: &cancellables)
    Task { await viewModel.loadInitial() }
    neighborsTask = Task { [weak self] in await self?.loadNeighbors() }
    countTask = Task { [weak self, viewModel] in
      do {
        let total = try await viewModel.countRemote()
        guard let self, !Task.isCancelled else { return }
        serverTotal = total
        removedSinceCount = 0
        onChange?()
      } catch {
        Log.shared.debug("Gallery media count unavailable: \(error.localizedDescription)")
      }
    }
  }

  /// Exact once every page has loaded. Before that, the server's total gives it: the window
  /// holds everything from the newest media down to the anchor, so the pages newer than this
  /// one are all loaded and counted.
  func position(at index: Int) -> (index: Int, total: Int)? {
    guard items.indices.contains(index) else { return nil }
    if isComplete {
      return (index + 1, items.count)
    }
    guard anchorLoaded, let serverTotal else { return nil }
    let total = max(items.count, serverTotal - removedSinceCount)
    let newer = items.count - 1 - index
    return (total - newer, total)
  }

  func stop() {
    countTask?.cancel()
    neighborsTask?.cancel()
    cancellables.removeAll()
    viewModel.deactivate()
    olderNeighbors.deactivate()
  }

  private func loadNeighbors() async {
    let chatId = chatId
    let anchorId = anchor.id
    do {
      let newer = try await db.reader.read { db in
        try MediaMessage.loadedNeighbors(db, chatId: chatId, after: anchorId)
      }
      // Nothing missing: the window reaches the tapped message from the cache.
      guard let newer, !Task.isCancelled else { return }
      newerNeighbors = newer
      rebuild(viewModel.rows)
    } catch {
      Log.shared.warning("Gallery failed to read media near the opened one: \(error.localizedDescription)")
      return
    }
    olderNeighbors.$rows.map { _ in () }
      .merge(with: olderNeighbors.$loadState.removeDuplicates().map { _ in () })
      .sink { [weak self] in
        // `@Published` emits before the value changes; read the rows on the next turn.
        DispatchQueue.main.async {
          guard let self else { return }
          self.rebuild(self.viewModel.rows)
        }
      }
      .store(in: &cancellables)
    await olderNeighbors.loadInitial()
  }

  func pageDidChange(to index: Int) {
    currentIndex = index
    loadMoreIfNeeded()
    refreshExpiredLinks(around: index)
  }

  func refreshLinks(id: Int64) -> Bool {
    if refreshingIds.contains(id) { return true }
    guard items.contains(where: { $0.id == id && $0.message != nil }) else { return false }
    return requestRefresh([id])
  }

  /// Refreshes expired links near the current page before the user reaches them.
  private func refreshExpiredLinks(around index: Int) {
    guard !items.isEmpty else { return }
    let lower = max(0, index - 4)
    let upper = min(items.count - 1, index + 4)
    guard lower <= upper else { return }
    let ids = items[lower ... upper].filter { $0.message != nil && $0.hasExpiredRemoteURL }.map(\.id)
    requestRefresh(ids)
  }

  /// Re-fetches messages so the database, and then this gallery, get freshly signed links.
  /// Each message is refreshed at most once per gallery.
  @discardableResult
  private func requestRefresh(_ ids: [Int64]) -> Bool {
    let pending = Array(ids.filter { $0 > 0 && !refreshingIds.contains($0) && !refreshedIds.contains($0) }.prefix(100))
    guard !pending.isEmpty else { return false }
    refreshingIds.formUnion(pending)
    let peer = peer
    Task { [weak self] in
      do {
        _ = try await Api.realtime.send(.getMessages(peer: peer, messageIds: pending))
      } catch {
        Log.shared.warning("Gallery failed to refresh media links: \(error.localizedDescription)")
      }
      guard let self else { return }
      let done = Set(pending)
      refreshingIds.subtract(done)
      refreshedIds.formUnion(done)
      // The database observation delivers the new rows on its next main-queue turn.
      try? await Task.sleep(for: .milliseconds(300))
      onLinksRefreshed?(done)
    }
    return true
  }

  func remove(id: Int64) {
    if serverTotal != nil, !removedIds.contains(id) { removedSinceCount += 1 }
    removedIds.insert(id)
    rebuild(viewModel.rows)
  }

  private func rebuild(_ rows: [MediaMessage]) {
    var byId: [Int64: MediaGalleryItem] = [:]
    for row in rows {
      guard let item = MediaGalleryItem(message: row.message, photo: row.photo, video: row.video) else { continue }
      byId[item.id] = item
    }
    anchorLoaded = byId[anchor.id] != nil || rows.contains { $0.message.messageId < anchor.id }
    if byId[anchor.id] == nil {
      byId[anchor.id] = anchor
    }
    for id in removedIds {
      byId[id] = nil
    }
    // The window pages back from the latest media. Until it reaches the anchor, what it holds
    // is newer than a gap of unloaded items, so the page after the anchor wouldn't be its
    // neighbor. Show only the anchor and what loaded next to it until then.
    if !anchorLoaded {
      byId = byId.filter { $0.key == anchor.id }
    }
    for row in olderNeighbors.rowsBeforeFirstGap + newerNeighbors where !removedIds.contains(row.message.messageId) {
      guard byId[row.message.messageId] == nil,
            let item = MediaGalleryItem(message: row.message, photo: row.photo, video: row.video) else { continue }
      byId[item.id] = item
    }

    let next = byId.values.sorted { $0.id < $1.id }
    let changed = next != items
    items = next
    if changed {
      onChange?()
    }
    DispatchQueue.main.async { [weak self] in self?.loadMoreIfNeeded() }
  }

  private func loadMoreIfNeeded() {
    if !anchorLoaded, currentIndex < prefetchDistance { loadOlderNeighbors() }
    guard !isLoadingMore, viewModel.hasMore, viewModel.loadState != .failed, viewModel.loadState != .loading
    else { return }
    let nearOldest = currentIndex < prefetchDistance
    guard !anchorLoaded || nearOldest else { return }

    isLoadingMore = true
    Task { [weak self] in
      await self?.viewModel.loadMore()
      self?.isLoadingMore = false
      self?.loadMoreIfNeeded()
    }
  }

  private func loadOlderNeighbors() {
    guard !isLoadingOlderNeighbors, olderNeighbors.loadState == .idle, olderNeighbors.hasMore else { return }
    isLoadingOlderNeighbors = true
    Task { [weak self] in
      await self?.olderNeighbors.loadMore()
      self?.isLoadingOlderNeighbors = false
      self?.loadMoreIfNeeded()
    }
  }
}
