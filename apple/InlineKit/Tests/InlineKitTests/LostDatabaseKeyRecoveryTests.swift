import Foundation
import GRDB
import Security
import Testing

@testable import Auth
@testable import InlineKit

@Suite("Lost database key recovery")
struct LostDatabaseKeyRecoveryTests {
  private static let notADatabase = Int32(ResultCode.SQLITE_NOTADB.rawValue)

  private static func admission(
    _ reason: PersistentStoreOpenFailureReason = .keyUnavailable,
    _ disposition: PersistentStoreOpenFailure.Disposition = .terminal,
    sqliteCode: Int32? = notADatabase
  ) -> PersistentStoreAdmission {
    let failure = PersistentStoreOpenFailure(
      reason: reason, disposition: disposition, sqliteCode: sqliteCode, sqliteExtendedCode: sqliteCode
    )
    return disposition == .terminal ? .terminal(failure) : .retryable(failure)
  }

  private static func evidence(
    _ change: (inout LostDatabaseKeyRecovery.Evidence) -> Void = { _ in }
  ) -> LostDatabaseKeyRecovery.Evidence {
    var evidence = LostDatabaseKeyRecovery.Evidence(
      admission: admission(),
      keyAvailability: .notFound,
      isLoginProvenAbsent: true,
      isAccountTransitionPending: false,
      isAppActive: true,
      isProtectedDataAvailable: true,
      deviceModel: .different
    )
    change(&evidence)
    return evidence
  }

  // MARK: - Decision

  @Test("recovers only when every condition holds")
  func everyConditionIsRequired() {
    typealias Recovery = LostDatabaseKeyRecovery
    #expect(Recovery.blocker(Self.evidence()) == nil)

    for availability in [DatabaseKeyAvailability.locked, .error(status: -50), .available(key: "key")] {
      #expect(Recovery.blocker(Self.evidence { $0.keyAvailability = availability }) == .keyNotProvenAbsent)
    }
    #expect(Recovery.blocker(Self.evidence { $0.isLoginProvenAbsent = false }) == .loginNotProvenAbsent)
    #expect(Recovery.blocker(Self.evidence { $0.isAccountTransitionPending = true }) == .accountTransition)
    #expect(Recovery.blocker(Self.evidence { $0.isAppActive = false }) == .appInactive)
    #expect(
      Recovery.blocker(Self.evidence { $0.isProtectedDataAvailable = false }) == .protectedDataUnavailable
    )
    #expect(Recovery.blocker(Self.evidence { $0.deviceModel = .same }) == .sameDeviceModel)
    #expect(Recovery.blocker(Self.evidence { $0.deviceModel = .same })?.isTransient == false)
    // The first launch after the update has nothing saved yet: no telling, so no starting over.
    #expect(Recovery.blocker(Self.evidence { $0.deviceModel = .unknown }) == .noSavedDeviceModel)
    #expect(Recovery.blocker(Self.evidence { $0.deviceModel = .unknown })?.isTransient == false)

    #expect(Recovery.DeviceModelMatch(saved: nil, current: "iPhone17,1") == .unknown)
    #expect(Recovery.DeviceModelMatch(saved: "iPhone17,1", current: "iPhone17,1") == .same)
    #expect(Recovery.DeviceModelMatch(saved: "iPhone15,2", current: "iPhone17,1") == .different)
  }

  @Test("leaves the file alone for any failure other than a missing key and a rejected passphrase")
  func otherFailuresNeverRecover() {
    let others: [PersistentStoreAdmission] = [
      .ready,
      Self.admission(.keychainLocked, .retryable),
      Self.admission(.databaseUnreadable),
      Self.admission(.keyUnavailable, sqliteCode: nil),
      Self.admission(.keyUnavailable, sqliteCode: Int32(ResultCode.SQLITE_BUSY.rawValue)),
      Self.admission(.keyUnavailable, sqliteCode: Int32(ResultCode.SQLITE_FULL.rawValue)),
      Self.admission(.keyUnavailable, sqliteCode: Int32(ResultCode.SQLITE_IOERR.rawValue)),
      Self.admission(.keyUnavailable, sqliteCode: Int32(ResultCode.SQLITE_CANTOPEN.rawValue)),
    ]
    for admission in others {
      #expect(LostDatabaseKeyRecovery.blocker(Self.evidence { $0.admission = admission }) == .differentFailure)
    }
  }

  @Test("a missing key keeps what SQLite said about the file")
  func missingKeyKeepsTheSQLiteCode() {
    let failure = AppDatabase.persistentOpenFailure(
      afterExhaustingCandidatesWith: .notFound,
      lastError: DatabaseError(resultCode: .SQLITE_NOTADB)
    )
    #expect(LostDatabaseKeyRecovery.isMissingKeyFailure(.terminal(failure)))

    let busy = AppDatabase.persistentOpenFailure(
      afterExhaustingCandidatesWith: .notFound,
      lastError: DatabaseError(resultCode: .SQLITE_BUSY)
    )
    #expect(!LostDatabaseKeyRecovery.isMissingKeyFailure(.terminal(busy)))
  }

  // MARK: - Keychain

  private final class Keychain: KeychainClient, @unchecked Sendable {
    private let statuses: [String: OSStatus]
    private(set) var lastResultCode: OSStatus = errSecSuccess

    init(_ statuses: [String: OSStatus] = [:]) { self.statuses = statuses }

    func getData(_ key: String) -> Data? {
      lastResultCode = statuses[key] ?? errSecItemNotFound
      return lastResultCode == errSecSuccess ? Data("stored".utf8) : nil
    }

    func set(_: String, forKey _: String, withAccess _: KeychainAccess?) -> Bool { false }
    func set(_: Data, forKey _: String, withAccess _: KeychainAccess?) -> Bool { false }
    func delete(_: String) -> Bool { false }
  }

  @Test("the login is proven absent only when every item is reported as not found")
  func loginAbsenceNeedsProof() {
    #expect(AuthStore.isStoredAuthorityProvenAbsent(primary: Keychain(), fallback: nil))

    let items = ["token", "credentials_v2", "inline_protocol_credentials_v1", "legacy_v3_upgrade_v1"]
    for item in items {
      for status in [errSecSuccess, errSecInteractionNotAllowed, errSecNotAvailable, errSecMissingEntitlement] {
        #expect(
          !AuthStore.isStoredAuthorityProvenAbsent(primary: Keychain([item: status]), fallback: nil),
          "\(item) with status \(status)"
        )
      }
    }
  }

  @Test("creating a key never replaces one that is already there")
  func createIfAbsentKeepsAnExistingKey() {
    let namespace = UUID().uuidString
    defer { DatabaseKeyStore.delete(mocked: true, namespace: namespace) }

    #expect(DatabaseKeyStore.createIfAbsent(mocked: true, namespace: namespace) == .created)
    let first = DatabaseKeyStore.load(mocked: true, namespace: namespace)
    #expect(DatabaseKeyStore.createIfAbsent(mocked: true, namespace: namespace) == .alreadyExists)
    #expect(DatabaseKeyStore.load(mocked: true, namespace: namespace) == first)

    #expect(DatabaseKeyStore.creation(for: errSecDuplicateItem) == .alreadyExists)
    #expect(DatabaseKeyStore.creation(for: errSecInteractionNotAllowed) == .locked)
    #expect(DatabaseKeyStore.creation(for: errSecMissingEntitlement) == .error(status: errSecMissingEntitlement))
  }

  // MARK: - Files

  private struct Fixture {
    let root: URL
    let directory: URL

    init() throws {
      root = FileManager.default.temporaryDirectory
        .appendingPathComponent("inline-lost-key-\(UUID().uuidString)", isDirectory: true)
      directory = root.appendingPathComponent("Database", isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let pool = try DatabasePool(
        path: directory.appendingPathComponent("db.sqlite").path,
        configuration: AppDatabase.makeConfiguration(passphrase: "old-key")
      )
      try pool.write { db in
        try db.execute(sql: "CREATE TABLE note (text TEXT)")
        try db.execute(sql: "INSERT INTO note VALUES ('kept')")
      }
      try pool.close()
      // Anything beside the main file has to travel with it.
      try Data("sidecar".utf8).write(to: directory.appendingPathComponent("db.sqlite-sidecar"))
    }

    func note(in directory: URL) throws -> String? {
      let queue = try DatabaseQueue(
        path: directory.appendingPathComponent("db.sqlite").path,
        configuration: AppDatabase.makeConfiguration(passphrase: "old-key")
      )
      defer { try? queue.close() }
      return try queue.read { try String.fetchOne($0, sql: "SELECT text FROM note") }
    }

    func names() throws -> [String] {
      try FileManager.default.contentsOfDirectory(atPath: root.path).sorted()
    }

    func remove() { try? FileManager.default.removeItem(at: root) }
  }

  @Test("recovery keeps the old database openable and makes room for a new one")
  func recoveryMovesTheWholeFolder() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let copy = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)

    let outcome = LostDatabaseKeyRecovery.replaceDatabase(directory: fixture.directory, now: now) {
      // The old database is already out of the way when the key is created.
      #expect(!FileManager.default.fileExists(atPath: fixture.directory.path))
      return .created
    }

    #expect(outcome == .recovered)
    #expect(try fixture.names() == [copy.lastPathComponent])
    #expect(try fixture.note(in: copy) == "kept")
    #expect(FileManager.default.fileExists(atPath: copy.appendingPathComponent("db.sqlite-sidecar").path))
    #expect(try copy.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)

    try FileManager.default.createDirectory(at: fixture.directory, withIntermediateDirectories: true)
    let path = fixture.directory.appendingPathComponent("db.sqlite").path
    let fresh = try AppDatabase(path: path, passphrase: "new-key")
    #expect(fresh.isPersistent)
    try fresh.closePersistentStorage()
  }

  /// Runs once a database opens while signed in. It also finishes a recovery that stopped after the rename.
  @Test("removes every renamed folder and nothing else")
  func removesRenamedFolders() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let recovered = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    // A crash between the rename and the new key leaves the same kind of folder.
    let interrupted = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now + 60)
    let unrelated = ["Database-unreadable-notes", "Database_work", "Photos"]
    for url in [recovered, interrupted] + unrelated.map({ fixture.root.appendingPathComponent($0) }) {
      try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }

    #expect(LostDatabaseKeyRecovery.removeCopies(of: fixture.directory, currentKey: "new-key") == [])

    #expect(try fixture.names() == (["Database"] + unrelated).sorted())
    #expect(try fixture.note(in: fixture.directory) == "kept")
  }

  @Test("a renamed folder is deleted only when the current key is rejected")
  func keepsAFolderTheCurrentKeyOpens() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let copy = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    // As if the keychain refused because the key exists, and the rename back then failed.
    try FileManager.default.moveItem(at: fixture.directory, to: copy)

    // No key to try, or the key that opens it: kept.
    #expect(LostDatabaseKeyRecovery.removeCopies(of: fixture.directory, currentKey: nil).map(\.lastPathComponent) == [copy.lastPathComponent])
    #expect(LostDatabaseKeyRecovery.removeCopies(of: fixture.directory, currentKey: "old-key").map(\.lastPathComponent) == [copy.lastPathComponent])
    #expect(try fixture.note(in: copy) == "kept")

    // A key it rejects: deleted.
    #expect(LostDatabaseKeyRecovery.removeCopies(of: fixture.directory, currentKey: "new-key") == [])
    #expect(try fixture.names() == [])
  }

  @Test("a refused key puts the old database back", arguments: [
    (DatabaseKeyCreation.alreadyExists, LostDatabaseKeyRecovery.Outcome.keyAlreadyExists),
    (.locked, .keychainLocked),
    (.error(status: -34018), .keychainFailed),
  ])
  func refusedKeyRestoresTheDatabase(
    creation: DatabaseKeyCreation, expected: LostDatabaseKeyRecovery.Outcome
  ) throws {
    let fixture = try Fixture()
    defer { fixture.remove() }

    #expect(LostDatabaseKeyRecovery.replaceDatabase(directory: fixture.directory) { creation } == expected)
    #expect(try fixture.names() == ["Database"])
    #expect(try fixture.note(in: fixture.directory) == "kept")
    #expect(FileManager.default.fileExists(atPath: fixture.directory.appendingPathComponent("db.sqlite-sidecar").path))
  }

  @Test("no key is created when the old database cannot be moved")
  func failedMoveCreatesNoKey() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let copy = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    try FileManager.default.createDirectory(at: copy, withIntermediateDirectories: true)

    let outcome = LostDatabaseKeyRecovery.replaceDatabase(directory: fixture.directory, now: now) {
      Issue.record("A key was created beside the old database")
      return .created
    }
    #expect(outcome == .moveFailed)
    #expect(try fixture.note(in: fixture.directory) == "kept")
  }

  @Test("a database that could not be put back is left in its renamed folder")
  func unrestoredDatabaseIsLeftAlone() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let copy = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)

    let outcome = LostDatabaseKeyRecovery.replaceDatabase(directory: fixture.directory, now: now) {
      // Something takes the original place, so the old database cannot move back.
      try? FileManager.default.createDirectory(at: fixture.directory, withIntermediateDirectories: true)
      return .alreadyExists
    }
    #expect(outcome == .restoreFailed)
    #expect(try fixture.names() == ["Database", copy.lastPathComponent])
    #expect(try fixture.note(in: copy) == "kept")
  }

  // MARK: - Cases that must never delete

  /// Every case where the key may still exist.
  enum KeyMayExist: String, CaseIterable, Sendable {
    case keyReadFailed = "a key that cannot be read for a moment"
    case keychainLockedAfterRestart = "a phone locked since restart"
    case protectedDataUnavailable = "protected data not available yet"
    case sameIPhoneEmptyKeychain = "the same iPhone with an empty keychain"
    case firstLaunchAfterUpdate = "the first launch after the update, before any model was saved"

    func apply(to evidence: inout LostDatabaseKeyRecovery.Evidence) {
      switch self {
        case .keyReadFailed: evidence.keyAvailability = .error(status: -25308)
        case .keychainLockedAfterRestart:
          evidence.keyAvailability = .locked
          evidence.isProtectedDataAvailable = false
        case .protectedDataUnavailable: evidence.isProtectedDataAvailable = false
        case .sameIPhoneEmptyKeychain: evidence.deviceModel = .same
        case .firstLaunchAfterUpdate: evidence.deviceModel = .unknown
      }
    }

    var blocker: LostDatabaseKeyRecovery.Blocker {
      switch self {
        case .keyReadFailed, .keychainLockedAfterRestart: .keyNotProvenAbsent
        case .protectedDataUnavailable: .protectedDataUnavailable
        case .sameIPhoneEmptyKeychain: .sameDeviceModel
        case .firstLaunchAfterUpdate: .noSavedDeviceModel
      }
    }

    /// What the keychain says if the gates were ever wrong and a new key were added anyway.
    var keychainAnswer: DatabaseKeyCreation {
      switch self {
        case .keyReadFailed: .error(status: -25308)
        case .keychainLockedAfterRestart, .protectedDataUnavailable: .locked
        case .sameIPhoneEmptyKeychain, .firstLaunchAfterUpdate: .alreadyExists
      }
    }
  }

  @Test("never deletes while the key may still exist", arguments: KeyMayExist.allCases)
  func keyThatMayExistNeverDeletes(_ situation: KeyMayExist) throws {
    #expect(LostDatabaseKeyRecovery.blocker(Self.evidence { situation.apply(to: &$0) }) == situation.blocker)

    // Through recover() itself, with the system answering as in that situation.
    let fixture = try Fixture()
    defer { fixture.remove() }
    let keychain = FakeKeychain(stored: "old-key", readMisses: true)
    let reports = Reports()
    var environment = Self.environment(keychain, reports)
    var app = Self.activeApp
    switch situation {
      case .keyReadFailed: environment.loadKey = { .error(status: -25308) }
      case .keychainLockedAfterRestart:
        environment.loadKey = { .locked }
        app.isProtectedDataAvailable = false
      case .protectedDataUnavailable: app.isProtectedDataAvailable = false
      case .sameIPhoneEmptyKeychain: environment.savedDeviceModel = { "iPhone17,1" }
      case .firstLaunchAfterUpdate: environment.savedDeviceModel = { nil }
    }
    environment.createKey = {
      Issue.record("A key was created while the old one may exist")
      return situation.keychainAnswer
    }

    #expect(!LostDatabaseKeyRecovery.recover(
      admission: Self.admission(), directory: fixture.directory, app: app, environment: environment
    ))
    #expect(try fixture.names() == ["Database"])
    #expect(try fixture.note(in: fixture.directory) == "kept")
    #expect(keychain.stored == "old-key")
    let reported = situation.blocker.isTransient ? [] : [situation.blocker.rawValue]
    #expect(reports.outcomes == reported)
  }

  // MARK: - Real path

  /// The keychain as recovery sees it: what is stored, and whether reads miss it.
  private final class FakeKeychain: @unchecked Sendable {
    var stored: String?
    var readMisses: Bool

    init(stored: String? = nil, readMisses: Bool = false) {
      self.stored = stored
      self.readMisses = readMisses
    }

    var load: DatabaseKeyAvailability {
      guard !readMisses, let stored else { return .notFound }
      return .available(key: stored)
    }

    func createIfAbsent() -> DatabaseKeyCreation {
      guard stored == nil else { return .alreadyExists }
      stored = "new-key"
      return .created
    }

    /// The first-launch path, add-only as in `DatabaseKeyStore.getOrCreate`.
    func getOrCreate() -> DatabaseKeyAvailability {
      guard load == .notFound else { return load }
      let status = stored == nil ? errSecSuccess : errSecDuplicateItem
      if stored == nil { stored = "new-key" }
      return DatabaseKeyStore.availability(afterAdding: "new-key", status: status, reload: { self.load })
        ?? .error(status: -1)
    }
  }

  private final class Reports: @unchecked Sendable {
    var outcomes: [String] = []
  }

  private static let activeApp = LostDatabaseKeyRecovery.AppState(isActive: true, isProtectedDataAvailable: true)

  /// A restore onto a newer iPhone, signed out, with nothing else going on.
  private static func environment(_ keychain: FakeKeychain, _ reports: Reports) -> LostDatabaseKeyRecovery.Environment {
    LostDatabaseKeyRecovery.Environment(
      loadKey: { keychain.load },
      createKey: { keychain.createIfAbsent() },
      isLoginProvenAbsent: { true },
      isAccountTransitionPending: { false },
      savedDeviceModel: { "iPhone15,2" },
      currentDeviceModel: { "iPhone17,1" },
      report: { outcome, _ in reports.outcomes.append(outcome) }
    )
  }

  /// A new database as the app makes one, with every table.
  private static func makeDatabase(in directory: URL, key: String) throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try AppDatabase(path: directory.appendingPathComponent("db.sqlite").path, passphrase: key).closePersistentStorage()
  }

  @Test("signing in by email or phone, which has no token, clears the renamed folders")
  func cleanupRunsForEverySignIn() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let copy = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: Date(timeIntervalSince1970: 1_800_000_000))
    try FileManager.default.copyItem(at: fixture.directory, to: copy)
    let emailSignIn = AuthStatus.authenticatedV3(userId: 7)
    #expect(emailSignIn.token == nil)

    for signedOut in [AuthStatus.unauthenticated, .hydrating, .locked(userIdHint: 7), .reauthRequired(userIdHint: 7), .loggingOut(userIdHint: 7)] {
      #expect(LostDatabaseKeyRecovery.cleanUpAfterOpen(
        directory: fixture.directory, status: signedOut, key: .available(key: "new-key")
      ) == nil)
    }
    #expect(try fixture.names() == ["Database", copy.lastPathComponent])

    #expect(LostDatabaseKeyRecovery.cleanUpAfterOpen(
      directory: fixture.directory, status: emailSignIn, key: .available(key: "new-key")
    ) == [])
    #expect(try fixture.names() == ["Database"])
  }

  @Test("creating a key on first launch never replaces one the read missed")
  func firstLaunchKeyNeverReplacesOne() {
    typealias Store = DatabaseKeyStore
    #expect(Store.availability(afterAdding: "new", status: errSecSuccess) { .notFound } == .available(key: "new"))
    // Already there: use it when it reads now, otherwise fail and leave it.
    #expect(Store.availability(afterAdding: "new", status: errSecDuplicateItem) { .available(key: "old") }
      == .available(key: "old"))
    #expect(Store.availability(afterAdding: "new", status: errSecDuplicateItem) { .notFound }
      == .error(status: errSecDuplicateItem))
    #expect(Store.availability(afterAdding: "new", status: errSecDuplicateItem) { .locked } == .locked)
    // Anything else goes on to the existing locked and fallback handling.
    #expect(Store.availability(afterAdding: "new", status: errSecInteractionNotAllowed) { .notFound } == nil)
  }

  /// Move aside, killed before the key is created, relaunch, key comes back, email sign-in.
  @Test("a recovery killed before the new key keeps the old key and gets its database back")
  func killedRecoveryComesBack() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    // The keychain holds the old key but reads it as missing.
    let keychain = FakeKeychain(stored: "old-key", readMisses: true)

    // replaceDatabase's first step, then the process is killed.
    try FileManager.default.moveItem(at: fixture.directory, to: LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now))

    // Relaunch: nothing to put back without a key, and the first-launch key cannot replace the old one.
    try FileManager.default.createDirectory(at: fixture.directory, withIntermediateDirectories: true)
    #expect(LostDatabaseKeyRecovery.putBack(directory: fixture.directory, key: keychain.load, now: now + 60) == nil)
    #expect(keychain.getOrCreate() == .error(status: errSecDuplicateItem))
    #expect(keychain.stored == "old-key")

    // The key reads again on a later launch.
    keychain.readMisses = false
    #expect(LostDatabaseKeyRecovery.putBack(directory: fixture.directory, key: keychain.load, now: now + 120) == .restored)
    #expect(try fixture.note(in: fixture.directory) == "kept")

    // Email sign-in afterwards: the empty folder left by the relaunch goes, the database stays.
    #expect(LostDatabaseKeyRecovery.cleanUpAfterOpen(
      directory: fixture.directory, status: .authenticatedV3(userId: 7), key: keychain.load
    ) == [])
    #expect(try fixture.names() == ["Database"])
    #expect(try fixture.note(in: fixture.directory) == "kept")
  }

  /// Restore onto a new phone, recovery, a new database, then the restore brings the old key after all.
  @Test("an old key that arrives late puts its database back in place")
  func lateKeyPutsTheDatabaseBack() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let keychain = FakeKeychain()
    let reports = Reports()

    #expect(LostDatabaseKeyRecovery.recover(
      admission: Self.admission(),
      directory: fixture.directory,
      app: Self.activeApp,
      environment: Self.environment(keychain, reports),
      now: now
    ))
    #expect(reports.outcomes == ["recovered"])
    #expect(keychain.stored == "new-key")
    let moved = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    #expect(try fixture.names() == [moved.lastPathComponent])

    // The app makes a new database. Nobody has signed in yet, so the old folder stays.
    try Self.makeDatabase(in: fixture.directory, key: "new-key")
    #expect(LostDatabaseKeyRecovery.cleanUpAfterOpen(
      directory: fixture.directory, status: .unauthenticated, key: keychain.load
    ) == nil)

    // The restore brings the old key back over the new one. The next launch is killed between the two moves of
    // the swap: the new database is aside, the old one not yet in place.
    keychain.stored = "old-key"
    let replaced = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now + 60)
    try FileManager.default.moveItem(at: fixture.directory, to: replaced)

    // The launch after that finds no database in place and finishes the swap. The app had made the folder again.
    try FileManager.default.createDirectory(at: fixture.directory, withIntermediateDirectories: true)
    #expect(LostDatabaseKeyRecovery.putBack(directory: fixture.directory, key: keychain.load, now: now + 120) == .restored)
    #expect(try fixture.note(in: fixture.directory) == "kept")
    let emptyFolder = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now + 120)
    #expect(try fixture.names() == ["Database", replaced.lastPathComponent, emptyFolder.lastPathComponent])
    #expect(try fixture.directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == false)
    // Nothing left to do on the launch after.
    #expect(LostDatabaseKeyRecovery.putBack(directory: fixture.directory, key: keychain.load, now: now + 180) == nil)

    // Email sign-in: what no key opens is deleted, the old database stays.
    #expect(LostDatabaseKeyRecovery.cleanUpAfterOpen(
      directory: fixture.directory, status: .authenticatedV3(userId: 7), key: keychain.load
    ) == [])
    #expect(try fixture.names() == ["Database"])
    #expect(try fixture.note(in: fixture.directory) == "kept")
  }

  @Test("when the key opens the database in place too, nothing moves and nothing is deleted")
  func putBackLeavesTwoThatOpen() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let moved = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    try FileManager.default.moveItem(at: fixture.directory, to: moved)
    try Self.makeDatabase(in: fixture.directory, key: "old-key")

    #expect(LostDatabaseKeyRecovery.putBack(directory: fixture.directory, key: .available(key: "old-key"), now: now + 60)
      == .bothOpen)
    #expect(try fixture.names() == ["Database", moved.lastPathComponent])
    #expect(try fixture.note(in: moved) == "kept")
    #expect(LostDatabaseKeyRecovery.readability(of: fixture.directory, with: "old-key") == .opens)
    // Cleanup keeps it too, since the key opens it.
    #expect(LostDatabaseKeyRecovery.cleanUpAfterOpen(
      directory: fixture.directory, status: .authenticatedV3(userId: 7), key: .available(key: "old-key")
    )?.map(\.lastPathComponent) == [moved.lastPathComponent])
  }

  @Test("nothing moves without a key that opens a renamed folder")
  func putBackNeedsAKeyThatOpens() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let moved = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: Date(timeIntervalSince1970: 1_800_000_000))
    #expect(LostDatabaseKeyRecovery.putBack(directory: fixture.directory, key: .available(key: "old-key")) == nil)

    try FileManager.default.moveItem(at: fixture.directory, to: moved)
    try Self.makeDatabase(in: fixture.directory, key: "new-key")
    for key in [DatabaseKeyAvailability.available(key: "other-key"), .notFound, .locked, .error(status: -25308)] {
      #expect(LostDatabaseKeyRecovery.putBack(directory: fixture.directory, key: key) == nil)
    }
    #expect(try fixture.names() == ["Database", moved.lastPathComponent])
    #expect(try fixture.note(in: moved) == "kept")
  }

  // MARK: - Launch step

  @Test("without a key, a renamed folder allows a database only under a key the launch adds itself")
  func launchWithoutKeyCreatesNothing() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    // Killed between the two moves of a put-back: the rejected database went aside, the old one did not come back.
    let old = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    try FileManager.default.moveItem(at: fixture.directory, to: old)
    try Self.makeDatabase(in: LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now + 60), key: "new-key")

    let expected: [(DatabaseKeyAvailability, LostDatabaseKeyRecovery.NewDatabase)] = [
      (.notFound, .onlyUnderAddedKey), (.locked, .refused), (.error(status: -25308), .refused),
    ]
    for (key, newDatabase) in expected {
      let step = LostDatabaseKeyRecovery.launchStep(directory: fixture.directory, key: key, version: "1", remembered: nil)
      #expect(step == .init(putBack: nil, newDatabase: newDatabase))
    }
    #expect(!FileManager.default.fileExists(atPath: fixture.directory.path))

    // The next launch reads the key and finishes the put-back.
    let step = LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "old-key"), version: "1", remembered: nil, now: now + 120
    )
    #expect(step == .init(putBack: .restored, newDatabase: .allowed))
    #expect(try fixture.note(in: fixture.directory) == "kept")
  }

  @Test("with nothing renamed, or nothing a found key opens, a new database may be created")
  func launchMayCreateWhenNothingCouldOpen() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    #expect(LostDatabaseKeyRecovery.launchStep(directory: fixture.directory, key: .notFound, version: "1", remembered: nil)
      == .init(putBack: nil, newDatabase: .allowed))

    try FileManager.default.moveItem(
      at: fixture.directory,
      to: LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: Date(timeIntervalSince1970: 1_800_000_000))
    )
    // Recovery's normal state: the old key is gone and a new one is in the keychain.
    #expect(LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "new-key"), version: "1", remembered: nil
    ) == .init(putBack: nil, newDatabase: .allowed))
  }

  @Test("a renamed folder that fails to open for another reason refuses a new database")
  func copyThatFailsOtherwiseRefuses() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    try FileManager.default.moveItem(at: fixture.directory, to: LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now))
    // A folder where the file should be: SQLite cannot open it, which says nothing about the key.
    let odd = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now + 60)
    try FileManager.default.createDirectory(at: odd.appendingPathComponent("db.sqlite"), withIntermediateDirectories: true)
    #expect(LostDatabaseKeyRecovery.readability(of: odd, with: "new-key") == .failed)

    #expect(LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "new-key"), version: "1", remembered: nil
    ) == .init(putBack: nil, newDatabase: .refused))
    try FileManager.default.removeItem(at: odd)
    #expect(LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "new-key"), version: "1", remembered: nil
    ) == .init(putBack: nil, newDatabase: .allowed))
  }

  @Test("a rejected database in place is swapped for the renamed one the key opens")
  func rejectedDatabaseIsSwappedOut() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let old = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    try FileManager.default.moveItem(at: fixture.directory, to: old)
    try Self.makeDatabase(in: fixture.directory, key: "new-key")

    let step = LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "old-key"), version: "1", remembered: nil, now: now + 60
    )
    #expect(step == .init(putBack: .restored, newDatabase: .allowed))
    let aside = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now + 60)
    #expect(try fixture.names() == ["Database", aside.lastPathComponent])
    #expect(try fixture.note(in: fixture.directory) == "kept")
    #expect(LostDatabaseKeyRecovery.readability(of: aside, with: "new-key") == .opens)
  }

  @Test("a second move that fails puts the database in place back and creates nothing")
  func failedSecondMoveRestoresThePlace() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let old = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    try FileManager.default.moveItem(at: fixture.directory, to: old)
    try Self.makeDatabase(in: fixture.directory, key: "new-key")

    var moves = 0
    let step = LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "old-key"), version: "1", remembered: nil, now: now + 60
    ) { from, to in
      moves += 1
      if moves == 2 { throw CocoaError(.fileWriteOutOfSpace) }
      try FileManager.default.moveItem(at: from, to: to)
    }
    #expect(step == .init(putBack: .failed, newDatabase: .refused))
    #expect(moves == 3)
    #expect(try fixture.names() == ["Database", old.lastPathComponent])
    #expect(LostDatabaseKeyRecovery.readability(of: fixture.directory, with: "new-key") == .opens)
    #expect(try fixture.note(in: old) == "kept")
  }

  @Test("leftover WAL files without a database go aside, and the restored database is whole")
  func leftoverWalFilesMoveAside() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let old = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now)
    try FileManager.default.moveItem(at: fixture.directory, to: old)
    try FileManager.default.createDirectory(at: fixture.directory, withIntermediateDirectories: true)
    try Data("stray".utf8).write(to: fixture.directory.appendingPathComponent("db.sqlite-wal"))
    try Data("stray".utf8).write(to: fixture.directory.appendingPathComponent("db.sqlite-shm"))

    let step = LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "old-key"), version: "1", remembered: nil, now: now + 60
    )
    #expect(step == .init(putBack: .restored, newDatabase: .allowed))
    let aside = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: now + 60)
    #expect(try FileManager.default.contentsOfDirectory(atPath: aside.path).sorted() == ["db.sqlite-shm", "db.sqlite-wal"])
    #expect(try fixture.note(in: fixture.directory) == "kept")
    #expect(FileManager.default.fileExists(atPath: fixture.directory.appendingPathComponent("db.sqlite-sidecar").path))
  }

  @Test("both open is checked once per app version")
  func bothOpenIsRememberedPerVersion() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let moved = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: Date(timeIntervalSince1970: 1_800_000_000))
    try FileManager.default.moveItem(at: fixture.directory, to: moved)
    try Self.makeDatabase(in: fixture.directory, key: "old-key")

    let first = LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "old-key"), version: "100", remembered: nil
    )
    #expect(first.putBack == .bothOpen)
    let remembered = try #require(first.rememberBothOpen)

    // A key that opens nothing shows whether anything was opened: remembered, it is not even tried.
    let wrong = DatabaseKeyAvailability.available(key: "other-key")
    #expect(LostDatabaseKeyRecovery.launchStep(directory: fixture.directory, key: wrong, version: "100", remembered: remembered)
      == .init(putBack: .bothOpen, newDatabase: .allowed))
    #expect(LostDatabaseKeyRecovery.launchStep(directory: fixture.directory, key: wrong, version: "101", remembered: remembered)
      == .init(putBack: nil, newDatabase: .allowed))
    // Without the database in place it always checks, so a renamed folder can come back.
    try FileManager.default.removeItem(at: fixture.directory)
    #expect(LostDatabaseKeyRecovery.launchStep(
      directory: fixture.directory, key: .available(key: "old-key"), version: "100", remembered: remembered
    ).putBack == .restored)
  }

  @Test("signing out removes every renamed folder, even one that opens")
  func signOutRemovesRenamedFolders() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let moved = LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: Date(timeIntervalSince1970: 1_800_000_000))
    try FileManager.default.moveItem(at: fixture.directory, to: moved)
    try Self.makeDatabase(in: fixture.directory, key: "old-key")
    try Self.makeDatabase(in: LostDatabaseKeyRecovery.copyURL(for: fixture.directory, at: Date(timeIntervalSince1970: 1_800_000_060)), key: "new-key")

    LostDatabaseKeyRecovery.removeAllCopies(of: fixture.directory)
    #expect(try fixture.names() == ["Database"])
    #expect(LostDatabaseKeyRecovery.readability(of: fixture.directory, with: "old-key") == .opens)
  }
}
