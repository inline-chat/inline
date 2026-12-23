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
/// keychain back, so the old key could still arrive. It is deleted once a database opens while signed in,
/// which means the person has moved on. The same step removes a folder left by a crash after the rename.
enum LostDatabaseKeyRecovery {
  /// What has to be true before the old database may be moved.
  struct Evidence {
    var admission: PersistentStoreAdmission
    var keyAvailability: DatabaseKeyAvailability
    var isLoginProvenAbsent: Bool
    var isAccountTransitionPending: Bool
    var isAppActive: Bool
    var isProtectedDataAvailable: Bool
    /// The last database opened here was on this same model of iPhone. A restore onto a new phone changes the
    /// model, so on the same one an empty keychain more likely means this build reads it wrong.
    var isSameDeviceModel: Bool
  }

  enum Blocker: String, Equatable {
    case differentFailure = "different_failure"
    case keyNotProvenAbsent = "key_not_proven_absent"
    case loginNotProvenAbsent = "login_not_proven_absent"
    case accountTransition = "account_transition"
    case appInactive = "app_inactive"
    case protectedDataUnavailable = "protected_data_unavailable"
    case sameDeviceModel = "same_device_model"

    /// Passes by itself within the same launch, so it is not worth reporting.
    var isTransient: Bool {
      switch self {
        case .accountTransition, .appInactive, .protectedDataUnavailable: true
        case .differentFailure, .keyNotProvenAbsent, .loginNotProvenAbsent, .sameDeviceModel: false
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
    guard !evidence.isSameDeviceModel else { return .sameDeviceModel }
    return nil
  }

  /// The key was missing, and SQLite read the file and rejected the legacy passphrases.
  static func isMissingKeyFailure(_ admission: PersistentStoreAdmission) -> Bool {
    guard case let .terminal(failure) = admission else { return false }
    return failure.reason == .keyUnavailable && failure.sqliteCode == Int32(ResultCode.SQLITE_NOTADB.rawValue)
  }

  /// True while another attempt to open the file would use exactly the passphrases that failed.
  static func isKeyStillMissing(after admission: PersistentStoreAdmission) -> Bool {
    isMissingKeyFailure(admission) && DatabaseKeyStore.load() == .notFound && Auth.shared.getToken() == nil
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
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? copy.setResourceValues(values)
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

  /// Deletes every renamed folder the current key cannot open, and returns the ones it kept. Call only once a
  /// database has opened while signed in.
  @discardableResult
  static func removeCopies(of directory: URL, currentKey: String?) -> [URL] {
    let fileManager = FileManager.default
    let parent = directory.deletingLastPathComponent()
    let prefix = copyPrefix(for: directory)
    let names = (try? fileManager.contentsOfDirectory(atPath: parent.path)) ?? []
    var kept: [URL] = []
    for name in names where name.hasPrefix(prefix) && TimeInterval(name.dropFirst(prefix.count)) != nil {
      let copy = parent.appendingPathComponent(name)
      // A folder that could not be put back may still open with the key we have.
      guard isUnreadable(copy, with: currentKey) else {
        kept.append(copy)
        continue
      }
      do {
        try fileManager.removeItem(at: copy)
      } catch {
        log.error("Could not delete an unreadable database", error: error)
      }
    }
    return kept
  }

  /// True only when there is no database file, or SQLite read it and rejected the key. Anything else keeps it.
  static func isUnreadable(_ copy: URL, with key: String?) -> Bool {
    let file = copy.appendingPathComponent("db.sqlite")
    guard FileManager.default.fileExists(atPath: file.path) else { return true }
    guard let key else { return false }
    var configuration = AppDatabase.makeConfiguration(passphrase: key)
    configuration.readonly = true
    do {
      let queue = try DatabaseQueue(path: file.path, configuration: configuration)
      defer { try? queue.close() }
      _ = try queue.read { try Int.fetchOne($0, sql: "SELECT count(*) FROM sqlite_master") }
      return false
    } catch let error as DatabaseError where error.resultCode == .SQLITE_NOTADB {
      return true
    } catch {
      return false
    }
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

  struct AppState {
    var isActive: Bool
    var isProtectedDataAvailable: Bool

    @MainActor
    static func current() -> AppState {
      AppState(
        isActive: UIApplication.shared.applicationState == .active,
        isProtectedDataAvailable: UIApplication.shared.isProtectedDataAvailable
      )
    }
  }

  /// Runs under the promotion lock. True when the caller may create a new database.
  static func recover(admission: PersistentStoreAdmission, directory: URL, app: AppState) -> Bool {
    let blocker = Self.blocker(Evidence(
      admission: admission,
      keyAvailability: DatabaseKeyStore.load(),
      isLoginProvenAbsent: Auth.isStoredLoginProvenAbsent(),
      isAccountTransitionPending: Auth.shared.getHasPendingAccountTransition(),
      isAppActive: app.isActive,
      isProtectedDataAvailable: app.isProtectedDataAvailable,
      // Nothing saved yet means a backup from before the model was saved, so it counts as another phone.
      isSameDeviceModel: DatabaseDeviceModel.saved().map { $0 == DatabaseDeviceModel.current() } ?? false
    ))
    if let blocker {
      log.info("Lost database key recovery waits: \(blocker.rawValue)")
      if !blocker.isTransient { report(blocker.rawValue, level: .error) }
      return false
    }

    let outcome = replaceDatabase(directory: directory, createKey: { DatabaseKeyStore.createIfAbsent() })
    log.info("Lost database key recovery finished: \(outcome.rawValue)")
    report(outcome.rawValue, level: outcome == .recovered ? .warning : .error)
    return outcome == .recovered
  }

  static func databaseDidOpen(directory: URL) {
    DatabaseDeviceModel.save()
    // Signed in, and the current key opens the current database: the person has moved on from the old one.
    guard Auth.shared.getToken() != nil else { return }
    Task.detached(priority: .background) {
      var key: String?
      if case let .available(value) = DatabaseKeyStore.load() { key = value }
      if !removeCopies(of: directory, currentKey: key).isEmpty { report("copy_kept_readable", level: .error) }
    }
  }

  /// Once per launch and outcome.
  private static func report(_ outcome: String, level: SentryLevel) {
    guard SentrySDK.isEnabled, reportLock.withLock({ reported.insert(outcome).inserted }) else { return }
    // UserDefaults come back with a backup, so another model here means the app moved to a new device.
    let deviceChanged = switch DatabaseDeviceModel.saved() {
      case nil: "unknown"
      case DatabaseDeviceModel.current(): "false"
      default: "true"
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
