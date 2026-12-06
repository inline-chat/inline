import Auth
import CoreSpotlight
import Foundation
import GRDB
import ImageIO
import InlineAvatarCore
import InlineConfig
import Logger
import UniformTypeIdentifiers

/// One chat as Spotlight shows it: its name and where it lives, never message text.
public struct ChatSpotlightEntry: Equatable, Sendable {
  public let peer: Peer
  public let title: String
  public let subtitle: String
  public let keywords: [String]
  /// Day the chat was last active. Kept to the day so a busy chat is indexed again at most once a day.
  public let lastUsedDay: Date
  public let avatar: ChatSpotlightAvatar

  public init(
    peer: Peer,
    title: String,
    subtitle: String,
    keywords: [String],
    lastUsedDay: Date,
    avatar: ChatSpotlightAvatar = .none
  ) {
    self.peer = peer
    self.title = title
    self.subtitle = subtitle
    self.keywords = keywords
    self.lastUsedDay = lastUsedDay
    self.avatar = avatar
  }

  /// Chats as the home list shows them. Archived chats and chats without a name are left out.
  public static func entries(
    from snapshots: [HomeChatListItemSnapshot],
    calendar: Calendar = .current
  ) -> [ChatSpotlightEntry] {
    snapshots.compactMap { entry(from: $0, calendar: calendar) }
  }

  static func entry(from snapshot: HomeChatListItemSnapshot, calendar: Calendar = .current) -> ChatSpotlightEntry? {
    guard !snapshot.archived, snapshot.item.displayUserInfo?.user.needsDisplayNameFetch != true else { return nil }
    let name = snapshot.title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty else { return nil }

    let username = snapshot.item.user?.user.username.flatMap { $0.isEmpty ? nil : $0 }
    var title = name
    if case .thread = snapshot.peerId,
       let emoji = snapshot.item.chat?.emoji?.trimmingCharacters(in: .whitespacesAndNewlines),
       !emoji.isEmpty, !name.hasPrefix(emoji)
    {
      title = "\(emoji) \(name)"
    }

    let subtitle: String = switch snapshot.peerId {
    case .user:
      username.map { "@\($0)" } ?? String(localized: "Direct message")
    case .thread:
      [snapshot.spaceTitle, snapshot.parentTitle]
        .compactMap { $0?.isEmpty == false ? $0 : nil }
        .joined(separator: " · ")
    }

    let keywords = [username, snapshot.spaceTitle, snapshot.parentTitle, snapshot.item.chat?.threadReferenceLabel]
      .compactMap { $0?.isEmpty == false ? $0 : nil }

    let avatar: ChatSpotlightAvatar = switch snapshot.peerId {
    case .user:
      (snapshot.item.displayUserInfo?.user ?? snapshot.item.user?.user).map(ChatSpotlightAvatar.init(user:)) ?? .none
    case let .thread(id):
      .thread(
        chatID: id,
        emoji: snapshot.item.chat?.emoji,
        title: name,
        isReplyThread: snapshot.item.chat?.isReplyThread ?? false
      )
    }

    return ChatSpotlightEntry(
      peer: snapshot.peerId,
      title: title,
      subtitle: subtitle,
      keywords: keywords,
      lastUsedDay: calendar.startOfDay(for: snapshot.sortDate),
      avatar: avatar
    )
  }

  /// Stable across launches (unlike `Hasher`), so the stored state can tell which items changed.
  var fingerprint: UInt64 {
    var hash: UInt64 = 0xCBF2_9CE4_8422_2325
    func mix(_ string: String) {
      for byte in string.utf8 {
        hash ^= UInt64(byte)
        hash = hash &* 0x0000_0100_0000_01B3
      }
      hash ^= 0x1F
      hash = hash &* 0x0000_0100_0000_01B3
    }
    mix(title)
    mix(subtitle)
    keywords.forEach(mix)
    mix(String(Int64(lastUsedDay.timeIntervalSince1970)))
    mix(avatar.fingerprintKey)
    return hash
  }
}

/// The picture next to a Spotlight result.
public enum ChatSpotlightAvatar: Equatable, Sendable {
  /// No picture, so Spotlight shows the app icon. Used while a user's photo is not downloaded yet,
  /// so a configured photo is never replaced by initials.
  case none
  /// A user's downloaded profile photo.
  case photo(URL)
  /// A user without a profile photo, drawn as initials.
  case initials(InlineAvatarUserIdentity)
  case thread(chatID: Int64, emoji: String?, title: String, isReplyThread: Bool)

  init(user: User) {
    if let url = user.getLocalURL(), FileManager.default.fileExists(atPath: url.path) {
      self = .photo(url)
      return
    }
    let configured = [user.profileFileId, user.profileCdnUrl, user.profileLocalPath, user.profileFileUniqueId]
      .contains { $0?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false }
    if configured || user.profilePhotoId != nil {
      self = .none
      return
    }
    self = .initials(InlineAvatarUserIdentity(
      firstName: user.firstName,
      lastName: user.lastName,
      displayName: nil,
      email: user.email,
      username: user.username,
      stableIdentifier: "user:\(user.id)"
    ))
  }

  /// What changes the picture. Photo files are named per photo, so a new photo is a new name.
  var fingerprintKey: String {
    switch self {
    case .none:
      "-"
    case let .photo(url):
      "p:\(url.lastPathComponent)"
    case let .initials(identity):
      "i:" + [identity.firstName, identity.lastName, identity.email, identity.username]
        .map { $0 ?? "" }.joined(separator: "\u{1F}")
    case let .thread(_, emoji, _, isReplyThread):
      "t:\(emoji ?? ""):\(isReplyThread)"
    }
  }
}

/// Draws the avatars InlineKit can't: initials and thread avatars. Returns image data, or nil to
/// leave the result without a picture.
public typealias ChatSpotlightAvatarRenderer = @Sendable (ChatSpotlightAvatar, _ pixelSize: Int) -> Data?

/// Spotlight item identifiers: `chat1:<account>:u<user>` for a direct message, `chat1:<account>:t<chat>`
/// for a thread. Spotlight hands the identifier back when a result is opened.
public enum ChatSpotlightID {
  static let prefix = "chat1"

  public static func make(accountID: Int64, peer: Peer) -> String {
    switch peer {
    case let .user(id): "\(prefix):\(accountID):u\(id)"
    case let .thread(id): "\(prefix):\(accountID):t\(id)"
    }
  }

  public static func parse(_ identifier: String) -> (accountID: Int64, peer: Peer)? {
    let parts = identifier.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[0] == prefix,
          let accountID = Int64(parts[1]), accountID > 0,
          let kind = parts[2].first,
          let id = Int64(parts[2].dropFirst()), id > 0
    else { return nil }
    switch kind {
    case "u": return (accountID, .user(id: id))
    case "t": return (accountID, .thread(id: id))
    default: return nil
    }
  }

  /// The link to open for a Spotlight result, if it belongs to the signed-in account.
  public static func deepLink(for activity: NSUserActivity, currentUserID: Int64?) -> InlineDeepLink? {
    guard activity.activityType == CSSearchableItemActionType,
          let identifier = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String
    else { return nil }
    return deepLink(forIdentifier: identifier, currentUserID: currentUserID)
  }

  public static func deepLink(forIdentifier identifier: String, currentUserID: Int64?) -> InlineDeepLink? {
    guard let parsed = parse(identifier), let currentUserID, parsed.accountID == currentUserID else { return nil }
    switch parsed.peer {
    case let .user(id): return .user(id: id)
    case let .thread(id): return .chat(id: id)
    }
  }
}

/// Keeps the signed-in account's chats in Spotlight.
///
/// Each update compares the chats with what was last indexed (kept in a small file next to the app's
/// data) and sends only the changed and removed items. Everything is indexed again once a week, which
/// also brings back items the system dropped. Calls run one after another, so a logout's `removeAll`
/// always lands after an update that was already running.
public actor ChatSpotlightIndex {
  public static let shared = ChatSpotlightIndex()

  static let maximumItems = 4000
  static let fullReindexInterval: TimeInterval = 7 * 24 * 60 * 60
  private static let batchSize = 500
  /// A failed write (the index is unavailable before first unlock, or Spotlight is busy) waits this long.
  static let retryDelay: TimeInterval = 10 * 60
  private static let log = Log.scoped("ChatSpotlight")

  struct State: Codable, Equatable {
    var accountID: Int64
    var fullIndexDate: Date
    var fingerprints: [String: UInt64]
  }

  struct Plan: Equatable {
    var deleteEverything: Bool
    var upserts: [String]
    var deletions: [String]
    var state: State
  }

  private let profile: String
  private let stateURL: URL?
  private var state: State?
  private var didLoadState = false
  private var tail: Task<Void, Never>?
  /// Counts `removeAll` calls. An update planned before a removal (its chat list was read, or it
  /// was queued, while the account was still signed in) must not index after it: the removal is
  /// a logout, and the update would put the old account's chats back.
  private var removals = 0
  /// After a failed write, when to try again. Until then updates are skipped: a failure forgets
  /// what was indexed, so each retry deletes and rewrites every chat.
  private var retryAfter: Date?

  init(profile: String? = ProjectConfig.userProfile, stateURL: URL? = nil) {
    let profile = (profile?.isEmpty == false ? profile : nil) ?? "default"
    self.profile = profile
    self.stateURL = stateURL ?? Self.defaultStateURL(profile: profile)
  }

  private var rootDomain: String { "chats.\(profile)" }
  private func domain(accountID: Int64) -> String { "\(rootDomain).\(accountID)" }

  private lazy var index: CSSearchableIndex = {
    #if os(iOS)
    CSSearchableIndex(name: "chats-\(profile)", protectionClass: .completeUntilFirstUserAuthentication)
    #else
    CSSearchableIndex(name: "chats-\(profile)")
    #endif
  }()

  // MARK: Public

  /// Indexes `snapshots` for `accountID`, the home list's chats. `renderAvatar` draws initials and
  /// thread avatars; without it those results show the app icon.
  public func update(
    snapshots: [HomeChatListItemSnapshot],
    accountID: Int64,
    renderAvatar: ChatSpotlightAvatarRenderer? = nil
  ) async {
    let entries = ChatSpotlightEntry.entries(from: snapshots)
    let removals = removals
    await enqueue {
      await $0.apply(entries: entries, accountID: accountID, renderAvatar: renderAvatar, plannedAtRemovals: removals)
    }
  }

  /// Reads the home list and indexes it for the signed-in account.
  public func refresh(database: AppDatabase = .shared) async {
    guard database.isPersistent, let accountID = Auth.getCurrentUserId() else { return }
    let removals = removals
    do {
      let snapshots = try await database.reader.read { db in
        try HomeChatListItemSnapshot.snapshots(from: HomeChatItem.all().fetchAll(db), db: db)
      }
      // The actor is free during the read, so a logout's `removeAll` can run in it.
      guard removals == self.removals else { return }
      await update(snapshots: snapshots, accountID: accountID)
    } catch {
      Self.log.error("Failed to read chats for Spotlight", error: error)
    }
  }

  /// Removes every chat this app profile put in Spotlight. Call on logout and local data reset.
  public func removeAll() async {
    removals += 1
    retryAfter = nil
    await enqueue { await $0.performRemoveAll() }
  }

  // MARK: Planning

  static func plan(
    entries: [ChatSpotlightEntry],
    accountID: Int64,
    previous: State?,
    now: Date
  ) -> Plan {
    let kept = entries
      .sorted { $0.lastUsedDay > $1.lastUsedDay }
      .prefix(maximumItems)
    var fingerprints: [String: UInt64] = [:]
    var order: [String] = []
    for entry in kept {
      let id = ChatSpotlightID.make(accountID: accountID, peer: entry.peer)
      guard fingerprints[id] == nil else { continue }
      fingerprints[id] = entry.fingerprint
      order.append(id)
    }

    let reuse = previous.flatMap { previous in
      previous.accountID == accountID && now.timeIntervalSince(previous.fullIndexDate) < fullReindexInterval
        ? previous : nil
    }
    guard let reuse else {
      return Plan(
        deleteEverything: true,
        upserts: order,
        deletions: [],
        state: State(accountID: accountID, fullIndexDate: now, fingerprints: fingerprints)
      )
    }

    let upserts = order.filter { reuse.fingerprints[$0] != fingerprints[$0] }
    let deletions = reuse.fingerprints.keys.filter { fingerprints[$0] == nil }.sorted()
    return Plan(
      deleteEverything: false,
      upserts: upserts,
      deletions: deletions,
      state: State(accountID: accountID, fullIndexDate: reuse.fullIndexDate, fingerprints: fingerprints)
    )
  }

  // MARK: Work

  private func enqueue(_ operation: @escaping @Sendable (isolated ChatSpotlightIndex) async -> Void) async {
    let previous = tail
    let task = Task {
      await previous?.value
      await operation(self)
    }
    tail = task
    await task.value
  }

  private func apply(
    entries: [ChatSpotlightEntry],
    accountID: Int64,
    renderAvatar: ChatSpotlightAvatarRenderer?,
    plannedAtRemovals: Int
  ) async {
    guard plannedAtRemovals == removals else { return }
    guard CSSearchableIndex.isIndexingAvailable() else { return }
    if let retryAfter, Date() < retryAfter { return }
    loadStateIfNeeded()
    let plan = Self.plan(entries: entries, accountID: accountID, previous: state, now: Date())
    guard plan.deleteEverything || !plan.upserts.isEmpty || !plan.deletions.isEmpty else { return }

    let byID = Dictionary(
      entries.map { (ChatSpotlightID.make(accountID: accountID, peer: $0.peer), $0) },
      uniquingKeysWith: { first, _ in first }
    )
    do {
      if plan.deleteEverything {
        try await index.deleteSearchableItems(withDomainIdentifiers: [rootDomain])
      }
      if !plan.deletions.isEmpty {
        try await index.deleteSearchableItems(withIdentifiers: plan.deletions)
      }
      // Items are built a batch at a time so only one batch of thumbnails is in memory.
      for start in stride(from: 0, to: plan.upserts.count, by: Self.batchSize) {
        try Task.checkCancellation()
        let items = plan.upserts[start ..< min(start + Self.batchSize, plan.upserts.count)].compactMap { id in
          byID[id].map { searchableItem(id: id, entry: $0, accountID: accountID, renderAvatar: renderAvatar) }
        }
        try await index.indexSearchableItems(items)
      }
      state = plan.state
      retryAfter = nil
      saveState()
      Self.log.debug(
        "Spotlight chats: \(plan.upserts.count) indexed, \(plan.deletions.count) removed, full=\(plan.deleteEverything)"
      )
    } catch {
      // Forget what was indexed so the next update starts over instead of trusting a partial write.
      state = nil
      retryAfter = Date().addingTimeInterval(Self.retryDelay)
      saveState()
      Self.log.error("Failed to update Spotlight chats", error: error)
    }
  }

  private func performRemoveAll() async {
    state = nil
    didLoadState = true
    saveState()
    do {
      try await index.deleteSearchableItems(withDomainIdentifiers: [rootDomain])
    } catch {
      Self.log.error("Failed to remove Spotlight chats", error: error)
    }
  }

  private func searchableItem(
    id: String,
    entry: ChatSpotlightEntry,
    accountID: Int64,
    renderAvatar: ChatSpotlightAvatarRenderer?
  ) -> CSSearchableItem {
    let attributes = CSSearchableItemAttributeSet(contentType: .message)
    attributes.title = entry.title
    attributes.displayName = entry.title
    attributes.contentDescription = entry.subtitle.isEmpty ? nil : entry.subtitle
    attributes.keywords = entry.keywords.isEmpty ? nil : entry.keywords
    attributes.lastUsedDate = entry.lastUsedDay
    attributes.thumbnailData = Self.thumbnail(for: entry.avatar, renderAvatar: renderAvatar)
    let item = CSSearchableItem(
      uniqueIdentifier: id,
      domainIdentifier: domain(accountID: accountID),
      attributeSet: attributes
    )
    // Items otherwise expire 30 days after indexing; the weekly full pass keeps them current.
    item.expirationDate = .distantFuture
    return item
  }

  // MARK: Thumbnails

  /// Spotlight draws result pictures at about 40pt, so 3x.
  static let thumbnailPixelSize = 120

  static func thumbnail(for avatar: ChatSpotlightAvatar, renderAvatar: ChatSpotlightAvatarRenderer?) -> Data? {
    switch avatar {
    case .none:
      nil
    case let .photo(url):
      circularThumbnail(of: url, pixelSize: thumbnailPixelSize)
    case .initials, .thread:
      renderAvatar?(avatar, thumbnailPixelSize)
    }
  }

  /// The photo at `url`, center-cropped into a circle, as PNG. Decodes only a thumbnail of the file.
  static func circularThumbnail(of url: URL, pixelSize: Int) -> Data? {
    let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions) else { return nil }
    let thumbnailOptions = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: pixelSize * 2,
    ] as CFDictionary
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions),
          image.width > 0, image.height > 0,
          let context = CGContext(
            data: nil,
            width: pixelSize,
            height: pixelSize,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          )
    else { return nil }

    let bounds = CGRect(x: 0, y: 0, width: pixelSize, height: pixelSize)
    let scale = max(bounds.width / CGFloat(image.width), bounds.height / CGFloat(image.height))
    let drawn = CGSize(width: CGFloat(image.width) * scale, height: CGFloat(image.height) * scale)
    context.interpolationQuality = .high
    context.addEllipse(in: bounds)
    context.clip()
    context.draw(image, in: CGRect(
      x: (bounds.width - drawn.width) / 2,
      y: (bounds.height - drawn.height) / 2,
      width: drawn.width,
      height: drawn.height
    ))

    guard let output = context.makeImage() else { return nil }
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(destination, output, nil)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
  }

  // MARK: Stored state

  private static func defaultStateURL(profile: String) -> URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent("Spotlight", isDirectory: true)
      .appendingPathComponent("chats-\(profile).plist")
  }

  private func loadStateIfNeeded() {
    guard !didLoadState else { return }
    didLoadState = true
    guard let stateURL, let data = try? Data(contentsOf: stateURL) else { return }
    state = try? PropertyListDecoder().decode(State.self, from: data)
  }

  private func saveState() {
    guard let stateURL else { return }
    do {
      guard let state else {
        try? FileManager.default.removeItem(at: stateURL)
        return
      }
      try FileManager.default.createDirectory(
        at: stateURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      let encoder = PropertyListEncoder()
      encoder.outputFormat = .binary
      try encoder.encode(state).write(to: stateURL, options: .atomic)
    } catch {
      Self.log.error("Failed to save Spotlight chat state", error: error)
    }
  }
}
