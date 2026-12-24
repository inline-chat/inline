import Auth
import Foundation
import GRDB
import Logger
import Sentry

#if os(iOS)
import UIKit
#endif

/// Starts over when the encrypted database is here but its key is gone for good.
///
/// Restoring an iCloud backup onto another iPhone brings back the app's files without its keychain
/// items, so nothing can open the database again. The login is gone too, so the only way forward is a
/// new database and signing in.
///
/// Only iOS does this by itself. On macOS "not found" can also mean a locked keychain.
///
/// The folder is renamed first and a new key is added. The keychain refuses to add one that already exists,
/// even when reading it just failed, so a key that was there after all puts the folder back.
///
/// Unlike Telegram the renamed folder is not deleted at once: Apple does not say when a restore brings the
/// keychain back, so the old key could still arrive. If it does, the next launch puts the folder back in place
/// (`putBack`). Nothing here ever deletes a database a key in the keychain opens. Otherwise it is deleted once a database opens while signed in, which means the person has moved
/// on. The same step removes a folder left by a crash after the rename.
///
/// The decisions and file moves here run on every platform so tests can drive them; only iOS calls them.
enum LostDatabaseKeyRecovery {
  /// How this device compares with the one the database last opened on.
  enum DeviceModelMatch: Equatable {
    case same
    case different
    /// Nothing saved: a backup or an install from before the model was saved.
    case unknown

    init(saved: String?, current: String?) {
      guard let saved else {
        self = .unknown
        return
      }
      self = saved == current ? .same : .different
    }
  }

  /// What has to be true before the old database may be moved.
  struct Evidence {
    var admission: PersistentStoreAdmission
    var keyAvailability: DatabaseKeyAvailability
    var isLoginProvenAbsent: Bool
    var isAccountTransitionPending: Bool
    var isAppActive: Bool
    var isProtectedDataAvailable: Bool
    /// A restore onto a new phone changes the model, so on the same one an empty keychain more likely means
    /// this build reads it wrong. With nothing saved there is no telling, so it does not start over either.
    var deviceModel: DeviceModelMatch
  }

  enum Blocker: String, Equatable {
    case differentFailure = "different_failure"
    case keyNotProvenAbsent = "key_not_proven_absent"
    case loginNotProvenAbsent = "login_not_proven_absent"
    case accountTransition = "account_transition"
    case appInactive = "app_inactive"
    case protectedDataUnavailable = "protected_data_unavailable"
    case sameDeviceModel = "same_device_model"
    case noSavedDeviceModel = "no_saved_device_model"

    /// Passes by itself within the same launch, so it is not worth reporting.
    var isTransient: Bool {
      switch self {
        case .accountTransition, .appInactive, .protectedDataUnavailable: true
        case .differentFailure, .keyNotProvenAbsent, .loginNotProvenAbsent, .sameDeviceModel, .noSavedDeviceModel:
          false
      }
    }
  }

  enum Outcome: String, Equatable {
    case recovered
    /// The keychain refused a new key, so the old database is back in place.
    case keyAlreadyExists = "key_already_exists"
    case keychainLocked = "keychain_locked"
    case keychainFailed = "keychain_failed"
    case moveFailed = "move_failed"
    /// The old database could not be put back. It stays in its renamed folder, kept while the key opens it.
    case restoreFailed = "restore_failed"
  }

  /// What the launch step did with a renamed folder the current key opens.
  enum PutBack: String, Equatable {
    case restored = "put_back"
    /// The database in place opens with the key too, so both stay where they are.
    case bothOpen = "put_back_both_open"
    case failed = "put_back_failed"
  }

  /// What recovery asks the system. Live values on iOS; tests pass their own.
  struct Environment {
    var loadKey: () -> DatabaseKeyAvailability
    var createKey: () -> DatabaseKeyCreation
    var isLoginProvenAbsent: () -> Bool
    var isAccountTransitionPending: () -> Bool
    var savedDeviceModel: () -> String?
    var currentDeviceModel: () -> String?
    var report: (_ outcome: String, _ level: SentryLevel) -> Void
  }

  struct AppState {
    var isActive: Bool
    var isProtectedDataAvailable: Bool
  }

  private static let log = Log.scoped("LostDatabaseKeyRecovery")

  // MARK: - Decision

  static func blocker(_ evidence: Evidence) -> Blocker? {
    guard isMissingKeyFailure(evidence.admission) else { return .differentFailure }
    guard evidence.keyAvailability == .notFound else { return .keyNotProvenAbsent }
    guard evidence.isLoginProvenAbsent else { return .loginNotProvenAbsent }
    guard !evidence.isAccountTransitionPending else { return .accountTransition }
    guard evidence.isAppActive else { return .appInactive }
    guard evidence.isProtectedDataAvailable else { return .protectedDataUnavailable }
    // Last, so it is reported only when everything else says the key is gone.
    switch evidence.deviceModel {
      case .same: return .sameDeviceModel
      case .unknown: return .noSavedDeviceModel
      case .different: return nil
    }
  }

  /// The key was missing, and SQLite read the file and rejected the legacy passphrases.
  static func isMissingKeyFailure(_ admission: PersistentStoreAdmission) -> Bool {
    guard case let .terminal(failure) = admission else { return false }
    return failure.reason == .keyUnavailable && failure.sqliteCode == Int32(ResultCode.SQLITE_NOTADB.rawValue)
  }

  /// True while another attempt to open the file would use exactly the passphrases that failed. The token is one
  /// of those passphrases, which is why it is checked here and not whether someone is signed in.
  static func isKeyStillMissing(after admission: PersistentStoreAdmission) -> Bool {
    isMissingKeyFailure(admission) && DatabaseKeyStore.load() == .notFound && Auth.shared.getToken() == nil
  }

  /// Runs under the promotion lock. True when the caller may create a new database.
  static func recover(
    admission: PersistentStoreAdmission,
    directory: URL,
    app: AppState,
    environment: Environment,
    now: Date = Date()
  ) -> Bool {
    let blocker = Self.blocker(Evidence(
      admission: admission,
      keyAvailability: environment.loadKey(),
      isLoginProvenAbsent: environment.isLoginProvenAbsent(),
      isAccountTransitionPending: environment.isAccountTransitionPending(),
      isAppActive: app.isActive,
      isProtectedDataAvailable: app.isProtectedDataAvailable,
      deviceModel: DeviceModelMatch(saved: environment.savedDeviceModel(), current: environment.currentDeviceModel())
    ))
    if let blocker {
      log.info("Lost database key recovery waits: \(blocker.rawValue)")
      if !blocker.isTransient { environment.report(blocker.rawValue, .error) }
      return false
    }

    let outcome = replaceDatabase(directory: directory, now: now, createKey: environment.createKey)
    log.info("Lost database key recovery finished: \(outcome.rawValue)")
    environment.report(outcome.rawValue, outcome == .recovered ? .warning : .error)
    return outcome == .recovered
  }

  // MARK: - Files

  /// Renames the database folder and creates a new key.
  ///
  /// The order matters. Stopping in between leaves no database and no key, which the next launch
  /// handles as a first launch. A new key beside the old database would look like corruption.
  static func replaceDatabase(
    directory: URL,
    now: Date = Date(),
    createKey: () -> DatabaseKeyCreation
  ) -> Outcome {
    let fileManager = FileManager.default
    var copy = copyURL(for: directory, at: now)
    do {
      try fileManager.moveItem(at: directory, to: copy)
    } catch {
      log.error("Could not move the unreadable database aside", error: error)
      return .moveFailed
    }

    let refusal: Outcome
    switch createKey() {
      case .created:
        // Only its old key opens it, and that key never travels with a backup of this phone.
        setExcludedFromBackup(true, on: &copy)
        return .recovered
      case .alreadyExists: refusal = .keyAlreadyExists
      case .locked: refusal = .keychainLocked
      case .error: refusal = .keychainFailed
    }

    do {
      try fileManager.moveItem(at: copy, to: directory)
      return refusal
    } catch {
      // A key may exist that still opens it, so it is left where it is.
      log.error("Could not put the database back", error: error)
      return .restoreFailed
    }
  }

  /// At launch, before the database opens: puts back the newest renamed folder the key in the keychain opens.
  ///
  /// That happens when the old key arrives after a restore, or when a launch stopped between the two moves below.
  /// Only a database in place that the key cannot open, or that has no file, makes room: it is moved aside like any
  /// other renamed folder, and cleanup deletes it later. When the key opens it too, nothing moves; any other error
  /// moves nothing either. Stopped between the moves, the next launch finds no database in place and finishes.
  static func putBack(
    directory: URL,
    key: DatabaseKeyAvailability,
    now: Date = Date(),
    move: (URL, URL) throws -> Void = { try FileManager.default.moveItem(at: $0, to: $1) }
  ) -> PutBack? {
    let candidates = copies(of: directory)
    guard !candidates.isEmpty, case let .available(key) = key else { return nil }
    guard let copy = candidates.first(where: { readability(of: $0, with: key) == .opens }) else { return nil }

    let fileManager = FileManager.default
    var movedAside: URL?
    switch readability(of: directory, with: key) {
      case .opens:
        return .bothOpen
      case .rejected, .missing:
        if fileManager.fileExists(atPath: directory.path) {
          let aside = copyURL(for: directory, at: now)
          do {
            try move(directory, aside)
            movedAside = aside
          } catch {
            log.error("Could not move the database in place aside to put the old one back", error: error)
            return .failed
          }
        }
      case .failed:
        return nil
    }

    do {
      try move(copy, directory)
    } catch {
      log.error("Could not put the old database back", error: error)
      // Leave things as they were rather than with no database in place, which would start a new one.
      if let movedAside { try? move(movedAside, directory) }
      return .failed
    }
    var restored = directory
    setExcludedFromBackup(false, on: &restored)
    return .restored
  }

  /// Whether a database may be created when none is in place.
  enum NewDatabase: Equatable {
    case allowed
    /// Renamed folders and no key: a key this launch adds itself opens none of them, so a database under it is
    /// safe. That is the state a stop between the moving and the key in `replaceDatabase` leaves. When the add
    /// finds a key already there, the read missed it, and that key may open a renamed folder.
    case onlyUnderAddedKey
    /// A renamed folder may still open: it could not be put back, or the keychain could not be read. A new
    /// empty database then could sit beside it under the same key, and both would open.
    case refused
  }

  /// What the launch step decided, before the database opens.
  struct LaunchStep: Equatable {
    var putBack: PutBack?
    var newDatabase: NewDatabase
    /// Set after "both open": skip the same check on later launches of this version (it derives a key each time).
    var rememberBothOpen: String?
  }

  /// At launch, before the database opens, with the one key read this launch uses for everything.
  ///
  /// `remembered` is the value an earlier launch returned in `rememberBothOpen`. When it matches this version and
  /// the same renamed folders, and the database is in place, nothing is opened again.
  static func launchStep(
    directory: URL,
    key: DatabaseKeyAvailability,
    version: String,
    remembered: String?,
    now: Date = Date(),
    move: (URL, URL) throws -> Void = { try FileManager.default.moveItem(at: $0, to: $1) }
  ) -> LaunchStep {
    let candidates = copies(of: directory)
    guard !candidates.isEmpty else { return LaunchStep(putBack: nil, newDatabase: .allowed) }
    let signature = ([version] + candidates.map(\.lastPathComponent)).joined(separator: "|")
    let inPlace = FileManager.default.fileExists(atPath: databaseFile(in: directory).path)
    if inPlace, remembered == signature { return LaunchStep(putBack: .bothOpen, newDatabase: .allowed) }

    let result = putBack(directory: directory, key: key, now: now, move: move)
    switch result {
      case .restored:
        return LaunchStep(putBack: result, newDatabase: .allowed)
      case .bothOpen:
        return LaunchStep(putBack: result, newDatabase: .allowed, rememberBothOpen: signature)
      case .failed:
        return LaunchStep(putBack: result, newDatabase: .refused)
      case nil:
        switch key {
          case let .available(value):
            // Only matters with nothing in place. Every folder must be proven unreadable: one that failed to open for
            // another reason (busy, I/O) may still be the database.
            guard !inPlace else { return LaunchStep(putBack: nil, newDatabase: .allowed) }
            let allUnreadable = copies(of: directory).allSatisfy { isUnreadable($0, with: value) }
            return LaunchStep(putBack: nil, newDatabase: allUnreadable ? .allowed : .refused)
          case .notFound:
            return LaunchStep(putBack: nil, newDatabase: .onlyUnderAddedKey)
          case .locked, .error:
            return LaunchStep(putBack: nil, newDatabase: .refused)
        }
    }
  }

  /// On sign-out, like the database itself: deletes every renamed folder, readable or not.
  static func removeAllCopies(of directory: URL) {
    for copy in copies(of: directory) {
      do {
        try FileManager.default.removeItem(at: copy)
      } catch {
        log.error("Could not delete a renamed database at sign-out", error: error)
      }
    }
  }

  /// Once a database has opened while signed in, by any kind of sign-in: deletes every renamed folder the current
  /// key cannot open and returns the ones it kept. Nil when nobody is signed in, which deletes nothing.
  @discardableResult
  static func cleanUpAfterOpen(directory: URL, status: AuthStatus, key: DatabaseKeyAvailability) -> [URL]? {
    // Email and phone sign-ins have no token, so being signed in is the status, not the token.
    guard status.isAuthenticated else { return nil }
    var current: String?
    if case let .available(value) = key { current = value }
    return removeCopies(of: directory, currentKey: current)
  }

  /// Deletes every renamed folder the current key cannot open, and returns the ones it kept.
  @discardableResult
  static func removeCopies(of directory: URL, currentKey: String?) -> [URL] {
    var kept: [URL] = []
    for copy in copies(of: directory) {
      // A folder that could not be put back may still open with the key we have.
      guard isUnreadable(copy, with: currentKey) else {
        kept.append(copy)
        continue
      }
      do {
        try FileManager.default.removeItem(at: copy)
      } catch {
        log.error("Could not delete an unreadable database", error: error)
      }
    }
    return kept
  }

  /// True only when there is no database file, or SQLite read it and rejected the key. Anything else keeps it.
  static func isUnreadable(_ copy: URL, with key: String?) -> Bool {
    guard let key else { return !FileManager.default.fileExists(atPath: databaseFile(in: copy).path) }
    switch readability(of: copy, with: key) {
      case .missing, .rejected: return true
      case .opens, .failed: return false
    }
  }

  enum Readability: Equatable {
    case opens
    /// SQLite read the file and rejected the key.
    case rejected
    case missing
    /// Busy, I/O or anything else: says nothing about the key.
    case failed
  }

  static func readability(of directory: URL, with key: String) -> Readability {
    let file = databaseFile(in: directory)
    guard FileManager.default.fileExists(atPath: file.path) else { return .missing }
    var configuration = AppDatabase.makeConfiguration(passphrase: key)
    configuration.readonly = true
    do {
      let queue = try DatabaseQueue(path: file.path, configuration: configuration)
      defer { try? queue.close() }
      _ = try queue.read { try Int.fetchOne($0, sql: "SELECT count(*) FROM sqlite_master") }
      return .opens
    } catch let error as DatabaseError where error.resultCode == .SQLITE_NOTADB {
      return .rejected
    } catch {
      return .failed
    }
  }

  /// Renamed folders, newest first.
  static func copies(of directory: URL) -> [URL] {
    let parent = directory.deletingLastPathComponent()
    let prefix = copyPrefix(for: directory)
    let names = (try? FileManager.default.contentsOfDirectory(atPath: parent.path)) ?? []
    return names
      .compactMap { name -> (URL, Int)? in
        guard name.hasPrefix(prefix), let stamp = Int(name.dropFirst(prefix.count)) else { return nil }
        return (parent.appendingPathComponent(name, isDirectory: true), stamp)
      }
      .sorted { $0.1 > $1.1 }
      .map(\.0)
  }

  private static func databaseFile(in directory: URL) -> URL {
    directory.appendingPathComponent("db.sqlite")
  }

  private static func setExcludedFromBackup(_ excluded: Bool, on url: inout URL) {
    var values = URLResourceValues()
    values.isExcludedFromBackup = excluded
    try? url.setResourceValues(values)
  }

  private static func copyPrefix(for directory: URL) -> String {
    "\(directory.lastPathComponent)-unreadable-"
  }

  static func copyURL(for directory: URL, at date: Date) -> URL {
    directory.deletingLastPathComponent()
      .appendingPathComponent("\(copyPrefix(for: directory))\(Int(date.timeIntervalSince1970))", isDirectory: true)
  }
}

#if os(iOS)
extension LostDatabaseKeyRecovery {
  private static let reportLock = NSLock()
  private nonisolated(unsafe) static var reported: Set<String> = []

  static var live: Environment {
    Environment(
      loadKey: { DatabaseKeyStore.load() },
      createKey: { DatabaseKeyStore.createIfAbsent() },
      isLoginProvenAbsent: { Auth.isStoredLoginProvenAbsent() },
      isAccountTransitionPending: { Auth.shared.getHasPendingAccountTransition() },
      savedDeviceModel: { DatabaseDeviceModel.saved() },
      currentDeviceModel: { DatabaseDeviceModel.current() },
      report: { report($0, level: $1) }
    )
  }

  @MainActor
  static func currentAppState() -> AppState {
    AppState(
      isActive: UIApplication.shared.applicationState == .active,
      isProtectedDataAvailable: UIApplication.shared.isProtectedDataAvailable
    )
  }

  private static let bothOpenDefaultsKey = "lostDatabaseKeyBothOpen"

  /// Before the database opens, with the key read the caller then opens with. Costs one directory listing when
  /// nothing was renamed.
  static func launchStepAtStart(directory: URL, key: DatabaseKeyAvailability) -> LaunchStep {
    let defaults = UserDefaults.standard
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown"
    let step = launchStep(
      directory: directory,
      key: key,
      version: version,
      remembered: defaults.string(forKey: bothOpenDefaultsKey)
    )
    if let remember = step.rememberBothOpen { defaults.set(remember, forKey: bothOpenDefaultsKey) }
    if let result = step.putBack, step.rememberBothOpen != nil || result != .bothOpen {
      log.info("Lost database key put back: \(result.rawValue)")
      report(result.rawValue, level: result == .restored ? .warning : .error)
    }
    return step
  }

  static func databaseDidOpen(directory: URL) {
    DatabaseDeviceModel.save()
    let status = Auth.shared.getStatus()
    guard status.isAuthenticated else { return }
    Task.detached(priority: .background) {
      if cleanUpAfterOpen(directory: directory, status: status, key: DatabaseKeyStore.load())?.isEmpty == false {
        report("copy_kept_readable", level: .error)
      }
    }
  }

  /// Once per launch and outcome.
  private static func report(_ outcome: String, level: SentryLevel) {
    guard SentrySDK.isEnabled, reportLock.withLock({ reported.insert(outcome).inserted }) else { return }
    // UserDefaults come back with a backup, so another model here means the app moved to a new device.
    let deviceChanged = switch DeviceModelMatch(saved: DatabaseDeviceModel.saved(), current: DatabaseDeviceModel.current()) {
      case .unknown: "unknown"
      case .same: "false"
      case .different: "true"
    }
    _ = SentrySDK.capture(message: "apple_database_key_lost") { scope in
      scope.setLevel(level)
      scope.setFingerprint(["apple_database_key_lost", outcome])
      scope.clearBreadcrumbs()
      scope.setTag(value: "apple_database_key_lost", key: "event")
      scope.setTag(value: "LostDatabaseKeyRecovery", key: "scope")
      scope.setTag(value: outcome, key: "storage.recovery")
      scope.setTag(value: deviceChanged, key: "storage.device_changed")
      scope.setTag(value: Auth.shared.getCurrentUserId() == nil ? "false" : "true", key: "storage.saved_account")
    }
  }
}
#endif
