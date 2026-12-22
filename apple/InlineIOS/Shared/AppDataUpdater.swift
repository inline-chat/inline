import Auth
import Foundation
import GRDB
import ImageIO
import InlineAvatarCore
import InlineAvatarRendering
import InlineIntents
import InlineKit
import InlineSharedSnapshot
import Logger
import UIKit
import WidgetKit

actor AppDataUpdater {
  static let shared = AppDataUpdater()
  private static let log = Log.scoped("AppDataUpdater")
  private static let sharedContainerIdentifier = "group.chat.inline"
  private static let intentAvatarMaxPixelSize = Int(InlineMessageIntentDonation.preferredAvatarPixelSize)
  private static let intentAvatarJPEGQuality: CGFloat = 0.82

  private var refreshTask: Task<Void, Never>?
  private var refreshRequestedWhileRunning = false
  private var areSharedDataUpdatesEnabled = true

  private struct IntentAvatarExport {
    let data: Data
    let identity: String
    let filenameExtension: String
  }

  /// Refreshes the app-group snapshot and coalesces concurrent lifecycle requests.
  func updateSharedData() async {
    guard areSharedDataUpdatesEnabled else { return }

    // Preserve the last valid share snapshot when protected data is unavailable at launch.
    // The in-memory fallback is intentionally empty and must never replace account data.
    guard AppDatabase.shared.isPersistent else {
      Self.log.warning("Skipped share-extension data refresh while the persistent database is unavailable")
      return
    }

    if let refreshTask {
      refreshRequestedWhileRunning = true
      await refreshTask.value
      return
    }

    repeat {
      refreshRequestedWhileRunning = false
      let task = Task.detached(priority: .utility) {
        do {
          let snapshots = try await Self.fetchHomeSnapshots()
          let data = try Self.makeShareExtensionData(from: snapshots)
          try Task.checkCancellation()
          let shareWrite = try BridgeManager.shared.saveSharedData(data)
          Self.log.info("Share-extension data for \(data.chats.count) chats: \(shareWrite)")

          try Task.checkCancellation()
          let currentUserID = Auth.getCurrentUserId()
          let ownBots = try await Self.fetchOwnBots(currentUserID: currentUserID)
          let picks = await Self.placedWidgetPicks()
          let widget = Self.makeWidgetSnapshot(
            from: snapshots,
            shareData: data,
            ownBots: ownBots,
            picks: picks,
            currentUserID: currentUserID
          )
          if try BridgeManager.shared.store?.write(widget) == .written {
            WidgetSnapshotReloads.reloadAll()
            Self.log.info("Widget data for \(widget.chats.count) chats and \(widget.people.count) people written")
          }

          try Task.checkCancellation()
          if let currentUserID {
            await ChatSpotlightIndex.shared.update(
              snapshots: snapshots,
              accountID: currentUserID,
              renderAvatar: Self.renderSpotlightAvatar
            )
          }
        } catch is CancellationError {
          // Logout owns cache cleanup and intentionally cancels an in-flight refresh.
        } catch let error as SharedSnapshotError {
          // Signed out, or the keychain is locked: keep the last snapshot for its owner to check.
          Self.log.info("Skipped shared data refresh: \(error)")
        } catch {
          Self.log.error("Failed to refresh share-extension data", error: error)
        }
      }
      refreshTask = task
      await task.value
      refreshTask = nil
    } while refreshRequestedWhileRunning
  }

  func clearSharedData() async throws {
    areSharedDataUpdatesEnabled = false
    refreshRequestedWhileRunning = false
    if let refreshTask {
      refreshTask.cancel()
      await refreshTask.value
      self.refreshTask = nil
    }
    await ChatSpotlightIndex.shared.removeAll()
    try BridgeManager.shared.clearSharedData()
    WidgetSnapshotReloads.reloadAll()
  }

  func resumeSharedDataUpdates() {
    areSharedDataUpdatesEnabled = true
  }

  func cancelRefresh() async {
    refreshRequestedWhileRunning = false
    guard let refreshTask else { return }
    refreshTask.cancel()
    await refreshTask.value
    self.refreshTask = nil
  }

  func outgoingIntentRequest(
    peerId: Peer,
    chatId _: Int64
  ) async -> InlineMessageIntentDonation.Request? {
    await Task.detached(priority: .userInitiated) {
      if let data = BridgeManager.shared.loadSharedData(),
         let request = Self.outgoingIntentRequest(
           peerId: peerId,
           data: data.shareExtensionData
         ) {
        return request
      }

      do {
        guard let data = try await Self.fetchShareExtensionData(
          peerId: peerId
        ) else {
          return nil
        }
        return Self.outgoingIntentRequest(
          peerId: peerId,
          data: data
        )
      } catch {
        Self.log.error("Failed to load outgoing intent metadata", error: error)
        return nil
      }
    }.value
  }

  private static func outgoingIntentRequest(
    peerId: Peer,
    data: ShareExtensionData
  ) -> InlineMessageIntentDonation.Request? {
    let chat = data.chats.first { chat in
      switch peerId {
      case let .user(userId):
        return chat.peerUserId == userId
      case let .thread(threadId):
        return chat.peerThreadId == threadId
      }
    }
    return chat?.intentDonationRequest(users: data.users, direction: .outgoing)
  }

  private static func fetchHomeSnapshots() async throws -> [HomeChatListItemSnapshot] {
    try await AppDatabase.shared.reader.read { db in
      let items = try HomeChatItem.all().fetchAll(db)
      return try HomeChatListItemSnapshot.snapshots(from: items, db: db)
    }
  }

  /// Chats and people that placed widgets chose, as the widget extension recorded them. Picks of
  /// a widget kind with none placed any more are left out.
  private static func placedWidgetPicks() async -> WidgetPicks {
    guard let stored = BridgeManager.shared.store?.readWidgetPicks(),
          !stored.chatKeys.isEmpty || !stored.userIDs.isEmpty
    else { return WidgetPicks() }
    // When WidgetKit can't say, keep every pick: an extra row costs less than a lost widget.
    let placedKinds = (try? await WidgetCenter.shared.currentConfigurations()).map { Set($0.map(\.kind)) }
    return WidgetPicks(
      chatKeys: placedKinds?.contains(WidgetChatsSnapshot.chatWidgetKind) == false ? [] : stored.chatKeys,
      userIDs: placedKinds?.contains(WidgetChatsSnapshot.peopleWidgetKind) == false ? [] : stored.userIDs
    )
  }

  /// The New Thread composer a person's link opens exists from iOS 26; earlier, the widget
  /// opens their direct message and says so.
  private static var hasNewThreadComposer: Bool {
    if #available(iOS 26.0, *) { return true }
    return false
  }

  private static func widgetChatKey(for snapshot: HomeChatListItemSnapshot) -> String {
    let userID = snapshot.peerId.asUserId()
    return WidgetChat.key(kind: userID == nil ? .thread : .user, peerUserID: userID, chatID: snapshot.chatId, id: snapshot.id)
  }

  /// Chats in activity order, the people and agents to start threads with, and the spaces a
  /// widget can narrow to. Avatars reuse the exports made for the share extension, so the
  /// widget never decodes a full-size photo.
  private static func makeWidgetSnapshot(
    from snapshots: [HomeChatListItemSnapshot],
    shareData: ShareExtensionData,
    ownBots: [User],
    picks: WidgetPicks,
    currentUserID: Int64?
  ) -> WidgetChatsSnapshot {
    let visible = snapshots.filter { !$0.archived }
    var avatarPaths = Dictionary(
      shareData.users.compactMap { user in user.profileSharedLocalPath.map { (user.id, $0) } },
      uniquingKeysWith: { first, _ in first }
    )
    for bot in ownBots where avatarPaths[bot.id] == nil {
      avatarPaths[bot.id] = intentAvatarLocalPath(for: bot)
    }
    let scheme = InlineDeepLink.configuredScheme

    // The app's own order hoists pinned chats; widgets order by activity and use the rank
    // only when they list pinned chats.
    var pinnedRanks: [Int64: Int] = [:]
    for snapshot in visible where snapshot.pinned {
      pinnedRanks[snapshot.id] = pinnedRanks.count
    }
    let byActivity = visible.enumerated()
      .sorted { lhs, rhs in
        lhs.element.sortDate == rhs.element.sortDate
          ? lhs.offset < rhs.offset
          : lhs.element.sortDate > rhs.element.sortDate
      }
      .map(\.element)

    // Recent chats, plus pinned, unread and chosen ones and each list's first rows wherever
    // they sit, so no widget list or chosen chat runs dry once others are more recent.
    let candidates = byActivity.map { snapshot in
      WidgetSnapshotRetention.Candidate(
        key: widgetChatKey(for: snapshot),
        spaceID: snapshot.item.space?.id,
        isDirectMessage: snapshot.peerId.asUserId() != nil,
        isPinned: snapshot.pinned,
        isUnread: snapshot.unread
      )
    }
    let kept = WidgetSnapshotRetention.keptIndices(of: candidates, pickedChatKeys: Set(picks.chatKeys))
    let chats = kept.map { byActivity[$0] }.map { snapshot in
      widgetChat(
        from: snapshot,
        avatarPath: snapshot.peerId.asUserId().flatMap { avatarPaths[$0] },
        pinnedRank: pinnedRanks[snapshot.id],
        currentUserID: currentUserID,
        scheme: scheme
      )
    }

    var spaces: [WidgetSpace] = []
    var spaceIDs = Set<Int64>()
    for snapshot in byActivity {
      guard let space = snapshot.item.space, spaceIDs.insert(space.id).inserted else { continue }
      spaces.append(WidgetSpace(id: space.id, name: space.displayName))
    }

    return WidgetChatsSnapshot(
      chats: Array(chats),
      people: widgetPeople(
        byActivity: byActivity,
        ownBots: ownBots,
        pickedUserIDs: Set(picks.userIDs),
        avatarPaths: avatarPaths,
        currentUserID: currentUserID,
        scheme: scheme
      ),
      spaces: spaces,
      unreadChatCount: visible.count(where: \.unread),
      newThreadLink: NewThreadLink().url(scheme: scheme)?.absoluteString
    )
  }

  private static func widgetChat(
    from snapshot: HomeChatListItemSnapshot,
    avatarPath: String?,
    pinnedRank: Int?,
    currentUserID: Int64?,
    scheme: String
  ) -> WidgetChat {
    let item = snapshot.item
    let kind: WidgetChat.Kind
    let deepLink: InlineDeepLink?
    switch snapshot.peerId {
    case let .user(id):
      kind = .user
      deepLink = .user(id: id)
    case let .thread(id):
      kind = .thread
      deepLink = .chat(id: snapshot.chatId ?? id)
    }

    // The list preview reads "Sender: text" in threads and "Draft: text" for drafts; the
    // widget styles those parts itself.
    var preview = snapshot.preview
    var senderName: String?
    let isDraft = preview.hasPrefix("Draft: ") && item.dialog.draftMessage != nil
    if isDraft {
      preview = String(preview.dropFirst("Draft: ".count))
    } else if kind == .thread, let message = item.lastMessage {
      if let sender = message.senderInfo?.user.shortDisplayName, preview.hasPrefix("\(sender): ") {
        preview = String(preview.dropFirst(sender.count + 2))
      }
      let isOwn = message.message.out == true || (currentUserID != nil && message.message.fromId == currentUserID)
      senderName = isOwn ? String(localized: "You") : message.senderInfo?.user.shortDisplayName
    }

    return WidgetChat(
      id: snapshot.id,
      chatID: snapshot.chatId,
      kind: kind,
      peerUserID: snapshot.peerId.asUserId(),
      title: snapshot.title,
      spaceID: item.space?.id,
      spaceName: snapshot.spaceTitle,
      parentTitle: snapshot.parentTitle,
      preview: preview
        .components(separatedBy: .newlines)
        .joined(separator: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines),
      senderName: senderName,
      isDraft: isDraft,
      date: snapshot.sortDate == .distantPast ? nil : snapshot.sortDate,
      lastMessageID: item.lastMessage?.message.messageId,
      unreadCount: max(item.dialog.unreadCount ?? 0, 0),
      isUnread: snapshot.unread,
      isPinned: snapshot.pinned,
      pinnedRank: pinnedRank,
      isBot: item.user?.user.bot == true,
      emoji: item.chat?.emoji,
      initials: WidgetChat.initials(for: snapshot.title),
      avatarPath: avatarPath,
      deepLink: deepLink?.url(scheme: scheme)?.absoluteString
    )
  }

  /// The user's own agents first, then the people (and others' bots) they messaged most recently,
  /// then anyone a placed widget chose who didn't make the cut.
  private static func widgetPeople(
    byActivity: [HomeChatListItemSnapshot],
    ownBots: [User],
    pickedUserIDs: Set<Int64>,
    avatarPaths: [Int64: String],
    currentUserID: Int64?,
    scheme: String
  ) -> [WidgetPerson] {
    var people: [WidgetPerson] = []
    var seen = Set<Int64>()
    if let currentUserID { seen.insert(currentUserID) }

    let hasNewThreadComposer = Self.hasNewThreadComposer
    func append(_ user: User, isOwnBot: Bool, beyondLimit: Bool = false) {
      guard beyondLimit || people.count < WidgetChatsSnapshot.maximumPeopleCount,
            seen.insert(user.id).inserted
      else { return }
      let name = user.displayName
      people.append(WidgetPerson(
        userID: user.id,
        name: name,
        shortName: user.shortDisplayName,
        initials: WidgetChat.initials(for: name),
        avatarPath: avatarPaths[user.id],
        isBot: user.bot,
        isOwnBot: isOwnBot,
        directMessageLink: InlineDeepLink.user(id: user.id).url(scheme: scheme)?.absoluteString,
        newThreadLink: hasNewThreadComposer
          ? NewThreadLink(mentionUserID: user.id).url(scheme: scheme)?.absoluteString
          : nil
      ))
    }

    // Agents the user talks to most recently come first among their own.
    let recency = Dictionary(
      byActivity.enumerated().compactMap { index, snapshot in snapshot.peerId.asUserId().map { ($0, index) } },
      uniquingKeysWith: { first, _ in first }
    )
    for bot in ownBots.sorted(by: { (recency[$0.id] ?? .max, $0.id) < (recency[$1.id] ?? .max, $1.id) }) {
      append(bot, isOwnBot: true)
    }
    for snapshot in byActivity {
      guard let user = snapshot.item.user?.user else { continue }
      append(user, isOwnBot: false)
    }
    guard !pickedUserIDs.isEmpty else { return people }
    for bot in ownBots where pickedUserIDs.contains(bot.id) {
      append(bot, isOwnBot: true, beyondLimit: true)
    }
    for snapshot in byActivity {
      guard let user = snapshot.item.user?.user, pickedUserIDs.contains(user.id) else { continue }
      append(user, isOwnBot: false, beyondLimit: true)
    }
    return people
  }

  private static func fetchOwnBots(currentUserID: Int64?) async throws -> [User] {
    guard let currentUserID else { return [] }
    return try await AppDatabase.shared.reader.read { db in
      let botIDs = try BotOwner
        .filter(Column("ownerUserId") == currentUserID)
        .fetchAll(db)
        .map(\.botUserId)
      return try User.fetchAll(db, keys: botIDs)
    }
  }

  private static func fetchShareExtensionData(
    peerId: Peer
  ) async throws -> ShareExtensionData? {
    let snapshot: HomeChatListItemSnapshot? = try await AppDatabase.shared.reader.read { db in
      let peerItem: HomeChatItem? = switch peerId {
      case let .user(userId):
        try HomeChatItem.all()
          .filter(Dialog.Columns.peerUserId == userId)
          .fetchOne(db)
      case let .thread(threadId):
        try HomeChatItem.all()
          .filter(Dialog.Columns.peerThreadId == threadId)
          .fetchOne(db)
      }

      guard let item = peerItem else { return nil }
      return try HomeChatListItemSnapshot.snapshots(from: [item], db: db).first
    }

    return try snapshot.map { try makeShareExtensionData(from: [$0]) }
  }

  private static func makeShareExtensionData(
    from snapshots: [HomeChatListItemSnapshot]
  ) throws -> ShareExtensionData {
    var chats: [SharedChat] = []
    var users: [SharedUser] = []
    var userIds = Set<Int64>()

    for snapshot in snapshots {
      try Task.checkCancellation()
      let item = snapshot.item
      let peerUserId: Int64?
      let peerThreadId: Int64?

      switch snapshot.peerId {
      case let .user(id):
        peerUserId = id
        peerThreadId = nil
      case let .thread(id):
        peerUserId = nil
        peerThreadId = id
      }

      chats.append(SharedChat(
        id: snapshot.id,
        title: snapshot.title,
        peerUserId: peerUserId,
        peerThreadId: peerThreadId,
        lastMessageDate: snapshot.sortDate,
        pinned: snapshot.pinned,
        spaceName: snapshot.spaceTitle,
        emoji: item.chat?.emoji,
        parentTitle: snapshot.parentTitle,
        preview: snapshot.preview,
        searchText: snapshot.searchText,
        unread: snapshot.unread,
        archived: snapshot.archived,
        isReplyThread: item.chat?.isReplyThread
      ))

      guard let user = item.displayUserInfo?.user,
            userIds.insert(user.id).inserted
      else { continue }

      users.append(SharedUser(
        id: user.id,
        firstName: user.firstName ?? "",
        lastName: user.lastName ?? "",
        displayName: user.displayName,
        email: user.email,
        username: user.username,
        profileCdnUrl: user.profileCdnUrl,
        profileFileId: user.profileFileId,
        profileLocalPath: user.profileLocalPath,
        profileFileUniqueId: user.profileFileUniqueId,
        profileSharedLocalPath: intentAvatarLocalPath(for: user)
      ))
    }

    return ShareExtensionData(chats: chats, users: users, uploadsBeforeSend: EarlyUploadSettings.isEnabled)
  }

  private static func intentAvatarLocalPath(for user: User) -> String? {
    guard let containerURL = FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: sharedContainerIdentifier
    ) else {
      Log.shared.warning("Failed to resolve shared container for intent avatar export")
      return nil
    }

    // File names carry the photo's identity, so an existing file already holds this avatar.
    // Skips decoding and re-encoding every avatar on each refresh.
    if let existing = existingIntentAvatarIdentity(for: user) {
      for filenameExtension in existing.filenameExtensions {
        let fileName = intentAvatarFileName(
          for: user,
          identity: existing.identity,
          filenameExtension: filenameExtension
        )
        let relativePath = "\(BridgeManager.shared.intentAvatarDirectoryName)/\(fileName)"
        if FileManager.default.fileExists(atPath: containerURL.appendingPathComponent(relativePath).path) {
          return relativePath
        }
      }
    }

    guard let export = intentAvatarExport(for: user) else {
      return nil
    }

    let fileName = intentAvatarFileName(
      for: user,
      identity: export.identity,
      filenameExtension: export.filenameExtension
    )
    let relativePath = "\(BridgeManager.shared.intentAvatarDirectoryName)/\(fileName)"
    let destinationURL = containerURL.appendingPathComponent(relativePath)

    do {
      let directoryURL = destinationURL.deletingLastPathComponent()
      try FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)
      try export.data.write(to: destinationURL, options: .atomic)
      return relativePath
    } catch {
      Log.shared.warning("Failed to prepare intent avatar for user \(user.id): \(error.localizedDescription)")
      return nil
    }
  }

  /// Initials and thread avatars for Spotlight results, drawn as the share sheet and Siri draw them.
  private static let renderSpotlightAvatar: ChatSpotlightAvatarRenderer = { avatar, pixelSize in
    let size = CGSize(width: pixelSize, height: pixelSize)
    switch avatar {
    case let .initials(identity):
      return InlineAvatarBitmapRenderer.userInitialsImageData(identity: identity, size: size, scale: 1)
    case let .thread(chatID, emoji, title, isReplyThread):
      return InlineAvatarBitmapRenderer.threadImageData(
        identity: InlineThreadAvatarRenderIdentity(
          emoji: emoji,
          title: title,
          isReplyThread: isReplyThread,
          stableIdentifier: InlineMessageIntentDonation.threadConversationIdentifier(String(chatID))
        ),
        size: size,
        scale: 1
      )
    case .none, .photo:
      return nil
    }
  }

  private static func intentAvatarExport(for user: User) -> IntentAvatarExport? {
    if let sourceURL = user.getLocalURL(),
       FileManager.default.fileExists(atPath: sourceURL.path),
       let photo = intentAvatarPhoto(from: sourceURL) {
      return IntentAvatarExport(
        data: photo.data,
        identity: intentAvatarPhotoIdentity(for: user),
        filenameExtension: photo.isPNG ? "png" : "jpg"
      )
    }

    // A configured photo that is temporarily unavailable must stay visibly
    // unavailable. Initials mean the account has no configured profile photo.
    guard !hasConfiguredProfilePhoto(user) else {
      return nil
    }

    let identity = InlineUserAvatarRenderIdentity(
      firstName: user.firstName,
      lastName: user.lastName,
      displayName: nil,
      email: user.email,
      username: user.username,
      stableIdentifier: "user:\(user.id)"
    )
    guard let fallbackData = InlineAvatarBitmapRenderer.userInitialsImageData(
      identity: identity,
      size: CGSize(width: intentAvatarMaxPixelSize, height: intentAvatarMaxPixelSize),
      scale: 1
    ) else {
      return nil
    }

    return IntentAvatarExport(
      data: fallbackData,
      identity: "fallback-\(intentAvatarFallbackIdentity(for: user))",
      filenameExtension: "png"
    )
  }

  /// The identity `intentAvatarExport` would name the file with, without decoding anything.
  private static func existingIntentAvatarIdentity(
    for user: User
  ) -> (identity: String, filenameExtensions: [String])? {
    if let sourceURL = user.getLocalURL(), FileManager.default.fileExists(atPath: sourceURL.path) {
      return (intentAvatarPhotoIdentity(for: user), ["jpg", "png"])
    }
    guard !hasConfiguredProfilePhoto(user) else { return nil }
    return ("fallback-\(intentAvatarFallbackIdentity(for: user))", ["png"])
  }

  /// "v2": exports without it were always JPEG, which filled in transparent photos.
  private static func intentAvatarPhotoIdentity(for user: User) -> String {
    "v2-\(user.profileFileUniqueId ?? user.profileLocalPath ?? "profile")"
  }

  private static func hasConfiguredProfilePhoto(_ user: User) -> Bool {
    [
      user.profileFileId,
      user.profileCdnUrl,
      user.profileLocalPath,
      user.profileFileUniqueId,
    ].contains { value in
      guard let value else { return false }
      return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
  }

  private static func intentAvatarFallbackIdentity(for user: User) -> String {
    let components: [String?] = [
      user.firstName,
      user.lastName,
      user.displayName,
      user.email,
      user.username,
    ]

    let identity = components
      .compactMap { value -> String? in
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
      }
      .joined(separator: "-")

    return identity.isEmpty ? String(user.id) : identity
  }

  private static func intentAvatarPhoto(from sourceURL: URL) -> AvatarPhoto.Encoded? {
    let sourceOptions: [CFString: Any] = [
      kCGImageSourceShouldCache: false,
    ]
    guard let source = CGImageSourceCreateWithURL(sourceURL as CFURL, sourceOptions as CFDictionary) else {
      return nil
    }

    let thumbnailOptions: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: intentAvatarMaxPixelSize,
    ]

    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary) else {
      return nil
    }

    return AvatarPhoto.encode(cgImage, jpegQuality: intentAvatarJPEGQuality)
  }

  private static func intentAvatarFileName(
    for user: User,
    identity: String,
    filenameExtension: String
  ) -> String {
    let sanitizedIdentity = identity.unicodeScalars
      .map { CharacterSet.alphanumerics.contains($0) ? String($0) : "-" }
      .joined()
      .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    let sanitizedExtension = filenameExtension.unicodeScalars
      .map { CharacterSet.alphanumerics.contains($0) ? String($0) : "" }
      .joined()
    let resolvedIdentity = sanitizedIdentity.isEmpty ? "avatar" : String(sanitizedIdentity.prefix(80))
    let resolvedExtension = sanitizedExtension.isEmpty ? "png" : sanitizedExtension

    return "user-\(user.id)-\(resolvedIdentity).\(resolvedExtension)"
  }
}

extension UIApplicationDelegate {
  func setupAppDataUpdater() {
    NotificationCenter.default.addObserver(
      forName: UIApplication.didBecomeActiveNotification,
      object: nil,
      queue: .main
    ) { _ in
      Task {
        _ = await AppDatabase.promoteSharedToPersistentIfPossible()
        await AppDataUpdater.shared.updateSharedData()
      }
    }

    NotificationCenter.default.addObserver(
      forName: .authenticationChanged,
      object: nil,
      queue: .main
    ) { notification in
      guard notification.object as? Bool == true else { return }
      Task {
        await AppDataUpdater.shared.resumeSharedDataUpdates()
        IntentDonationCoordinator.resume()
        _ = await AppDatabase.promoteSharedToPersistentIfPossible()
        await AppDataUpdater.shared.updateSharedData()
      }
    }

    // Widgets aren't on screen while the app is, so they refresh as it leaves rather than after every change.
    NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: .main
    ) { _ in
      MainActor.assumeIsolated {
        SharedDataBackgroundRefresh(application: UIApplication.shared).start()
      }
    }
  }
}

@MainActor
private final class SharedDataBackgroundRefresh {
  private let application: UIApplication
  private var identifier = UIBackgroundTaskIdentifier.invalid
  private var task: Task<Void, Never>?

  init(application: UIApplication) {
    self.application = application
  }

  func start() {
    guard task == nil else { return }

    identifier = application.beginBackgroundTask(withName: "Refresh Inline share data") { [weak self] in
      // UIKit calls this on the main thread and kills the app unless the task
      // has ended by the time it returns, so end it here, not in a new Task.
      MainActor.assumeIsolated {
        self?.expire()
      }
    }
    task = Task { @MainActor in
      _ = await AppDatabase.promoteSharedToPersistentIfPossible()
      guard !Task.isCancelled else { return }
      await AppDataUpdater.shared.updateSharedData()
      finish()
    }
  }

  private func expire() {
    task?.cancel()
    Task {
      await AppDataUpdater.shared.cancelRefresh()
    }
    finish()
  }

  private func finish() {
    let identifierToEnd = identifier
    identifier = .invalid
    task = nil
    guard identifierToEnd != .invalid else { return }
    application.endBackgroundTask(identifierToEnd)
  }
}
