import Auth
import Combine
import Foundation
import InlineProtocol
import Logger

private let log = Log.scoped("UserSettings")

private enum UserSettingsRefreshError: Error {
  case invalidResponse
}

/// Account settings shared across the user's devices.
///
/// Each account keeps the last value the server confirmed and the fields edited
/// on this device that it has not confirmed yet. The settings screens show the
/// server value with those edits on top. Saves send only edited fields, so a
/// device with an old value cannot undo a change made elsewhere. Server values
/// are taken whenever they arrive and edits stay on top until a save confirms
/// them. Failed saves retry with backoff and before each refresh.
@MainActor
public class INUserSettings {
  public enum RefreshReason: String, Sendable {
    case initialization
    case authenticationChange
    case authenticatedScene
    case notificationPresentation
    case settingsPresentation
  }

  typealias CurrentUserIDProvider = @MainActor @Sendable () -> Int64?
  typealias FetchUserSettings = @Sendable () async throws -> InlineProtocol.UserSettings
  typealias SaveUserSettings = @Sendable (InlineProtocol.UserSettings) async throws -> Void

  public static var current = INUserSettings()

  // MARK: - Public data

  public var notification = NotificationSettingsManager()
  public var privacy = PrivacySettingsManager()
  public var compose = ComposeSettingsManager()
  public let messageGestures: MessageGestureSettingsManager
  public var autoDownload = AutoDownloadSettingsManager()

  // MARK: - Dependencies

  private let userDefaults: UserDefaults
  private let currentUserIDProvider: CurrentUserIDProvider
  private let fetchUserSettings: FetchUserSettings
  private let saveUserSettings: SaveUserSettings
  private let saveDelay: Duration
  private let retryDelays: [Duration]
  private var cancellables = Set<AnyCancellable>()

  // MARK: - Account state

  private var activeUserID: Int64?
  private var stored = StoredUserSettings(server: .defaults)
  /// Bumped whenever a server value is taken, so an older fetch cannot replace it.
  private var serverGeneration: UInt64 = 0
  private var isApplyingValues = false
  private var captureTask: Task<Void, Never>?

  // MARK: - Saving and refreshing

  private var saveTimer: Task<Void, Never>?
  private var saveInFlight: (userID: Int64, task: Task<Bool, Never>)?
  private var saveFailures = 0
  private var fetchRequest: FetchRequest?

  private struct FetchRequest {
    let id: UUID
    let userID: Int64
    let generation: UInt64
    let task: Task<InlineProtocol.UserSettings?, Never>
  }

  // MARK: - Storage keys

  private static let accountKeyPrefix = "userSettings.account"
  private static let autoDownloadSettingsKey = "autoDownloadSettings"

  // MARK: - Initialization

  public convenience init() {
    self.init(
      userDefaults: .shared,
      legacyGestureDefaults: .standard,
      currentUserID: { Auth.shared.getCurrentUserId() },
      fetchUserSettings: Self.fetchFromRealtime,
      saveUserSettings: Self.saveToRealtime
    )

    observeAuthenticationChanges()
    observeViewerTimeZone()
    Task { @MainActor [weak self] in
      await self?.refresh(reason: .initialization)
    }
  }

  init(
    userDefaults: UserDefaults,
    legacyGestureDefaults: UserDefaults? = nil,
    currentUserID: @escaping CurrentUserIDProvider,
    fetchUserSettings: @escaping FetchUserSettings,
    saveUserSettings: @escaping SaveUserSettings,
    saveDelay: Duration = .milliseconds(300),
    retryDelays: [Duration] = [.seconds(2), .seconds(5), .seconds(15), .seconds(30), .seconds(60)]
  ) {
    self.userDefaults = userDefaults
    compose = ComposeSettingsManager(localDefaults: userDefaults)
    messageGestures = MessageGestureSettingsManager(
      defaults: userDefaults,
      legacyDefaults: legacyGestureDefaults ?? userDefaults
    )
    currentUserIDProvider = currentUserID
    self.fetchUserSettings = fetchUserSettings
    self.saveUserSettings = saveUserSettings
    self.saveDelay = saveDelay
    self.retryDelays = retryDelays.isEmpty ? [.seconds(30)] : retryDelays

    loadAccount(currentUserIDProvider())
    loadAutoDownloadSettingsFromUserDefaults()
    observeLocalEdits()
  }

  deinit {
    captureTask?.cancel()
    saveTimer?.cancel()
    fetchRequest?.task.cancel()
  }

  /// Other people's local time is compared with the manual time zone when one is set.
  private func observeViewerTimeZone() {
    privacy.$manualTimeZoneValue
      .removeDuplicates()
      .sink { TimeZoneFormatter.shared.setViewerTimeZone(identifier: $0) }
      .store(in: &cancellables)
  }

  private func observeAuthenticationChanges() {
    Auth.shared.$currentUserId
      .removeDuplicates()
      .sink { [weak self] _ in
        Task { @MainActor in
          await self?.refresh(reason: .authenticationChange)
        }
      }
      .store(in: &cancellables)
  }

  private func observeLocalEdits() {
    notification.objectWillChange
      .sink { [weak self] _ in self?.localValueWillChange() }
      .store(in: &cancellables)

    privacy.objectWillChange
      .sink { [weak self] _ in self?.localValueWillChange() }
      .store(in: &cancellables)

    // Hardware keyboard behavior stays on this device; only the shared link setting syncs.
    compose.$replacePastedLinksWithTitles
      .dropFirst()
      .sink { [weak self] _ in self?.localValueWillChange() }
      .store(in: &cancellables)

    // Account gestures change only while the device follows them; local overrides never sync.
    messageGestures.$accountValues
      .dropFirst()
      .sink { [weak self] _ in self?.localValueWillChange() }
      .store(in: &cancellables)

    autoDownload.objectWillChange
      .sink { [weak self] _ in
        Task { @MainActor [weak self] in
          self?.saveAutoDownloadSettingsToUserDefaults()
        }
      }
      .store(in: &cancellables)
  }

  // MARK: - Refresh

  /// Sends unconfirmed edits, then takes the server value.
  public func refresh(reason: RefreshReason) async {
    guard let userID = currentUserIDProvider() else {
      switchActiveUser(to: nil)
      return
    }
    switchActiveUser(to: userID)
    captureLocalEdit()

    // Send edits first so the fetched value includes them.
    if stored.pending != nil {
      saveTimer?.cancel()
      saveTimer = nil
      await sendPendingEdits()
    }
    guard activeUserID == userID else { return }

    let request = fetchRequest(for: userID)
    let result = await request.task.value
    if fetchRequest?.id == request.id { fetchRequest = nil }

    guard let result else { return }
    guard activeUserID == userID, currentUserIDProvider() == userID else {
      log.debug("Discarded user settings fetched for a previous account reason=\(reason.rawValue)")
      return
    }
    guard serverGeneration == request.generation else {
      log.debug("Discarded user settings older than a newer server value reason=\(reason.rawValue)")
      return
    }
    takeServerValues(UserSettingsValues(result))
    log.info("User settings refreshed reason=\(reason.rawValue)")
  }

  /// Joins a fetch already running for this account.
  private func fetchRequest(for userID: Int64) -> FetchRequest {
    if let fetchRequest, fetchRequest.userID == userID {
      return fetchRequest
    }
    fetchRequest?.task.cancel()

    let fetch = fetchUserSettings
    let request = FetchRequest(
      id: UUID(),
      userID: userID,
      generation: serverGeneration,
      task: Task {
        do {
          return try await fetch()
        } catch is CancellationError {
          return nil
        } catch {
          log.error("Failed to refresh user settings", error: error)
          return nil
        }
      }
    )
    fetchRequest = request
    return request
  }

  // MARK: - Server values

  public func updateFromServer(_ settings: InlineProtocol.UserSettings) {
    guard let receivingUserID = currentUserIDProvider() else { return }
    updateFromServer(settings, receivingUserID: receivingUserID)
  }

  func updateFromServer(_ settings: InlineProtocol.UserSettings, receivingUserID: Int64) {
    guard settings.hasNotificationSettings || settings.hasPrivacySettings || settings.hasComposeSettings ||
      settings.hasMessageGestureSettings || settings.hasNightSchedule
    else { return }
    guard currentUserIDProvider() == receivingUserID else {
      log.debug("Ignored a user settings update received for a previous account")
      return
    }
    switchActiveUser(to: receivingUserID)
    captureLocalEdit()

    var values = stored.server
    values.merge(settings)
    takeServerValues(values)
  }

  private func takeServerValues(_ values: UserSettingsValues) {
    // Record an edit still waiting for capture before the screens show the new value.
    captureLocalEdit()
    serverGeneration &+= 1
    guard values != stored.server else { return }
    stored.server = values
    persistActiveAccount()
    showEffectiveValues()
  }

  // MARK: - Local edits

  private func localValueWillChange() {
    guard !isApplyingValues, captureTask == nil else { return }
    // @Published announces a change before storing it; read the value once it is stored.
    captureTask = Task { @MainActor [weak self] in
      self?.captureLocalEdit()
    }
  }

  /// Records what the settings screens changed since the last capture.
  private func captureLocalEdit() {
    guard let captureTask else { return }
    captureTask.cancel()
    self.captureTask = nil

    guard let userID = activeUserID, currentUserIDProvider() == userID else {
      // An edit racing an account switch would be saved to the wrong account.
      showEffectiveValues()
      return
    }

    let edited = UserSettingsValues(
      notification: notification,
      privacy: privacy,
      compose: compose,
      gestures: messageGestures
    )
    guard !stored.recordEdit(edited).isEmpty else { return }
    persistActiveAccount()
    scheduleSave(after: saveDelay)
  }

  // MARK: - Saving

  private func scheduleSave(after delay: Duration) {
    saveTimer?.cancel()
    let userID = activeUserID
    saveTimer = Task { @MainActor [weak self] in
      if delay > .zero {
        try? await Task.sleep(for: delay)
      }
      guard !Task.isCancelled, let self, self.activeUserID == userID else { return }
      self.saveTimer = nil
      await self.sendPendingEdits()
    }
  }

  /// Saves until no edits are left, or schedules a retry after a failure.
  private func sendPendingEdits() async {
    while stored.pending != nil {
      guard let userID = activeUserID, currentUserIDProvider() == userID else { return }

      let attempt = await saveOnce(for: userID)
      if attempt.succeeded {
        saveFailures = 0
        continue
      }
      // Joining a save that then failed is no attempt of our own: a refresh retries now.
      if attempt.joined { continue }

      guard activeUserID == userID, stored.pending != nil else { return }
      let delay = retryDelays[min(saveFailures, retryDelays.count - 1)]
      saveFailures += 1
      log.debug("Retrying user settings save in \(delay)")
      scheduleSave(after: delay)
      return
    }
  }

  /// Sends the current edits once, or joins the save already running for this account.
  private func saveOnce(for userID: Int64) async -> (succeeded: Bool, joined: Bool) {
    if let saveInFlight, saveInFlight.userID == userID {
      return (await saveInFlight.task.value, true)
    }
    captureLocalEdit()
    guard let pending = stored.pending else { return (true, false) }

    let fields = pending.fields
    let sent = stored.effective
    let request = sent.protocolPatch(for: fields)
    let save = saveUserSettings
    let task = Task { @MainActor [weak self] () -> Bool in
      let succeeded: Bool
      do {
        try await save(request)
        succeeded = true
      } catch is CancellationError {
        succeeded = false
      } catch {
        log.error("Failed to save user settings", error: error)
        succeeded = false
      }
      guard let self else { return succeeded }
      if self.saveInFlight?.userID == userID { self.saveInFlight = nil }
      if succeeded {
        self.acknowledgeSave(fields: fields, sent: sent, for: userID)
      }
      return succeeded
    }
    saveInFlight = (userID, task)
    return (await task.value, false)
  }

  private func acknowledgeSave(fields: Set<UserSettingsField>, sent: UserSettingsValues, for userID: Int64) {
    guard activeUserID == userID else {
      // The account changed while the save ran; settle it in that account's storage.
      var other = loadStoredSettings(for: userID)
      other.acknowledgeSave(fields: fields, sent: sent)
      persist(other, for: userID)
      return
    }

    captureLocalEdit()
    serverGeneration &+= 1
    stored.acknowledgeSave(fields: fields, sent: sent)
    persistActiveAccount()
    showEffectiveValues()
  }

  // MARK: - Accounts

  private func switchActiveUser(to userID: Int64?) {
    guard activeUserID != userID else { return }

    captureLocalEdit()
    saveTimer?.cancel()
    saveTimer = nil
    saveFailures = 0
    fetchRequest?.task.cancel()
    fetchRequest = nil
    // A save already sent finishes and settles its own account's storage.

    loadAccount(userID)
  }

  private func loadAccount(_ userID: Int64?) {
    activeUserID = userID
    stored = userID.map(loadStoredSettings(for:)) ?? StoredUserSettings(server: .defaults)
    serverGeneration &+= 1

    isApplyingValues = true
    messageGestures.configure(for: userID)
    isApplyingValues = false
    showEffectiveValues()

    if stored.pending != nil {
      log.info("Restored unsaved user settings for the current account")
      scheduleSave(after: .zero)
    }
  }

  private func showEffectiveValues() {
    isApplyingValues = true
    stored.effective.apply(
      notification: notification,
      privacy: privacy,
      compose: compose,
      gestures: messageGestures
    )
    isApplyingValues = false
  }

  // MARK: - Persistence

  private func accountKey(for userID: Int64) -> String {
    "\(Self.accountKeyPrefix).\(userID)"
  }

  private func persistActiveAccount() {
    guard let activeUserID else { return }
    persist(stored, for: activeUserID)
  }

  private func persist(_ settings: StoredUserSettings, for userID: Int64) {
    do {
      userDefaults.set(try JSONEncoder().encode(settings), forKey: accountKey(for: userID))
    } catch {
      log.error("Failed to encode user settings", error: error)
    }
  }

  private func loadStoredSettings(for userID: Int64) -> StoredUserSettings {
    if let data = userDefaults.data(forKey: accountKey(for: userID)) {
      do {
        return try JSONDecoder().decode(StoredUserSettings.self, from: data)
      } catch {
        log.error("Failed to decode cached user settings", error: error)
      }
    }

    guard let legacy = LegacyUserSettingsStore(userDefaults: userDefaults).migrate(for: userID) else {
      return StoredUserSettings(server: .defaults)
    }
    persist(legacy, for: userID)
    return legacy
  }

  // MARK: - Auto-download

  private func loadAutoDownloadSettingsFromUserDefaults() {
    guard let data = userDefaults.data(forKey: Self.autoDownloadSettingsKey) else { return }

    do {
      let cachedSettings = try JSONDecoder().decode(AutoDownloadSettingsManager.self, from: data)
      autoDownload.mediaMaxMB = cachedSettings.mediaMaxMB
      autoDownload.fileMaxMB = cachedSettings.fileMaxMB
      autoDownload.voiceMaxMB = cachedSettings.voiceMaxMB
    } catch {
      log.error("Failed to decode cached auto-download settings: \(error)")
    }
  }

  private func saveAutoDownloadSettingsToUserDefaults() {
    do {
      let data = try JSONEncoder().encode(autoDownload)
      userDefaults.set(data, forKey: Self.autoDownloadSettingsKey)
    } catch {
      log.error("Failed to encode auto-download settings: \(error)")
    }
  }

  // MARK: - Realtime

  private static func fetchFromRealtime() async throws -> InlineProtocol.UserSettings {
    let zenRevision = await ZenMode.shared.revision
    let response = try await Api.realtime.send(.getUserSettings())
    guard case let .getUserSettings(result) = response else {
      throw UserSettingsRefreshError.invalidResponse
    }
    if result.hasZen { await ZenMode.shared.take(result.zen, askedAt: zenRevision) }
    return result.userSettings
  }

  private static func saveToRealtime(_ settings: InlineProtocol.UserSettings) async throws {
    _ = try await Api.realtime.send(.updateUserSettings(settings))
  }
}

/// Reads the per-section keys earlier versions wrote, once per account.
private struct LegacyUserSettingsStore {
  let userDefaults: UserDefaults

  private static let unscopedNotificationKey = "notificationSettings"
  private static let unscopedOwnerKey = "notificationSettings.legacyOwner.v1"

  func migrate(for userID: Int64) -> StoredUserSettings? {
    let keys = Keys(userID: userID)
    let notificationData = userDefaults.data(forKey: keys.notification) ?? unscopedNotificationData(for: userID)
    let pendingNotificationData = userDefaults.data(forKey: keys.pendingNotification)
    guard notificationData != nil || pendingNotificationData != nil else { return nil }

    var server = UserSettingsValues.defaults
    apply(notificationData, privacy: keys.privacy, compose: keys.compose, gestures: keys.gestures, to: &server)

    var stored = StoredUserSettings(server: server)
    if pendingNotificationData != nil {
      var edited = server
      apply(
        pendingNotificationData,
        privacy: keys.pendingPrivacy,
        compose: keys.pendingCompose,
        gestures: keys.pendingGestures,
        to: &edited
      )
      // Pending sections that were not written fall back to the synced ones above.
      let fields = UserSettingsField.changed(from: server, to: edited)
      if !fields.isEmpty {
        stored.pending = PendingUserSettings(fields: fields, values: edited)
      }
    }

    for key in keys.all {
      userDefaults.removeObject(forKey: key)
    }
    return stored
  }

  private func apply(
    _ notificationData: Data?,
    privacy privacyKey: String,
    compose composeKey: String,
    gestures gesturesKey: String,
    to values: inout UserSettingsValues
  ) {
    let decoder = JSONDecoder()
    if let notificationData,
       let notification = try? decoder.decode(NotificationSettingsManager.self, from: notificationData)
    {
      values.mode = notification.mode
      values.silent = notification.silent
    }
    if let data = userDefaults.data(forKey: privacyKey),
       let privacy = try? decoder.decode(PrivacySettingsManager.self, from: data)
    {
      values.shareTimeZone = privacy.shareTimeZone
      values.appearInGlobalSearch = privacy.appearInGlobalSearch
      values.timeZoneRule = privacy.timeZoneRule
      values.focusStatusRule = privacy.focusStatusRule
      values.transcribeVoiceMessages = privacy.transcribeVoiceMessagesValue
      values.manualTimeZone = privacy.manualTimeZoneValue
    }
    if let data = userDefaults.data(forKey: composeKey),
       let compose = try? decoder.decode(ComposeSettingsManager.self, from: data)
    {
      values.replacePastedLinksWithTitles = compose.replacePastedLinksWithTitles
    }
    if let data = userDefaults.data(forKey: gesturesKey),
       let gestures = try? decoder.decode(MessageGestureValues.self, from: data)
    {
      values.messageGestures = gestures
    }
  }

  /// The device-wide key from before per-account caching belongs to the first account that reads it.
  private func unscopedNotificationData(for userID: Int64) -> Data? {
    let owner = userDefaults.string(forKey: Self.unscopedOwnerKey)
    guard owner == nil || owner == String(userID) else { return nil }
    guard let data = userDefaults.data(forKey: Self.unscopedNotificationKey) else { return nil }
    if owner == nil {
      userDefaults.set(String(userID), forKey: Self.unscopedOwnerKey)
    }
    return data
  }

  private struct Keys {
    let userID: Int64

    var notification: String { "notificationSettings.account.\(userID)" }
    var pendingNotification: String { "notificationSettings.pending.account.\(userID)" }
    var privacy: String { "privacySettings.account.\(userID)" }
    var pendingPrivacy: String { "privacySettings.pending.account.\(userID)" }
    var compose: String { "composeSettings.account.\(userID)" }
    var pendingCompose: String { "composeSettings.pending.account.\(userID)" }
    var gestures: String { "messageGestures.account.\(userID)" }
    var pendingGestures: String { "messageGestures.pending.account.\(userID)" }

    var all: [String] {
      [notification, pendingNotification, privacy, pendingPrivacy, compose, pendingCompose, gestures, pendingGestures]
    }
  }
}
