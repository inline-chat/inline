import Auth
import Combine
import Foundation
import InlineConfig
import InlineIOSUI
import InlineKit
import InlineNotificationFence
import InlineSharedSnapshot
import Logger
import Security
import Sentry
import TextProcessing
import UIKit

class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
  let notificationHandler = NotificationHandler()
  let nav = Navigation()
  let sceneRouterRegistry = IOSSceneRouterRegistry()
  private var protectedDataObserver: NSObjectProtocol?
  @MainActor private var pushRegistrationNeedsRetry = false
  @MainActor @Published var spaceJoinErrorMessage: String?
  @MainActor private var pendingSpaceJoin: SpaceJoinReference?
  @MainActor private var spaceJoinTask: Task<Void, Never>?
  @MainActor private var spaceJoinGeneration: UInt64 = 0
  @MainActor private var chatLinkTask: Task<Void, Never>?
  @MainActor private var chatLinkGeneration: UInt64 = 0

  func application(
    _ application: UIApplication,
    willFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Set up notification delegate here to not miss anything
    let notificationCenter = UNUserNotificationCenter.current()
    notificationCenter.delegate = self
    setupAppDataUpdater()
    IntentDonationCoordinator.start()
    return true
  }

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    AgentControlErrors.report = { ToastManager.shared.showToast($0, type: .error) }
    AgentControlErrors.notice = { ToastManager.shared.showToast($0, type: .info) }
    // The reply field on message notifications needs its category registered before one is shown.
    Task { await NotificationButtonRunner.registerReplyCategory() }
    // Before any chat video plays, so silent and muted ones leave other apps' audio playing.
    InlineAudioSession.shared.restWhenIdle()
    // After launch work, so reading Focus never delays the first frame.
    Task { @MainActor in FocusStatusReporter.shared.start() }
    // One-time refresh attempt on launch (covers normal unlocked launches).
    Task {
      await Auth.shared.refreshFromStorage()
      await Analytics.identify()
    }

    // Keychain reads can return `nil` during background/early launch (e.g. notification tap while device locked).
    // Refresh auth once protected data becomes available and when app becomes active so we can connect without restart.
    protectedDataObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.protectedDataDidBecomeAvailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task {
        await Auth.shared.refreshFromStorage()
      }
      MainActor.assumeIsolated { self?.retryPushRegistrationIfNeeded() }
    }

    NotificationCenter.default.addObserver(
      forName: UIApplication.didBecomeActiveNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task {
        await Auth.shared.refreshFromStorage()
      }
      Task.detached { await PendingServerLogouts.shared.drain() }
      self?.removeNotificationsForOtherAccounts()
      MainActor.assumeIsolated { self?.retryPushRegistrationIfNeeded() }
    }

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleAuthenticationChange(_:)),
      name: .authenticationChanged,
      object: nil
    )

    TimeZoneSyncCoordinator.shared.start()
    BackgroundSends.shared.start()
    AppIconBadgeService.shared.start()
    Task.detached { await PendingServerLogouts.shared.drain() }

    return true
  }

  @MainActor
  func handleDeepLink(_ url: URL, router: Router) -> Bool {
    if let link = NewThreadLink(url: url) {
      cancelPendingChatLink()
      NewThreadLinkRouter.shared.pending = link
      return true
    }
    guard let deepLink = InlineDeepLink(url: url) ?? InlineDeepLink(universalLink: url) else { return false }
    cancelPendingChatLink()

    let request: AppNavigationRequest
    switch deepLink {
    case let .user(id):
      request = .chat(peer: .user(id: id))
    case let .chat(id):
      openChatLink(chatID: id, messageID: nil, router: router)
      return true
    case let .message(chatId, messageId):
      openChatLink(chatID: chatId, messageID: messageId, router: router)
      return true
    case .publicSpace, .spaceInvite:
      guard let reference = SpaceJoinReference(deepLink: deepLink) else { return false }
      spaceJoinGeneration &+= 1
      spaceJoinTask?.cancel()
      spaceJoinTask = nil
      pendingSpaceJoin = reference
      resumePendingSpaceJoin(router: router)
      return true
    case let .stickerPack(slug):
      openStickerPack(slug)
      return true
    }
    router.navigate(request)
    openInInboxAfterExternalNavigation(request.peer)
    return true
  }

  /// Opens a shared pack over whatever is showing. A link that launched the app waits for its window.
  @MainActor
  private func openStickerPack(_ slug: String) {
    Task { @MainActor in
      for _ in 0 ..< 20 {
        if let presenter = activeTopViewController() {
          StickerSheetPresenter.present(.pack(slug: slug), from: presenter)
          return
        }
        try? await Task.sleep(for: .milliseconds(100))
      }
    }
  }

  @MainActor
  private func openChatLink(chatID: Int64, messageID: Int64?, router: Router) {
    let generation = chatLinkGeneration
    let auth = Auth.shared.handle
    let admittedAccount = try? auth.beginAccountMutation()
    let initialStatus = auth.snapshot().status
    let snapshots = admittedAccount == nil ? auth.snapshots : nil
    let initialTab = router.selectedTab
    let initialPath = router.selectedTabPath
    chatLinkTask = Task { @MainActor [weak self] in
      var accountForError = admittedAccount
      defer {
        if self?.chatLinkGeneration == generation { self?.chatLinkTask = nil }
      }
      do {
        let account: AuthAccountMutationToken
        if let admittedAccount {
          account = admittedAccount
        } else {
          guard let snapshots else { return }
          guard let hydratedAccount = try await ChatLinkResolver.waitForAccount(
            initialStatus: initialStatus, snapshots: snapshots, auth: auth
          ) else { return }
          account = hydratedAccount
          accountForError = account
        }
        guard let peer = try await ChatLinkResolver.resolvePeer(chatID: chatID, account: account) else {
          throw ChatLinkError.unavailable
        }
        try auth.validateAccountMutation(account)
        guard !Task.isCancelled, self?.chatLinkGeneration == generation,
              router.selectedTab == initialTab, router.selectedTabPath == initialPath
        else { return }
        let request: AppNavigationRequest = if let messageID {
          .message(peer: peer, messageID: messageID)
        } else {
          .chat(peer: peer)
        }
        router.navigate(request)
        self?.openInInboxAfterExternalNavigation(peer)
      } catch is CancellationError {
        return
      } catch {
        guard !Task.isCancelled, self?.chatLinkGeneration == generation,
              router.selectedTab == initialTab, router.selectedTabPath == initialPath,
              let accountForError,
              (try? auth.validateAccountMutation(accountForError)) != nil
        else { return }
        ToastManager.shared.showToast(String(localized: "Couldn’t open chat link"), type: .error)
      }
    }
  }

  @MainActor
  private func cancelPendingChatLink() {
    chatLinkGeneration &+= 1
    chatLinkTask?.cancel()
    chatLinkTask = nil
  }

  private enum ChatLinkError: Error {
    case unavailable
  }

  @MainActor
  func resumePendingSpaceJoin(router: Router) {
    guard Auth.shared.getCurrentUserId() != nil,
          let reference = pendingSpaceJoin,
          spaceJoinTask == nil
    else { return }

    let generation = spaceJoinGeneration
    spaceJoinTask = Task { @MainActor [weak self] in
      defer {
        if self?.spaceJoinGeneration == generation {
          self?.spaceJoinTask = nil
        }
      }
      do {
        let spaceID = try await SpaceJoiner.join(reference)
        guard !Task.isCancelled, self?.spaceJoinGeneration == generation else { return }
        self?.pendingSpaceJoin = nil
        router.resetTransientPresentation()
        if router.usesSplitView {
          IPadNavigationLane.resetBoundary(in: router, path: [.space(id: spaceID)])
        } else {
          router.popToRoot(for: .spaces)
          router.push(.space(id: spaceID), for: .spaces)
          router.selectedTab = .spaces
        }
      } catch is CancellationError {
        return
      } catch {
        guard self?.spaceJoinGeneration == generation else { return }
        self?.pendingSpaceJoin = nil
        self?.spaceJoinErrorMessage = "This invite is invalid, expired, or unavailable."
      }
    }
  }

  @MainActor
  func cancelPendingSpaceJoin() {
    spaceJoinGeneration &+= 1
    spaceJoinTask?.cancel()
    spaceJoinTask = nil
    pendingSpaceJoin = nil
    spaceJoinErrorMessage = nil
  }

  @MainActor
  func dismissSpaceJoinError() {
    spaceJoinErrorMessage = nil
  }

  private func applicationDidResignActive(_ notification: Notification) {
//    Task {
//      // Mark offline
//      try? await DataManager.shared.updateStatus(online: false)
//    }
  }

  private func applicationDidBecomeActive(_ notification: Notification) {
//    Task {
//      // Mark online
//      try? await DataManager.shared.updateStatus(online: true)
//    }
  }

  @objc private func handleAuthenticationChange(_ notification: Notification) {
    if let authenticated = notification.object as? Bool, authenticated {
      requestPushNotifications()
    }
  }

  func requestPushNotifications() {
    let notificationCenter = UNUserNotificationCenter.current()
    notificationCenter.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
      guard granted else { return }
      self.getNotificationSettings()
    }
  }

  func getNotificationSettings() {
    UNUserNotificationCenter.current().getNotificationSettings { settings in
      guard settings.authorizationStatus == .authorized else { return }
      DispatchQueue.main.async {
        UIApplication.shared.registerForRemoteNotifications()
      }
    }
  }

  func application(
    _ application: UIApplication,
    didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    let deviceToken = deviceToken.map { String(format: "%02.2hhx", $0) }.joined()
    switch PushContentKeyStore().loadOrCreate() {
    case let .key(privateKey):
      let pushContentKey = PushContentEncryptionKeyMetadata(
        publicKey: privateKey.publicKey.rawRepresentation,
        keyId: PushContentKeyStore.keyID(for: privateKey.publicKey),
        algorithmRawValue: Self.pushContentAlgorithmRawValue
      )
      Task.detached {
        _ = await Api.realtime.sendQueued(
          .updatePushNotificationDetails(
            applePushToken: deviceToken,
            pushContentEncryptionKey: pushContentKey,
            pushContentVersion: Self.pushContentVersion
          )
        )
        ExtensionHealth.record(NotificationDeliveryHealth.registrationEvent, ["registration_outcome": "submitted"])
      }
    case let .unavailable(status):
      // A token-only registration would make the server drop this device's key and send every
      // message as the generic "Open Inline to read it." alert. Keep the previous registration
      // and register again once the keychain can be read.
      Log.shared.error("Deferring push registration: push-content key unavailable (status: \(status))")
      ExtensionHealth.record(NotificationDeliveryHealth.registrationEvent, ["registration_outcome": "key_unavailable"])
      registerAgainWhenProtectedDataIsAvailable()
    }
  }

  private func registerAgainWhenProtectedDataIsAvailable() {
    DispatchQueue.main.async { self.pushRegistrationNeedsRetry = true }
  }

  /// Retried from the protected-data and activation observers.
  @MainActor
  private func retryPushRegistrationIfNeeded() {
    guard pushRegistrationNeedsRetry else { return }
    pushRegistrationNeedsRetry = false
    getNotificationSettings()
  }

  func application(
    _ application: UIApplication,
    didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    Log.shared.error("Failed to register for remote notifications", error: error)
    ExtensionHealth.record(NotificationDeliveryHealth.registrationEvent, ["registration_outcome": "apns_failed"])
  }

  /// Pushes for an account that isn't signed in here are shown quietly (Inline can't drop them);
  /// clear them, and anything addressed to another account, once the app is open.
  private func removeNotificationsForOtherAccounts() {
    let currentUserID = Auth.shared.getIsLoggedIn() ? Auth.shared.getCurrentUserId() : nil
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { notifications in
      let stale = notifications.filter { notification in
        let content = notification.request.content
        // Before auth is readable, only the quiet withheld group is known to be stale.
        guard let currentUserID else {
          return content.threadIdentifier == NotificationAccountRedaction.withheldThreadIdentifier
        }
        return NotificationAccountRedaction.isStale(content, currentUserID: currentUserID)
      }
      guard !stale.isEmpty else { return }
      center.removeDeliveredNotifications(withIdentifiers: stale.map(\.request.identifier))
    }
  }

  func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    MainActor.assumeIsolated { BackgroundSends.shared.pushReceived() }
    guard let account = MessageNotificationAccount.capture(userInfo: userInfo) else {
      completionHandler(.noData)
      return
    }
    guard NotificationSyncCleaner.isSyncPush(userInfo) else {
      // A message push woke the suspended app: store the new messages before the user taps.
      // While on screen the live connection delivers them already.
      let threadIdentifier = (userInfo["aps"] as? [String: Any])?["thread-id"] as? String ?? ""
      guard application.applicationState == .background,
            let target = MessageNotificationTarget(userInfo: userInfo, threadIdentifier: threadIdentifier)
      else {
        completionHandler(.noData)
        return
      }
      MainActor.assumeIsolated {
        PushWakeCatchUp.shared.handle(.init(target: target, account: account)) { finished in
          completionHandler(finished ? .newData : .noData)
        }
      }
      return
    }
    let readOps = NotificationSyncOps(syncPushUserInfo: userInfo)
    Task {
      let didRemoveAny = await NotificationSyncCleaner.applySyncPush(userInfo, account: account)
      // The widgets follow reads from other devices while the app stays suspended.
      if let readOps, !readOps.reads.isEmpty,
         (try? BridgeManager.shared.store?.update(WidgetChatsSnapshot.self, { $0.applyReads(readOps) })) == true
      {
        WidgetSnapshotReloads.reloadAll()
      }
      completionHandler(didRemoveAny ? .newData : .noData)
    }
  }

  func userNotificationCenter(
    _: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    let content = notification.request.content
    guard let account = MessageNotificationAccount.capture(userInfo: content.userInfo) else {
      completionHandler([])
      return
    }
    let urgentOptions = UrgentNotificationPresentation.foregroundOptions(for: content)
    if !urgentOptions.isEmpty {
      completionHandler(urgentOptions)
      return
    }
    if NotificationButtonRunner.isNotice(content.userInfo) {
      completionHandler([.banner, .list])
      return
    }
    let target = MessageNotificationTarget(userInfo: content.userInfo, threadIdentifier: content.threadIdentifier)
    Task { @MainActor in
      let peer = await target?.resolvePeer()
      guard MessageNotificationAccount.isCurrent(account) else {
        completionHandler([])
        return
      }
      let isViewingChat = peer.map { sceneRouterRegistry.isViewingChat($0) } ?? false
      completionHandler(MessageNotificationPresentation.foregroundOptions(
        for: content,
        isViewingConversation: isViewingChat
      ))
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let content = response.notification.request.content
    if let reply = response as? UNTextInputNotificationResponse,
       reply.actionIdentifier == NotificationButtonRunner.replyActionIdentifier
    {
      sendNotificationReply(reply.userText, to: response.notification.request, completionHandler: completionHandler)
      return
    }
    guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
          let target = MessageNotificationTarget(userInfo: content.userInfo, threadIdentifier: content.threadIdentifier),
          let account = MessageNotificationAccount.capture(userInfo: content.userInfo)
    else {
      completionHandler()
      return
    }

    cancelPendingChatLink()
    let waitsForSceneActivation = UIApplication.shared.applicationState == .background
      || !sceneRouterRegistry.hasActiveRouter()
    let navigationReservation = sceneRouterRegistry.reserveNavigation(
      waitForActivation: waitsForSceneActivation
    )

    if let unsentReply = NotificationButtonRunner.unsentReply(in: content.userInfo) {
      let request = response.notification.request
      Task { @MainActor in
        do {
          guard let peer = target.peer else { throw CancellationError() }
          try await InlineShortcuts.placeDraft(unsentReply, for: peer, account: account)
        } catch {
          // The tap removed the notice, the only copy of the text.
          try? await center.add(request)
        }
      }
    }

    if let peer = target.peer {
      navigateFromNotification(
        peerId: peer, messageID: target.focusMessageID, account: account,
        waitsForSceneActivation: waitsForSceneActivation, navigationReservation: navigationReservation,
        completionHandler: completionHandler
      )
    } else {
      // The app is opening from a tap; do not keep the OS response callback
      // outstanding while uncached encrypted-fallback metadata is fetched.
      completionHandler()
      Task { @MainActor in
        guard let peer = await target.resolvePeer(fetchIfMissingFor: account) else { return }
        navigateFromNotification(
          peerId: peer, messageID: target.focusMessageID, account: account,
          waitsForSceneActivation: waitsForSceneActivation, navigationReservation: navigationReservation,
          completionHandler: {}
        )
      }
    }
  }

  /// A reply typed into a notification: sent without opening the chat, usually with the app
  /// suspended or just launched for it. Holds the app awake until the server has the message.
  private func sendNotificationReply(
    _ typed: String,
    to request: UNNotificationRequest,
    completionHandler: @escaping () -> Void
  ) {
    let typed = typed.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !typed.isEmpty else {
      completionHandler()
      return
    }
    let content = request.content
    let backgroundTime = BackgroundTime("Sending a reply")
    Task { @MainActor in
      let outcome = await sendReply(typed, answering: content)
      let notice = NotificationButtonRunner.Notice(
        unsent: typed,
        isInChat: outcome != .notQueued,
        original: content,
        requestIdentifier: request.identifier
      )
      if outcome != .sent { await NotificationButtonRunner.post(notice) }
      completionHandler()
      backgroundTime.end()
      // Once it goes out, the notice is no longer true.
      if case let .unsentInChat(temporaryMessageID) = outcome,
         await NotificationButtonRunner.isSentLater(temporaryMessageID: temporaryMessageID)
      {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [notice.requestIdentifier])
      }
    }
  }

  private func sendReply(
    _ typed: String,
    answering content: UNNotificationContent
  ) async -> NotificationButtonRunner.ReplyOutcome {
    // App commands like `/clear` run in the chat and are never sent as text.
    guard InlineCommandRegistry.invocation(forStandaloneText: typed) == nil,
          let target = MessageNotificationTarget(userInfo: content.userInfo, threadIdentifier: content.threadIdentifier),
          let account = MessageNotificationAccount.capture(userInfo: content.userInfo)
    else { return .notQueued }
    // Links and Markdown become entities, as when the composer sends the same text.
    let chat: Chat? = if let chatID = target.chatID { await ObjectCache.shared.loadChat(id: chatID) } else { nil }
    let (text, entities) = ProcessEntities.fromAttributedString(
      NSAttributedString(string: typed),
      threadLinkSpaceId: chat?.spaceId
    )
    return await NotificationButtonRunner.sendReplyAndWait(
      text: text, entities: entities, target: target, account: account
    )
  }

  private func navigateFromNotification(
    peerId: Peer,
    messageID: Int64?,
    account: AuthAccountMutationToken,
    waitsForSceneActivation: Bool,
    navigationReservation: UInt64,
    completionHandler: @escaping () -> Void
  ) {
    guard MessageNotificationAccount.isCurrent(account) else {
      completionHandler()
      return
    }
    // A notification opens at the unread line or the latest messages, as Telegram does, never
    // far back at a saved place. Cleared before navigation starts the chat's window read.
    ChatReadingPlaceStore.shared.clear(for: peerId)
    if waitsForSceneActivation {
      let accepted = sceneRouterRegistry.navigate(
        .externalChat(peer: peerId, contextSpaceID: nil, messageID: messageID),
        reservation: navigationReservation
      )
      if accepted {
        openInInboxAfterExternalNavigation(peerId)
      }
      completionHandler()

      Task { @MainActor in
        guard let contextSpaceID = await Self.localSpaceID(for: peerId),
              MessageNotificationAccount.isCurrent(account) else { return }
        sceneRouterRegistry.updatePendingRequest(
          .externalChat(peer: peerId, contextSpaceID: contextSpaceID, messageID: messageID),
          reservation: navigationReservation
        )
      }
      return
    }

    Task { @MainActor in
      defer { completionHandler() }
      let contextSpaceID = await Self.localSpaceID(for: peerId)
      guard MessageNotificationAccount.isCurrent(account) else { return }
      completeNotificationNavigation(
        peer: peerId,
        contextSpaceID: contextSpaceID,
        messageID: messageID,
        reservation: navigationReservation
      )
    }
  }

  @MainActor
  private func completeNotificationNavigation(
    peer: Peer,
    contextSpaceID: Int64?,
    messageID: Int64?,
    reservation: UInt64
  ) {
    let accepted = sceneRouterRegistry.navigate(
      .externalChat(peer: peer, contextSpaceID: contextSpaceID, messageID: messageID),
      reservation: reservation
    )
    if accepted {
      openInInboxAfterExternalNavigation(peer)
    }
  }

  private static func localSpaceID(for peer: Peer) async -> Int64? {
    await Task.detached(priority: .userInitiated) {
      do {
        return try Chat.getByPeerId(peerId: peer)?.spaceId
      } catch {
        Log.shared.error("Failed to resolve notification chat context", error: error)
        return nil
      }
    }.value
  }

  private func openInInboxAfterExternalNavigation(_ peer: Peer) {
    Task {
      do {
        _ = try await InboxMembershipService.shared.open(peer: peer)
      } catch {
        Log.shared.error("Failed to open notification chat in Inbox", error: error)
      }
    }
  }
}

extension AppDelegate {
  /// Logout retires the device push key, so an alert still queued for the old session can no
  /// longer be decrypted. The next sign-in registers a fresh key with its own session.
  static func retirePushContentKeyForLogout() {
    let status = PushContentKeyStore().delete()
    if status != errSecSuccess {
      Log.shared.error("Failed to delete push-content private key (status: \(status))")
    }
  }
}

private extension AppDelegate {
  /// 2: the notification extension also decrypts `alert` content (invites, integrations, agents).
  static let pushContentVersion: UInt32 = 2
  static let pushContentAlgorithmRawValue = 1
}

/// Background time for one job, given back when the job ends or iOS takes it.
@MainActor
private final class BackgroundTime {
  private var identifier = UIBackgroundTaskIdentifier.invalid

  init(_ name: String) {
    identifier = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
      MainActor.assumeIsolated { self?.end() }
    }
  }

  func end() {
    guard identifier != .invalid else { return }
    UIApplication.shared.endBackgroundTask(identifier)
    identifier = .invalid
  }
}

public class NotificationHandler: ObservableObject {
  @Published var authenticated: Bool = false

  public func setAuthenticated(value: Bool) {
    DispatchQueue.main.async {
      self.authenticated = value
      NotificationCenter.default.post(name: .authenticationChanged, object: value)
    }
  }
}

extension Notification.Name {
  static let authenticationChanged = Notification.Name("authenticationChanged")
  static let localDataCleared = Notification.Name("localDataCleared")
}
