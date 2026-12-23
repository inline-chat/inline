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
      isSameDeviceModel: false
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
    #expect(Recovery.blocker(Self.evidence { $0.isSameDeviceModel = true }) == .sameDeviceModel)
    #expect(Recovery.blocker(Self.evidence { $0.isSameDeviceModel = true })?.isTransient == false)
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

    func apply(to evidence: inout LostDatabaseKeyRecovery.Evidence) {
      switch self {
        case .keyReadFailed: evidence.keyAvailability = .error(status: -25308)
        case .keychainLockedAfterRestart:
          evidence.keyAvailability = .locked
          evidence.isProtectedDataAvailable = false
        case .protectedDataUnavailable: evidence.isProtectedDataAvailable = false
        case .sameIPhoneEmptyKeychain: evidence.isSameDeviceModel = true
      }
    }

    var blocker: LostDatabaseKeyRecovery.Blocker {
      switch self {
        case .keyReadFailed, .keychainLockedAfterRestart: .keyNotProvenAbsent
        case .protectedDataUnavailable: .protectedDataUnavailable
        case .sameIPhoneEmptyKeychain: .sameDeviceModel
      }
    }

    /// What the keychain says if the gates were ever wrong and a new key were added anyway.
    var keychainAnswer: DatabaseKeyCreation {
      switch self {
        case .keyReadFailed: .error(status: -25308)
        case .keychainLockedAfterRestart, .protectedDataUnavailable: .locked
        case .sameIPhoneEmptyKeychain: .alreadyExists
      }
    }
  }

  @Test("never deletes while the key may still exist", arguments: KeyMayExist.allCases)
  func keyThatMayExistNeverDeletes(_ situation: KeyMayExist) throws {
    #expect(LostDatabaseKeyRecovery.blocker(Self.evidence { situation.apply(to: &$0) }) == situation.blocker)

    let fixture = try Fixture()
    defer { fixture.remove() }
    let outcome = LostDatabaseKeyRecovery.replaceDatabase(directory: fixture.directory) { situation.keychainAnswer }
    #expect(outcome != .recovered)
    #expect(try fixture.names() == ["Database"])
    #expect(try fixture.note(in: fixture.directory) == "kept")
  }
}
