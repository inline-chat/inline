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
/// The old folder is renamed, never deleted on the spot, and it is put back if the keychain turns out
/// to hold a key after all.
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
    /// The old database is safe in its new folder, but could not be put back.
    case restoreFailed = "restore_failed"
    /// As `restoreFailed`, and the copy could not be marked to be kept, so it expires like any other.
    case restoreFailedUnmarked = "restore_failed_unmarked"
  }

  static let retention: TimeInterval = 14 * 24 * 60 * 60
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
        // No other device can open it either.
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
      log.error("Could not put the database back", error: error)
      // A key may exist that still opens it, so it is never removed as expired. A rename needs no free space;
      // the marker file is the fallback.
      if (try? fileManager.moveItem(at: copy, to: keptURL(for: copy))) != nil {
        return .restoreFailed
      }
      if fileManager.createFile(atPath: copy.appendingPathComponent(keepMarker).path, contents: nil) {
        return .restoreFailed
      }
      return .restoreFailedUnmarked
    }
  }

  static func removeExpiredCopies(of directory: URL, now: Date = Date()) {
    let fileManager = FileManager.default
    let parent = directory.deletingLastPathComponent()
    let prefix = copyPrefix(for: directory)
    let names = (try? fileManager.contentsOfDirectory(atPath: parent.path)) ?? []
    for name in names where name.hasPrefix(prefix) {
      guard let movedAt = TimeInterval(name.dropFirst(prefix.count)),
            now.timeIntervalSince1970 - movedAt > retention,
            !fileManager.fileExists(atPath: parent.appendingPathComponent(name).appendingPathComponent(keepMarker).path)
      else { continue }
      do {
        try fileManager.removeItem(at: parent.appendingPathComponent(name))
      } catch {
        log.error("Could not remove an expired unreadable database", error: error)
      }
    }
  }

  static let keepMarker = "keep-not-expired"

  /// A name the expiry never matches, because it does not end in a time.
  static func keptURL(for copy: URL) -> URL {
    copy.deletingLastPathComponent().appendingPathComponent("\(copy.lastPathComponent)-kept", isDirectory: true)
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
    Task.detached(priority: .background) { removeExpiredCopies(of: directory) }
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
