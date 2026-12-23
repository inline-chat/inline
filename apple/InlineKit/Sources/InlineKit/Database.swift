@_spi(LogoutCoordinator) import Auth
import Foundation
import GRDB
import InlineConfig
import InlineSQLiteTuning
import Logger
import os
import Sentry

enum DatabaseCredentialPreparationError: Error, Equatable, PrivacySafeErrorCategoryProviding {
  case keychainLocked
  case keyUnavailable
  case keychainFailure(Int32)
  case persistentDatabaseUnavailable

  var privacySafeErrorCategory: String {
    switch self {
      case .keychainLocked: "database_credentials:keychain_locked"
      case .keyUnavailable: "database_credentials:key_unavailable"
      case .keychainFailure: "database_credentials:keychain_failure"
      case .persistentDatabaseUnavailable: "database_credentials:persistent_unavailable"
    }
  }
}

public enum PersistentStoreOpenFailureReason: String, Sendable, Equatable {
  case keychainLocked = "keychain_locked"
  case keyUnavailable = "key_unavailable"
  case keychainFailure = "keychain_failure"
  case databaseBusy = "database_busy"
  case databaseLocked = "database_locked"
  case databaseFull = "database_full"
  case databaseReadOnly = "database_read_only"
  case databaseCannotOpen = "database_cannot_open"
  case databaseIO = "database_io"
  case databaseUnreadable = "database_unreadable"
  case migration
  case unknown
}

public struct PersistentStoreOpenFailure: Error, Sendable, Equatable, PrivacySafeErrorCategoryProviding {
  public enum Disposition: String, Sendable, Equatable {
    case retryable
    case terminal
  }

  public let reason: PersistentStoreOpenFailureReason
  public let disposition: Disposition
  public let sqliteCode: Int32?
  public let sqliteExtendedCode: Int32?

  public var privacySafeErrorCategory: String {
    "database_open:\(reason.rawValue)"
  }
}

public enum PersistentStoreAdmission: Sendable, Equatable {
  case ready
  case retryable(PersistentStoreOpenFailure)
  case terminal(PersistentStoreOpenFailure)
}

private enum PersistentStoreStartupDiagnostics {
  private static let slowOpenThresholdMs = 5_000
  private static let reportLock = NSLock()
  private nonisolated(unsafe) static var reportedEvents: Set<String> = []
  private nonisolated(unsafe) static var startupAttemptCount = 0

  static func report(
    admission: PersistentStoreAdmission,
    durationMs: Int,
    fileExistedAtStart: Bool,
    candidateAttempts: Int,
    lastCandidateLabel: String
  ) {
    guard SentrySDK.isEnabled else { return }
    let startupAttempt = reportLock.withLock {
      startupAttemptCount += 1
      return startupAttemptCount
    }

    let state: String
    let failure: PersistentStoreOpenFailure?
    switch admission {
      case .ready:
        state = "ready"
        failure = nil
      case let .retryable(value):
        state = "retryable"
        failure = value
      case let .terminal(value):
        state = "terminal"
        failure = value
    }

    let breadcrumb = Breadcrumb(
      level: failure == nil ? .info : .warning,
      category: "storage.admission"
    )
    breadcrumb.message = "persistent_store_admission"
    breadcrumb.data = [
      "duration_ms": durationMs,
      "file_existed": fileExistedAtStart,
      "persistent": failure == nil,
      "attempts": candidateAttempts,
      "retry_count": max(0, startupAttempt - 1),
    ]
    SentrySDK.addBreadcrumb(breadcrumb)

    let event: String? = if state == "terminal" {
      "apple_persistent_store_unavailable"
    } else if durationMs >= slowOpenThresholdMs {
      "apple_persistent_store_open_slow"
    } else {
      nil
    }
    guard let event else { return }

    let reason = failure?.reason.rawValue ?? "none"
    let eventKey = "\(event):\(state):\(reason)"
    let shouldReport = reportLock.withLock { reportedEvents.insert(eventKey).inserted }
    guard shouldReport else { return }

    _ = SentrySDK.capture(message: event) { scope in
      scope.setLevel(state == "terminal" ? .error : .warning)
      scope.setFingerprint([event, state, reason])
      scope.clearBreadcrumbs()
      scope.setTag(value: event, key: "event")
      scope.setTag(value: "PersistentStoreStartup", key: "scope")
      scope.setTag(value: state, key: "storage.admission")
      scope.setTag(value: reason, key: "storage.failure_reason")
      scope.setTag(value: fileExistedAtStart ? "true" : "false", key: "storage.file_existed")
      scope.setTag(value: lastCandidateLabel, key: "storage.last_candidate")
      scope.setExtra(value: durationMs, key: "storage.duration_ms")
      scope.setExtra(value: candidateAttempts, key: "storage.candidate_attempts")
      scope.setExtra(value: max(0, startupAttempt - 1), key: "storage.retry_count")
      if let sqliteCode = failure?.sqliteCode {
        scope.setExtra(value: sqliteCode, key: "storage.sqlite_code")
      }
      if let sqliteExtendedCode = failure?.sqliteExtendedCode {
        scope.setExtra(value: sqliteExtendedCode, key: "storage.sqlite_extended_code")
      }
    }
  }
}

// MARK: - DB main class

public final class AppDatabase: @unchecked Sendable {
  private struct Storage: Sendable {
    let writer: any DatabaseWriter
    var poolPassphrase: OSAllocatedUnfairLock<String>?
  }

  public let translationPreferences = DialogTranslationPreferences()
  /// Chats removed from this database, whichever writer it currently uses.
  public let removedChats = RemovedChatsFeed()
  private let writerLock = NSLock()
  private let promotionLock = NSLock()
  private var storage: Storage
  private var preparedDatabaseKey: String?
  private var persistentOpenFailure: PersistentStoreOpenFailure?
  #if DEBUG
  private static let warnLock = NSLock()
  private nonisolated(unsafe) static var warnedInMemoryObservationSites: Set<String> = []
  #endif

  public var dbWriter: any DatabaseWriter {
    writerLock.withLock { storage.writer }
  }

  public var isPersistent: Bool {
    dbWriter is DatabasePool
  }

  public var persistentStoreAdmission: PersistentStoreAdmission {
    writerLock.withLock {
      if storage.writer is DatabasePool {
        return .ready
      }
      let failure = persistentOpenFailure ?? PersistentStoreOpenFailure(
        reason: .unknown,
        disposition: .terminal,
        sqliteCode: nil,
        sqliteExtendedCode: nil
      )
      switch failure.disposition {
        case .retryable:
          return .retryable(failure)
        case .terminal:
          return .terminal(failure)
      }
    }
  }

  #if DEBUG
  /// Debug helper to detect GRDB observations being created while `AppDatabase` is using the
  /// in-memory fallback. Observations capture the provided reader/writer; if they bind to the
  /// in-memory DB before promotion, they will not automatically "follow" the promoted DB.
  ///
  /// Call this immediately before creating a `ValueObservation.publisher(in:)` / `.start(in:)`.
  public func warnIfInMemoryDatabaseForObservation(
    _ context: StaticString,
    file: StaticString = #fileID,
    line: UInt = #line
  ) {
    guard isPersistent == false else { return }
    guard dbWriter is DatabaseQueue else { return }

    let key = "\(file):\(line):\(context)"
    let shouldLog = Self.warnLock.withLock {
      if Self.warnedInMemoryObservationSites.contains(key) {
        return false
      }
      Self.warnedInMemoryObservationSites.insert(key)
      return true
    }
    guard shouldLog else { return }

    let stack = Thread.callStackSymbols.prefix(18).joined(separator: "\n")
    AppDatabase.log.warning(
      "DB_INMEMORY_OBSERVATION context=\(context) site=\(file):\(line)\n\(stack)"
    )
  }
  #else
  @inlinable
  public func warnIfInMemoryDatabaseForObservation(
    _ context: StaticString,
    file: StaticString = #fileID,
    line: UInt = #line
  ) {
    // Debug-only logging; intentionally a no-op in Release.
    _ = context
    _ = file
    _ = line
  }
  #endif
  static let log = Log.scoped(
    "AppDatabase",
    // Enable tracing for seeing all SQL statements
    enableTracing: false
  )

  public convenience init(_ dbWriter: any GRDB.DatabaseWriter) throws {
    try self.init(storage: Storage(writer: dbWriter))
  }

  convenience init(path: String, passphrase: String) throws {
    // Key every pool connection with the raw key derived once from the passphrase and the file's salt,
    // so readers created later (lazily, and again after iOS closes them) skip SQLCipher's PBKDF2.
    let derivedKey = SQLCipherRawKey.literal(passphrase: passphrase, databasePath: path)
    let currentPassphrase = OSAllocatedUnfairLock(initialState: derivedKey ?? passphrase)
    var configuration = Self.makeConfiguration { currentPassphrase.withLock { $0 } }
    // Keep readers open across background and memory warnings: GRDB still releases their page caches,
    // but reopening a reader costs a key setup and runs inside the pool barrier.
    configuration.persistentReadOnlyConnections = true
    let pool = try DatabasePool(path: path, configuration: configuration)
    if derivedKey == nil, let created = SQLCipherRawKey.literal(passphrase: passphrase, databasePath: path) {
      // A new file has its salt only after the writer created it; readers opened from now on use the raw key.
      currentPassphrase.withLock { $0 = created }
    }
    try self.init(storage: Storage(writer: pool, poolPassphrase: currentPassphrase))
  }

  private init(storage: Storage) throws {
    self.storage = storage
    preparedDatabaseKey = nil
    persistentOpenFailure = nil
    let span = PerformanceTrace.begin("DatabaseMigrate", category: .launch)
    defer { span.end() }
    try migrator.migrate(dbWriter)
    try translationPreferences.observe(dbWriter)
    removedChats.observe(dbWriter)
  }

  func swapWriter(_ newWriter: any DatabaseWriter) {
    swapStorage(Storage(writer: newWriter))
  }

  private func swapStorage(_ newStorage: Storage) {
    do {
      try translationPreferences.observe(newStorage.writer)
    } catch {
      Self.log.error("Failed to initialize translation preferences", error: error)
    }
    removedChats.observe(newStorage.writer)
    writerLock.withLock {
      storage = newStorage
      preparedDatabaseKey = nil
      persistentOpenFailure = nil
    }
  }

  func recordPersistentOpenFailure(_ failure: PersistentStoreOpenFailure) {
    writerLock.withLock {
      persistentOpenFailure = failure
    }
  }

  func isCredentialStoragePrepared(for key: String) -> Bool {
    writerLock.withLock { preparedDatabaseKey == key }
  }

  func markCredentialStoragePrepared(for key: String?) {
    writerLock.withLock { preparedDatabaseKey = key }
  }

  /// Closes the on-disk pool after its admitted work completes.
  /// The promotable in-memory fallback is process-local and intentionally remains open.
  public func closePersistentStorage() throws {
    guard let databasePool = dbWriter as? DatabasePool else { return }
    try databasePool.close()
  }

  /// Waits for already-admitted reads and writes without invalidating the shared process owner.
  public func waitForPendingOperationsForTermination() async throws {
    try await dbWriter.barrierWriteWithoutTransaction { _ in () }
  }
}

// MARK: - Migrations

public extension AppDatabase {
  var migrator: DatabaseMigrator {
    var migrator = DatabaseMigrator()

    #if DEBUG
    migrator.eraseDatabaseOnSchemaChange = true
    #endif

    migrator.registerMigration("v1") { db in
      // User table
      try db.create(table: "user") { t in
        t.primaryKey("id", .integer).notNull().unique()
        t.column("email", .text)
        t.column("firstName", .text)
        t.column("lastName", .text)
        t.column("username", .text)
        t.column("date", .datetime).notNull()
      }

      // Space table
      try db.create(table: "space") { t in
        t.primaryKey("id", .integer).notNull().unique()
        t.column("name", .text).notNull()
        t.column("date", .datetime).notNull()
        t.column("creator", .boolean)
      }

      // Member table
      try db.create(table: "member") { t in
        t.primaryKey("id", .integer).notNull().unique()
        t.column("userId", .integer).references("user", column: "id", onDelete: .setNull)
        t.column("spaceId", .integer).references("space", column: "id", onDelete: .setNull)
        t.column("date", .datetime).notNull()
        t.column("role", .text).notNull()

        t.uniqueKey(["userId", "spaceId"])
      }

      // Chat table
      try db.create(table: "chat") { t in
        t.primaryKey("id", .integer).notNull().unique()
        t.column("spaceId", .integer).references("space", column: "id", onDelete: .cascade)
        t.column("peerUserId", .integer).references("user", column: "id", onDelete: .setNull)
        t.column("title", .text)
        t.column("type", .integer).notNull().defaults(to: 0)
        t.column("date", .datetime).notNull()
        t.column("lastMsgId", .integer)
        t.foreignKey(
          ["id", "lastMsgId"], references: "message", columns: ["chatId", "messageId"],
          onDelete: .setNull, onUpdate: .cascade, deferred: true
        )
      }

      // Message table
      try db.create(table: "message") { t in
        t.autoIncrementedPrimaryKey("globalId").unique()
        t.column("messageId", .integer).notNull()
        t.column("chatId", .integer).references("chat", column: "id", onDelete: .cascade)
        t.column("fromId", .integer).references("user", column: "id", onDelete: .setNull)
        t.column("date", .datetime).notNull()
        t.column("text", .text)
        t.column("editDate", .datetime)
        t.column("peerUserId", .integer).references("user", column: "id", onDelete: .setNull)
        t.column("peerThreadId", .integer).references("chat", column: "id", onDelete: .setNull)
        t.column("mentioned", .boolean)
        t.column("out", .boolean)
        t.column("pinned", .boolean)
        t.uniqueKey(["messageId", "chatId"], onConflict: .replace)
      }

      // Dialog table
      try db.create(table: "dialog") { t in
        t.primaryKey("id", .integer).notNull().unique()
        t.column("peerUserId", .integer).references("user", column: "id", onDelete: .setNull)
        t.column("peerThreadId", .integer).references("chat", column: "id", onDelete: .setNull)
        t.column("spaceId", .integer).references("space", column: "id", onDelete: .setNull)
        t.column("unreadCount", .integer)
        t.column("readInboxMaxId", .integer)
        t.column("readOutboxMaxId", .integer)
        t.column("pinned", .boolean)
      }
    }

    migrator.registerMigration("v2") { db in
      // Message table
      try db.alter(table: "message") { t in
        t.add(column: "randomId", .integer) // .unique()
      }
    }

    migrator.registerMigration("message status") { db in
      try db.alter(table: "message") { t in
        t.add(column: "status", .integer)
      }
    }

    migrator.registerMigration("online") { db in
      try db.alter(table: "user") { t in
        t.add(column: "online", .boolean)
        t.add(column: "lastOnline", .datetime)
      }
    }

    migrator.registerMigration("repliedToMessageId") { db in
      try db.alter(table: "message") { t in
        t.add(column: "repliedToMessageId", .integer)
      }
    }

    migrator.registerMigration("reactions") { db in
      try db.create(table: "reaction") { t in
        t.primaryKey("id", .integer).notNull().unique()
        t.column("messageId", .integer)
          .notNull()

        t.column("userId", .integer)
          .references("user", column: "id", onDelete: .cascade)
          .notNull()

        t.column("chatId", .integer)
          .references("chat", column: "id", onDelete: .cascade)
          .notNull()

        t.column("emoji", .text)
          .notNull()

        t.column("date", .datetime).notNull()

        t.foreignKey(
          ["chatId", "messageId"], references: "message", columns: ["chatId", "messageId"],
          onDelete: .cascade, onUpdate: .cascade, deferred: true
        )
        t.uniqueKey([
          "chatId", "messageId", "userId", "emoji",
        ])
      }
    }

    migrator.registerMigration("message date index") { db in
      try db.create(index: "message_date_idx", on: "message", columns: ["date"])
    }

    migrator.registerMigration("draft") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "draft", .text)
      }
    }

    migrator.registerMigration("files v2") { db in
      // Files table
      try db.create(table: "file") { t in
        t.column("id", .text).primaryKey()
        t.column("fileUniqueId", .text).unique().indexed()
        t.column("fileType", .text).notNull()
        t.column("fileSize", .integer)

        t.column("thumbSize", .text)
        t
          .column("thumbForFileId", .integer)
          .references("file", column: "id", onDelete: .cascade)

        t.column("width", .integer)
        t.column("height", .integer)
        t.column("temporaryUrl", .text)
        t.column("temporaryUrlExpiresAt", .datetime)
        t.column("localPath", .text)
        t.column("duration", .double)
        t.column("bytes", .blob)
        t.column("uploading", .boolean).notNull().defaults(to: false)
      }

      try db.alter(table: "message") { t in
        t.add(column: "fileId", .text).references("file", column: "id", onDelete: .setNull)
      }
    }

    migrator.registerMigration("dialog archived") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "archived", .boolean)
      }
    }

    migrator.registerMigration("message sender random id unique") { db in
      try db
        .create(
          index: "message_randomid_unique",
          on: "message",
          columns: ["fromId", "randomId"],
          unique: true
        )
    }

    migrator.registerMigration("file 2") { db in
      try db.alter(table: "file") { t in
        t.add(column: "fileName", .text)
        t.add(column: "mimeType", .text)
      }
    }

    migrator.registerMigration("user profile photo") { db in
      try db.alter(table: "file") { t in
        t
          .add(column: "profileForUserId", .integer)
          .references("user", column: "id", onDelete: .setNull)
      }

      try db.alter(table: "user") { t in
        t.add(column: "profileFileId", .text)
          .references("file", column: "id", onDelete: .setNull)
      }
    }

    migrator.registerMigration("chat emoji") { db in
      try db.alter(table: "chat") { t in
        t.add(column: "emoji", .text)
      }
    }

    migrator.registerMigration("attachments") { db in
      try db.create(table: "externalTask") { t in
        t.primaryKey("id", .integer)
        t.column("application", .text)
        t.column("taskId", .text)
        t.column("status", .text)
        t.column("assignedUserId", .integer).references("user", column: "id", onDelete: .setNull)
        t.column("url", .text)
        t.column("number", .text)
        t.column("title", .text)
        t.column("date", .datetime)
      }

      try db.create(table: "attachment") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("messageId", .integer).references(
          "message", column: "globalId", onDelete: .cascade
        )
        t.column("externalTaskId", .integer).references(
          "externalTask", column: "id", onDelete: .cascade
        )
      }
    }

    migrator.registerMigration("media tables") { db in
      // Photo table
      try db.create(table: "photo") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("photoId", .integer).unique().indexed()
        t.column("date", .datetime).notNull()
        t.column("format", .text).notNull() // "jpeg", "png"
      }

      // PhotoSize table
      try db.create(table: "photoSize") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("photoId", .integer)
          .references("photo", column: "id", onDelete: .cascade)
          .notNull()
        t.column("type", .text).notNull() // "b", "c", "d", "f", "s", etc.
        t.column("width", .integer)
        t.column("height", .integer)
        t.column("size", .integer)
        t.column("bytes", .blob) // For stripped thumbnails
        t.column("cdnUrl", .text)
        t.column("localPath", .text)
      }

      // Video table
      try db.create(table: "video") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("videoId", .integer).unique().indexed()
        t.column("date", .datetime).notNull()
        t.column("width", .integer)
        t.column("height", .integer)
        t.column("duration", .integer)
        t.column("size", .integer)
        t.column("thumbnailPhotoId", .integer)
          .references("photo", column: "id", onDelete: .setNull)
        t.column("cdnUrl", .text)
        t.column("localPath", .text)
      }

      // Document table
      try db.create(table: "document") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("documentId", .integer).unique().indexed()
        t.column("date", .datetime).notNull()
        t.column("fileName", .text)
        t.column("mimeType", .text)
        t.column("size", .integer)
        t.column("cdnUrl", .text)
        t.column("localPath", .text)
        t.column("thumbnailPhotoId", .integer)
          .references("photo", column: "id", onDelete: .setNull)
      }

      // Update message table to reference media
      try db.alter(table: "message") { t in
        t.add(column: "photoId", .integer).references(
          "photo", column: "photoId", onDelete: .setNull
        )
        t.add(column: "videoId", .integer).references(
          "video", column: "videoId", onDelete: .setNull
        )
        t.add(column: "documentId", .integer).references(
          "document", column: "documentId", onDelete: .setNull
        )
      }
    }

    migrator.registerMigration("transactionId") { db in
      try db.alter(table: "message") { t in
        t.add(column: "transactionId", .text)
      }
    }

    migrator.registerMigration("isSticker") { db in
      try db.alter(table: "message") { t in
        t.add(column: "isSticker", .boolean)
      }
    }

    migrator.registerMigration("urlPreview") { db in
      try db.create(table: "urlPreview") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("url", .text).notNull()
        t.column("siteName", .text)
        t.column("title", .text)
        t.column("description", .text)
        t.column("photoId", .integer)
          .references("photo", column: "photoId", onDelete: .setNull)
        t.column("duration", .integer)
      }
    }

    migrator.registerMigration("add urlPreviewId to attachment") { db in
      try db.alter(table: "attachment") { t in
        t.add(column: "urlPreviewId", .integer).references(
          "urlPreview", column: "id", onDelete: .cascade
        )
      }
    }

    migrator.registerMigration("drop attachment table") { db in
      try db.drop(table: "attachment")
    }

    migrator.registerMigration("create attachment table v2") { db in
      try db.create(table: "attachment") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("messageId", .integer).references(
          "message", column: "globalId", onDelete: .cascade
        )
        t.column("externalTaskId", .integer).references(
          "externalTask", column: "id", onDelete: .cascade
        )
        t.column("urlPreviewId", .integer).references(
          "urlPreview", column: "id", onDelete: .cascade
        )
        t.column("attachmentId", .integer).unique().indexed()
      }
    }

    migrator.registerMigration("add pending setup and phone number") { db in
      try db.alter(table: "user") { t in
        t.add(column: "phoneNumber", .text)
        t.add(column: "pendingSetup", .boolean).defaults(to: false)
      }
    }

    migrator.registerMigration("chat is public") { db in
      try db.alter(table: "chat") { t in
        t.add(column: "isPublic", .boolean)
      }
    }

    migrator.registerMigration("chat participants") { db in
      try db.create(table: "chatParticipant") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("chatId", .integer).references("chat", column: "id", onDelete: .cascade)
        t.column("userId", .integer).references("user", column: "id", onDelete: .cascade)
        t.column("date", .datetime).notNull()
        t.uniqueKey(["chatId", "userId"], onConflict: .replace)
      }
    }

    migrator.registerMigration("time zone") { db in
      try db.alter(table: "user") { t in
        t.add(column: "timeZone", .text)
      }
    }

    migrator.registerMigration("translations") { db in
      try db.create(table: "translation") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("messageId", .integer).notNull()
        t.column("chatId", .integer).notNull()
        t.column("translation", .text)
        t.column("language", .text).notNull()
        t.column("date", .datetime).notNull()

        // Add foreign key constraints
        t.foreignKey(
          ["chatId", "messageId"],
          references: "message",
          columns: ["chatId", "messageId"],
          onDelete: .cascade
        )
        t.foreignKey(["chatId"], references: "chat", columns: ["id"], onDelete: .cascade)
      }

      // Add index for faster lookups
      try db.create(
        index: "translation_lookup_idx",
        on: "translation",
        columns: ["chatId", "messageId", "language"],
        unique: true
      )
    }

    migrator.registerMigration("dialog chat id") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "chatId", .integer).references("chat", column: "id", onDelete: .setNull)
      }
    }

    migrator.registerMigration("user photo field") { db in
      try db.alter(table: "user") { t in
        t.add(column: "profileCdnUrl", .text)
        t.add(column: "profileLocalPath", .text)
      }
    }

    migrator.registerMigration("entities") { db in
      try db.alter(table: "message") { t in
        t.add(column: "entities", .blob)
      }
    }

    migrator.registerMigration("draft message") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "draftMessage", .blob)
      }
      try db.alter(table: "dialog") { t in
        t.drop(column: "draft")
      }
    }

    migrator.registerMigration("translation entities") { db in
      try db.alter(table: "translation") { t in
        t.add(column: "entities", .blob)
      }
    }

    migrator.registerMigration("pts tracking") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "pts", .integer)
      }

      try db.alter(table: "space") { t in
        t.add(column: "pts", .integer)
      }
    }

    migrator.registerMigration("drop pts tracking in model tables") { db in
      try db.alter(table: "dialog") { t in
        t.drop(column: "pts")
      }

      try db.alter(table: "space") { t in
        t.drop(column: "pts")
      }
    }

    migrator.registerMigration("dialog unread mark") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "unreadMark", .boolean)
      }
    }

    migrator.registerMigration("user profile file unique id") { db in
      try db.alter(table: "user") { t in
        t.add(column: "profileFileUniqueId", .text)
      }
    }

    migrator.registerMigration("sync_v1") { db in
      // Table to store the state of each sync bucket (chat, space, user)
      try db.create(table: "sync_bucket_state") { t in
        // Composite primary key: bucketType + entityId
        t.column("bucketType", .integer).notNull() // 1=chat, 2=user, 3=space
        t.column("entityId", .integer).notNull() // Chat ID, Space ID, or 0 for user
        t.column("seq", .integer).notNull() // Last synced sequence number
        t.column("date", .integer).notNull() // Last synced date

        t.primaryKey(["bucketType", "entityId"])
      }

      // Table to store global sync state (e.g., last overall sync date)
      try db.create(table: "sync_global_state") { t in
        t.primaryKey("id", .integer).notNull().unique() // Always 1
        t.column("lastSyncDate", .integer).notNull()
      }
    }

    migrator.registerMigration("member public access") { db in
      try db.alter(table: "member") { t in
        t.add(column: "canAccessPublicChats", .boolean).notNull().defaults(to: true)
      }
    }

    migrator.registerMigration("chat message list indexes") { db in
      try db.execute(
        sql: """
        CREATE INDEX IF NOT EXISTS message_peerThread_date_idx
        ON message(peerThreadId, date DESC)
        WHERE peerThreadId IS NOT NULL
        """
      )

      try db.execute(
        sql: """
        CREATE INDEX IF NOT EXISTS message_peerUser_date_idx
        ON message(peerUserId, date DESC)
        WHERE peerUserId IS NOT NULL
        """
      )

      try db.execute(
        sql: """
        CREATE INDEX IF NOT EXISTS attachment_messageId_idx
        ON attachment(messageId)
        """
      )

      try db.execute(
        sql: """
        CREATE INDEX IF NOT EXISTS photoSize_photoId_idx
        ON photoSize(photoId)
        """
      )

      try db.execute(
        sql: """
        CREATE INDEX IF NOT EXISTS file_profileForUserId_idx
        ON file(profileForUserId)
        """
      )

      try db.execute(sql: "ANALYZE")
      try db.execute(sql: "PRAGMA optimize")
    }

    migrator.registerMigration("chat message prefetch indexes") { db in
      try db.execute(
        sql: """
        CREATE INDEX IF NOT EXISTS message_chat_message_idx
        ON message(chatId, messageId)
        """
      )

      try db.execute(
        sql: """
        CREATE INDEX IF NOT EXISTS attachment_messageId_notnull_idx
        ON attachment(messageId)
        WHERE messageId IS NOT NULL
        """
      )

      try db.execute(
        sql: """
        CREATE INDEX IF NOT EXISTS file_profileForUserId_notnull_idx
        ON file(profileForUserId)
        WHERE profileForUserId IS NOT NULL
        """
      )

      try db.execute(sql: "ANALYZE")
      try db.execute(sql: "PRAGMA optimize")
    }

    migrator.registerMigration("message forward header") { db in
      try db.alter(table: "message") { t in
        t.add(column: "forwardFromPeerUserId", .integer)
        t.add(column: "forwardFromPeerThreadId", .integer)
        t.add(column: "forwardFromMessageId", .integer)
        t.add(column: "forwardFromUserId", .integer)
      }
    }

    migrator.registerMigration("message has link") { db in
      try db.alter(table: "message") { t in
        t.add(column: "hasLink", .boolean)
      }
    }

    migrator.registerMigration("pinned messages") { db in
      try db.create(table: "pinnedMessage") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("chatId", .integer).notNull().references("chat", column: "id", onDelete: .cascade)
        t.column("messageId", .integer).notNull()
        t.column("position", .integer).notNull()
        t.uniqueKey(["chatId", "messageId"], onConflict: .replace)
      }

      try db.create(
        index: "pinned_message_chat_position_idx",
        on: "pinnedMessage",
        columns: ["chatId", "position"]
      )
    }

    migrator.registerMigration("chat created by") { db in
      try db.alter(table: "chat") { t in
        t.add(column: "createdBy", .integer).references("user", column: "id", onDelete: .setNull)
      }
    }

    migrator.registerMigration("user bot") { db in
      try db.alter(table: "user") { t in
        t.add(column: "bot", .boolean).notNull().defaults(to: false)
      }
    }

    migrator.registerMigration("dialog notification settings") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "notificationSettings", .blob)
      }
    }

    migrator.registerMigration("message content payload") { db in
      try db.alter(table: "message") { t in
        t.add(column: "contentPayload", .blob)
      }
    }

    migrator.registerMigration("reserved chat ids") { db in
      try db.create(table: "reservedChatId") { t in
        t.primaryKey("chatId", .integer).notNull().unique()
        t.column("expiresAt", .datetime).notNull()
        t.column("createdAt", .datetime).notNull()
      }

      try db.alter(table: "chat") { t in
        t.add(column: "createState", .text)
      }
    }

    migrator.registerMigration("chat parent threading metadata") { db in
      try db.alter(table: "chat") { t in
        t.add(column: "parentChatId", .integer).references("chat", column: "id", onDelete: .setNull)
        t.add(column: "parentMessageId", .integer)
      }
    }

    migrator.registerMigration("dialog sidebar visible") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "sidebarVisible", .boolean)
      }
    }

    migrator.registerMigration("message and translation rev") { db in
      try db.alter(table: "message") { t in
        t.add(column: "rev", .integer).notNull().defaults(to: 0)
      }

      try db.alter(table: "translation") { t in
        t.add(column: "msgRev", .integer).notNull().defaults(to: 0)
      }
    }

    migrator.registerMigration("dialog chat list hidden") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "chatListHidden", .boolean)
      }
    }

    migrator.registerMigration("dialog sidebar open") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "open", .boolean).notNull().defaults(to: false)
        t.add(column: "openedDate", .datetime)
      }
    }

    migrator.registerMigration("dialog sidebar order") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "order", .text)
        t.add(column: "pinnedOrder", .text)
      }
    }

    migrator.registerMigration("backfill dialog chat list hidden") { db in
      try db.execute(sql: """
      UPDATE dialog
      SET chatListHidden = 1
      WHERE chatListHidden IS NULL AND sidebarVisible = 0
      """)
      try db.execute(sql: """
      UPDATE dialog
      SET chatListHidden = NULL
      WHERE chatListHidden = 1 AND sidebarVisible = 1
      """)
    }

    migrator.registerMigration("url preview media type") { db in
      try db.alter(table: "urlPreview") { t in
        t.add(column: "mediaType", .text)
      }
    }

    migrator.registerMigration("url preview typed media") { db in
      try db.alter(table: "urlPreview") { t in
        t.add(column: "displayUrl", .text)
        t.add(column: "provider", .text)
        t.add(column: "author", .text)
        t.add(column: "mediaKind", .text)
        t.add(column: "videoId", .integer)
        t.add(column: "documentId", .integer)
        t.add(column: "externalUrl", .text)
        t.add(column: "externalMimeType", .text)
        t.add(column: "externalWidth", .integer)
        t.add(column: "externalHeight", .integer)
        t.add(column: "externalDuration", .integer)
        t.add(column: "embedUrl", .text)
        t.add(column: "embedType", .text)
        t.add(column: "embedWidth", .integer)
        t.add(column: "embedHeight", .integer)
        t.add(column: "embedDuration", .integer)
        t.add(column: "hasLargeMedia", .boolean)
        t.add(column: "showLargeMedia", .boolean)
      }
    }

    migrator.registerMigration("chat is untitled") { db in
      try db.alter(table: "chat") { t in
        t.add(column: "isUntitled", .boolean)
      }
    }

    migrator.registerMigration("chat number") { db in
      try db.alter(table: "chat") { t in
        t.add(column: "number", .integer)
      }
    }

    migrator.registerMigration("dialog follow mode") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "followMode", .text)
      }
    }

    migrator.registerMigration("drafts2") { db in
      try db.create(table: "draft2") { t in
        t.primaryKey("peerKey", .text)
        t.column("text", .text).notNull().defaults(to: "")
        t.column("entities", .blob)
        t.column("attachments", .blob)
        t.column("updatedAt", .integer).notNull()
        t.column("revision", .integer).notNull()
      }
    }

    migrator.registerMigration("message text fts") { db in
      try db.create(virtualTable: "messageTextFts", using: FTS5()) { t in
        t.synchronize(withTable: "message")
        t.tokenizer = .unicode61()
        t.prefixes = [2, 3, 4]
        t.column("text")
      }

      try db.execute(sql: "PRAGMA optimize")
    }

    migrator.registerMigration("user bio") { db in
      guard try !db.columns(in: "user").contains(where: { $0.name == "bio" }) else {
        return
      }

      try db.alter(table: "user") { t in
        t.add(column: "bio", .text)
      }
    }

    migrator.registerMigration("url preview author photo") { db in
      try db.alter(table: "urlPreview") { t in
        t.add(column: "authorPhotoId", .integer)
      }
    }

    migrator.registerMigration("user groups") { db in
      try db.create(table: "userGroup") { t in
        t.primaryKey("id", .integer).notNull().unique()
        t.column("spaceId", .integer)
          .notNull()
          .references("space", column: "id", onDelete: .cascade)
        t.column("name", .text).notNull()
        t.column("description", .text)
        t.column("memberCount", .integer).notNull().defaults(to: 0)
        t.column("currentUserIsMember", .boolean).notNull().defaults(to: false)
        t.column("date", .datetime).notNull()
      }

      try db.create(index: "userGroup_spaceId_idx", on: "userGroup", columns: ["spaceId"])

      try db.create(table: "userGroupMember") { t in
        t.column("groupId", .integer)
          .notNull()
          .references("userGroup", column: "id", onDelete: .cascade)
        t.column("userId", .integer)
          .notNull()
          .references("user", column: "id", onDelete: .cascade)
        t.primaryKey(["groupId", "userId"])
      }

      try db.create(index: "userGroupMember_userId_idx", on: "userGroupMember", columns: ["userId"])

      try db.create(table: "chatParticipantGroup") { t in
        t.autoIncrementedPrimaryKey("id")
        t.column("chatId", .integer)
          .notNull()
          .references("chat", column: "id", onDelete: .cascade)
        t.column("groupId", .integer)
          .notNull()
          .references("userGroup", column: "id", onDelete: .cascade)
        t.column("date", .datetime).notNull()
        t.uniqueKey(["chatId", "groupId"], onConflict: .replace)
      }

      try db.create(
        index: "chatParticipantGroup_chatId_idx",
        on: "chatParticipantGroup",
        columns: ["chatId"]
      )
      try db.create(
        index: "chatParticipantGroup_groupId_idx",
        on: "chatParticipantGroup",
        columns: ["groupId"]
      )
    }

    migrator.registerMigration("animated video metadata") { db in
      let columnNames = try Set(db.columns(in: "video").map(\.name))

      try db.alter(table: "video") { t in
        if !columnNames.contains("isAnimated") {
          t.add(column: "isAnimated", .boolean).notNull().defaults(to: false)
        }
        if !columnNames.contains("hasAudio") {
          t.add(column: "hasAudio", .boolean)
        }
      }
    }

    migrator.registerMigration("chat permissions") { db in
      try db.alter(table: "chat") { t in
        t.add(column: "canUpdateInfo", .boolean)
      }
    }

    migrator.registerMigration("space public handle") { db in
      let columnNames = try Set(db.columns(in: "space").map(\.name))
      try db.alter(table: "space") { t in
        if !columnNames.contains("handle") {
          t.add(column: "handle", .text)
        }
        if !columnNames.contains("isPublic") {
          t.add(column: "isPublic", .boolean)
        }
      }
    }

    migrator.registerMigration("dialog collapsed max id") { db in
      try db.alter(table: "dialog") { t in
        t.add(column: "collapsedMaxId", .integer)
      }
    }

    migrator.registerMigration("dialog folders") { db in
      try db.create(table: "dialogFolder") { table in
        table.column("id", .integer).primaryKey()
        table.column("title", .text)
        table.column("order", .text).notNull()
      }
      try db.create(index: "dialogFolder_order_idx", on: "dialogFolder", columns: ["order"])
      try db.alter(table: "dialog") { table in
        table.add(column: "folderId", .integer)
          .references("dialogFolder", onDelete: .setNull)
      }
      try db.create(
        index: "dialog_folderId_order_idx",
        on: "dialog",
        columns: ["folderId", "order"]
      )
    }

    migrator.registerMigration("message block content payload") { db in
      try db.alter(table: "message") { table in
        table.add(column: "blockContentPayload", .blob)
      }
    }

    migrator.registerMigration("message history holes and space recovery state") { db in
      try db.create(table: "messageHistoryHole") { table in
        table.column("chatId", .integer)
          .notNull()
          .references("chat", column: "id", onDelete: .cascade)
        table.column("lowerId", .integer).notNull()
        table.column("upperId", .integer).notNull()
        table.primaryKey(["chatId", "lowerId", "upperId"])
        table.check(Column("lowerId") > 0)
        table.check(Column("upperId") >= Column("lowerId"))
      }
      try db.create(
        index: "messageHistoryHole_chatId_lowerId_idx",
        on: "messageHistoryHole",
        columns: ["chatId", "lowerId"]
      )
      try db.execute(
        sql: """
        INSERT INTO messageHistoryHole (chatId, lowerId, upperId)
        SELECT id, 1, 9223372036854775806 FROM chat
        """
      )
      try db.execute(
        sql: """
        CREATE TRIGGER messageHistoryHole_seed_chat
        AFTER INSERT ON chat
        BEGIN
          INSERT OR IGNORE INTO messageHistoryHole (chatId, lowerId, upperId)
          VALUES (NEW.id, 1, 9223372036854775806);
        END
        """
      )

      try db.alter(table: "space") { table in
        table.add(column: "seq", .integer)
        table.add(column: "memberRosterComplete", .boolean).notNull().defaults(to: false)
      }
      try db.alter(table: "chat") { table in
        table.add(column: "participantRosterComplete", .boolean).notNull().defaults(to: false)
      }
      try db.create(table: "spaceRecoverySettings") { table in
        table.column("spaceId", .integer)
          .primaryKey()
          .references("space", column: "id", onDelete: .cascade)
        table.column("payload", .blob).notNull()
      }
    }

    migrator.registerMigration("dialog folder emoji") { db in
      try db.alter(table: "dialogFolder") { table in
        table.add(column: "emoji", .text)
      }
    }

    migrator.registerMigration("dialog folder pinned order") { db in
      try db.alter(table: "dialogFolder") { table in
        table.add(column: "pinnedOrder", .text)
      }
      try db.create(
        index: "dialogFolder_pinnedOrder_idx",
        on: "dialogFolder",
        columns: ["pinnedOrder"]
      )
    }

    // Keep this identifier stable for development databases that may have
    // recorded the WIP migration before it was appended to the committed tail.
    migrator.registerMigration("repair invalid cached user presence") { db in
      let repairedCount = try Self.repairInvalidCachedUserPresence(in: db)
      if repairedCount > 0 {
        Self.log.error("Repaired invalid cached user presence values count=\(repairedCount)")
      }
    }

    migrator.registerMigration("explicit acknowledgement cursors") { db in
      try db.create(table: "acknowledgement") { table in
        table.column("chatId", .integer).notNull().references("chat", onDelete: .cascade)
        table.column("userId", .integer).notNull()
        table.column("maxId", .integer).notNull()
        table.primaryKey(["chatId", "userId"])
      }
      try db.create(index: "acknowledgement_message", on: "acknowledgement", columns: ["chatId", "maxId"])
    }

    migrator.registerMigration("revisioned acknowledgement clear") { db in
      try db.alter(table: "acknowledgement") { table in
        table.add(column: "revision", .integer).notNull().defaults(to: 0)
        table.add(column: "cleared", .boolean).notNull().defaults(to: false)
      }
    }

    migrator.registerMigration("space active catalog exclusions") { db in
      try db.create(table: "spaceCatalogExclusion") { table in
        table.column("spaceId", .integer)
          .primaryKey()
          .references("space", column: "id", onDelete: .cascade)
      }
      try db.create(table: "dialogCatalogExclusion") { table in
        // Keep this marker independent from Dialog lifecycle: a later
        // authoritative dialog update can re-create and re-include the peer.
        table.column("dialogId", .integer).primaryKey()
      }
    }

    migrator.registerMigration("agent thread context and catalog") { db in
      try db.alter(table: "chat") { table in
        table.add(column: "agentContext", .blob)
      }
      try db.create(table: "agentConfigurationCatalog") { table in
        table.column("botUserId", .integer).primaryKey()
        table.column("payload", .blob).notNull()
        table.column("fetchedAt", .datetime).notNull()
      }
    }

    migrator.registerMigration("dialogTranslationEnabled") { db in
      try db.alter(table: "dialog") { table in
        table.add(column: "translationEnabled", .boolean)
      }
      // Preserve the current account's old local choices without copying them to
      // other accounts. The first explicit synced toggle replaces this value.
      for row in try Row.fetchAll(db, sql: "SELECT id, peerUserId, peerThreadId FROM dialog") {
        let peer: Peer
        if let userID = row["peerUserId"] as Int64? {
          peer = .user(id: userID)
        } else if let threadID = row["peerThreadId"] as Int64? {
          peer = .thread(id: threadID)
        } else {
          continue
        }
        let id: Int64 = row["id"]
        let key = "translation_enabled_" + peer.toString()
        if let enabled = UserDefaults.standard.object(forKey: key) as? Bool {
          try db.execute(
            sql: "UPDATE dialog SET translationEnabled = ? WHERE id = ?",
            arguments: [enabled, id]
          )
        }
      }
    }

    migrator.registerMigration("dialogTranslationLegacyImport") { db in
      try db.alter(table: "dialog") { table in
        table.add(column: "translationLegacyImportPending", .boolean).defaults(to: false)
      }
      // The preceding migration preserved device-local choices. Only enabled
      // choices are uploaded; a legacy off must never disable another device.
      try db.execute(sql: "UPDATE dialog SET translationLegacyImportPending = 1 WHERE translationEnabled = 1")
    }

    migrator.registerMigration("sync destructive removal revision") { db in
      try db.create(table: "sync_removal_revision") { table in
        table.column("id", .integer).primaryKey().check { $0 == 1 }
        table.column("revision", .integer).notNull().defaults(to: 0)
      }
      try db.execute(sql: "INSERT INTO sync_removal_revision (id, revision) VALUES (1, 0)")
    }

    migrator.registerMigration("sequenced member projection") { db in
      try db.create(table: "space_member_roster_state") { table in
        table.column("spaceId", .integer)
          .primaryKey()
          .references("space", column: "id", onDelete: .cascade)
        table.column("observedSeq", .integer).notNull()
        table.column("snapshotSeq", .integer)
      }
      try db.create(table: "space_member_event_state") { table in
        table.column("spaceId", .integer)
          .notNull()
          .references("space", column: "id", onDelete: .cascade)
        table.column("userId", .integer).notNull()
        table.column("seq", .integer).notNull()
        table.primaryKey(["spaceId", "userId"])
      }
    }

    // Older logout/login cleanup deleted this singleton without rerunning its
    // original migration. Repair it before sync starts, preserving valid evidence.
    migrator.registerMigration("restore sync removal revision after account cleanup") { db in
      try db.execute(sql: "INSERT OR IGNORE INTO sync_removal_revision (id, revision) VALUES (1, 0)")
    }

    migrator.registerMigration("space profile pictures") { db in
      try db.alter(table: "space") { table in
        table.add(column: "photoFileUniqueId", .text)
        table.add(column: "photoURL", .text)
        table.add(column: "isPro", .boolean).notNull().defaults(to: false)
      }
    }

    migrator.registerMigration("scoped message history coverage") { db in
      try db.alter(table: "chat") { table in
        table.add(column: "historyAdmissionRevision", .integer).notNull().defaults(to: 0)
      }
      try db.alter(table: "message") { table in
        table.add(column: "resourceFlags", .integer).notNull().defaults(to: 0)
      }
      try db.execute(sql: "DROP TRIGGER messageHistoryHole_seed_chat")
      try db.rename(table: "messageHistoryHole", to: "unscopedMessageHistoryHole")
      try db.create(table: "messageHistoryHole") { table in
        table.column("chatId", .integer).notNull().references("chat", onDelete: .cascade)
        table.column("scope", .integer).notNull()
        table.column("lowerId", .integer).notNull()
        table.column("upperId", .integer).notNull()
        table.primaryKey(["chatId", "scope", "lowerId", "upperId"])
        table.check(Column("scope") >= 0 && Column("scope") <= 6)
        table.check(Column("lowerId") > 0)
        table.check(Column("upperId") >= Column("lowerId") && Column("upperId") <= 2_147_483_647)
      }
      // Preserve existing ordinary coverage; cached resource rows prove nothing
      // about resource coverage, so all fixed tags begin unknown.
      try db.execute(sql: """
      INSERT INTO messageHistoryHole (chatId, scope, lowerId, upperId)
      SELECT chatId, 0, lowerId, MIN(upperId, 2147483647)
      FROM unscopedMessageHistoryHole WHERE lowerId <= 2147483647
      """)
      try db.drop(table: "unscopedMessageHistoryHole")
      for scope in MessageHistoryScope.allCases where scope != .timeline {
        try db.execute(
          sql: "INSERT INTO messageHistoryHole SELECT id, ?, 1, 2147483647 FROM chat",
          arguments: [scope.rawValue]
        )
      }
      try db.execute(sql: """
      CREATE TRIGGER messageHistoryHole_seed_chat
      AFTER INSERT ON chat
      BEGIN
        INSERT INTO messageHistoryHole (chatId, scope, lowerId, upperId)
        VALUES (NEW.id, 0, 1, 2147483647), (NEW.id, 1, 1, 2147483647),
               (NEW.id, 2, 1, 2147483647), (NEW.id, 3, 1, 2147483647),
               (NEW.id, 4, 1, 2147483647), (NEW.id, 5, 1, 2147483647),
               (NEW.id, 6, 1, 2147483647);
      END
      """)
      let messages = try Message.fetchCursor(db)
      while let message = try messages.next() {
        try db.execute(
          sql: "UPDATE message SET resourceFlags = ? WHERE globalId = ?",
          arguments: [MessageResourceFlags.classify(message).rawValue, message.globalId]
        )
      }
      try db.execute(sql: """
      UPDATE message SET resourceFlags = resourceFlags | 16
      WHERE EXISTS (SELECT 1 FROM attachment
                    WHERE attachment.messageId = message.globalId AND attachment.urlPreviewId IS NOT NULL)
      """)
    }

    // TODOs:
    // - Add indexes for performance
    // - Add timestamp integer types instead of Date for performance and faster sort, less storage
    migrator.registerMigration("agent work state") { db in
      // Last known Agent run state, participation and runtime per account,
      // so the work bar, sidebar and Compose render it on their first frame.
      try db.create(table: "agentClientState") { table in
        table.column("kind", .text).notNull()
        table.column("key", .text).notNull()
        table.column("payload", .blob).notNull()
        table.primaryKey(["kind", "key"])
      }
    }

    migrator.registerMigration("activity items") { db in
      // Server counts of unseen mentions (replies included) and reactions; nil means unknown.
      try db.alter(table: "dialog") { table in
        table.add(column: "unreadMentionsCount", .integer)
        table.add(column: "unreadReactionsCount", .integer)
      }
      // Unread mentions and reactions in each chat. No message foreign key: a row can
      // point at history that is not loaded locally yet.
      try db.create(table: "activityItem") { table in
        table.column("chatId", .integer).notNull()
        table.column("messageId", .integer).notNull()
        table.column("kind", .integer).notNull()
        table.column("pendingRead", .boolean).notNull().defaults(to: false)
        table.primaryKey(["chatId", "kind", "messageId"])
      }
    }

    migrator.registerMigration("chat reading places") { db in
      // Where the user left a chat when its newest message was off screen, so it reopens there
      // after a restart. Local to this device; never synced. Keyed by account as well as chat,
      // so a row written during a logout can never be read by the next account.
      try db.create(table: "chatReadingPlace") { table in
        table.column("userId", .integer).notNull()
        table.column("dialogId", .integer).notNull()
        table.column("messageId", .integer).notNull()
        table.column("offset", .double).notNull()
        table.column("updatedAt", .datetime).notNull()
        table.primaryKey(["userId", "dialogId"])
      }
    }

    migrator.registerMigration("user focus status") { db in
      // Another person's Focus as the server last reported it to this viewer.
      // Not on the user row, so user saves without Focus never clear it.
      try db.create(table: "userFocus") { table in
        table.column("userId", .integer).primaryKey()
        table.column("focused", .boolean).notNull()
        table.column("updatedAt", .datetime)
      }
    }

    migrator.registerMigration("bot owner") { db in
      // Who each bot acts for, from the server's `botInfo`. Not on the user row,
      // so user saves without it never clear it. Listing the current user's
      // bots fills it for bots saved before this existed.
      try db.create(table: "botOwner") { table in
        table.column("botUserId", .integer)
          .primaryKey()
          .references("user", column: "id", onDelete: .cascade)
        table.column("ownerUserId", .integer).notNull().indexed()
      }
    }

    migrator.registerMigration("bot access") { db in
      // Whether the current user can reach each bot (its owner, its access
      // list, or everyone), as the server resolved it. Kept so a bot the user
      // can't reach has no composer and no mention on the first frame. No row
      // means the server hasn't been asked yet.
      try db.create(table: "botAccess") { table in
        table.column("botUserId", .integer)
          .primaryKey()
          .references("user", column: "id", onDelete: .cascade)
        table.column("canMessage", .boolean).notNull()
        table.column("canReply", .boolean).notNull().defaults(to: false)
        table.column("operations", .integer).notNull().defaults(to: 0)
      }
    }

    migrator.registerMigration("photo size file identity") { db in
      // The server identity of each stored photo size, so a photo downloads natively by its
      // message without first re-fetching that message. Existing rows fill in as their
      // messages are fetched again; until then they download from the CDN as before.
      try db.alter(table: "photoSize") { table in
        table.add(column: "fileUniqueId", .text)
      }
    }

    migrator.registerMigration("message grouped id") { db in
      // Albums: photos and videos sent together share a grouped id, and lists draw a run of
      // them from one sender as one grid. Existing rows stay nil (separate messages) until
      // their messages are fetched again.
      try db.alter(table: "message") { table in
        table.add(column: "groupedId", .integer)
      }
    }

    migrator.registerMigration("user badge") { db in
      // Public badge next to a user's name (Pro or Believer checkmark). Existing rows stay nil
      // until their users are fetched again.
      try db.alter(table: "user") { table in
        table.add(column: "badge", .text)
      }
    }

    migrator.registerMigration("dialog server read cursor") { db in
      // Reading moves `readInboxMaxId` on this device first; this is the cursor the server has
      // confirmed, so a read it has not got survives a relaunch and is pushed later. Every stored
      // cursor came from the server, so nothing starts pending.
      try db.alter(table: "dialog") { table in
        table.add(column: "serverReadInboxMaxId", .integer)
      }
      try db.execute(sql: #"UPDATE "dialog" SET "serverReadInboxMaxId" = "readInboxMaxId""#)
    }

    migrator.registerMigration("lookup indexes and fts text trigger") { db in
      // Chat list: dialogs are joined by chat, so without this SQLite builds an automatic index on
      // every chat list read. Message bundles look up reply threads by parent message. DM chats are
      // looked up by peer, and space member lists by space.
      try db.execute(sql: """
      CREATE INDEX IF NOT EXISTS dialog_chatId_idx ON dialog(chatId);
      CREATE INDEX IF NOT EXISTS chat_parent_idx ON chat(parentChatId, parentMessageId)
        WHERE parentChatId IS NOT NULL;
      CREATE INDEX IF NOT EXISTS chat_peerUserId_idx ON chat(peerUserId) WHERE peerUserId IS NOT NULL;
      CREATE INDEX IF NOT EXISTS member_spaceId_idx ON member(spaceId);
      """)
      // Each of these has a partial twin over the same column (`... IS NOT NULL`) that serves every
      // equality and IN lookup, foreign key checks included. Two b-trees per insert is one too many.
      try db.execute(sql: """
      DROP INDEX IF EXISTS attachment_messageId_idx;
      DROP INDEX IF EXISTS file_profileForUserId_idx;
      """)
      // The FTS sync trigger re-indexed a message's text on every update. Same trigger body as GRDB's
      // synchronized table, fired only by updates that set the indexed text or the rowid: targeted
      // updates (status, revision, resource flags, history pages) no longer touch the index. Full-record
      // saves set every column and still re-index, as before. Nothing writes the rowid under another
      // name (`rowid`, `oid`), which would not fire it. Rebuilding `messageTextFts` with GRDB's
      // `synchronize(withTable:)` would bring back its every-update trigger; recreate this one after.
      try db.execute(sql: """
      DROP TRIGGER IF EXISTS "__messageTextFts_au";
      CREATE TRIGGER "__messageTextFts_au" AFTER UPDATE OF "text", "globalId" ON "message" BEGIN
        INSERT INTO "messageTextFts"("messageTextFts", "rowid", "text") VALUES('delete', old."globalId", old."text");
        INSERT INTO "messageTextFts"("rowid", "text") VALUES (new."globalId", new."text");
      END;
      """)
    }

    migrator.registerMigration("user profile photo graph") { db in
      // The current photo's ID and stripped thumbnail. Sizes download by (user, photo ID, size).
      // Existing rows stay nil, showing the legacy URL, until their users are fetched again.
      try db.alter(table: "user") { table in
        table.add(column: "profilePhotoId", .integer)
        table.add(column: "profileStrippedThumb", .blob)
      }
    }

    migrator.registerMigration("chat auto delete period") { db in
      // Seconds; nil when off. Existing rows fill in from the next chat fetch or chat info update.
      try db.alter(table: "chat") { table in
        table.add(column: "autoDeletePeriod", .integer)
      }
    }

    migrator.registerMigration("photo transparent") { db in
      // Whether some part of the photo is see-through. Existing rows stay nil (not known) until
      // their users and photos are fetched again; the apps read the pixels until then.
      try db.alter(table: "user") { table in
        table.add(column: "profilePhotoTransparent", .boolean)
      }
      try db.alter(table: "photo") { table in
        table.add(column: "transparent", .boolean)
      }
    }

    migrator.registerMigration("media playback positions") { db in
      // Where the user stopped a long video, voice message or audio file, so it continues there.
      // Local to this device; never synced. Keyed by account, as reading places are. `mediaId`
      // tells a replaced file from the one the position was for.
      try db.create(table: "mediaPlaybackPosition") { table in
        table.column("userId", .integer).notNull()
        table.column("chatId", .integer).notNull()
        table.column("messageId", .integer).notNull()
        table.column("mediaId", .integer).notNull()
        table.column("position", .double).notNull()
        table.column("duration", .double).notNull()
        table.column("updatedAt", .datetime).notNull()
        table.primaryKey(["userId", "chatId", "messageId"])
      }
    }

    migrator.registerMigration("per-message acknowledgements") { db in
      try db.rename(table: "acknowledgement", to: "legacyAcknowledgement")
      try db.create(table: "acknowledgement") { table in
        table.column("chatId", .integer).notNull().references("chat", onDelete: .cascade)
        table.column("maxId", .integer).notNull()
        table.column("userId", .integer).notNull()
        table.column("revision", .integer).notNull().defaults(to: 0)
        table.column("cleared", .boolean).notNull().defaults(to: false)
        table.primaryKey(["chatId", "maxId", "userId"])
      }
      try db.execute(sql: """
        INSERT INTO acknowledgement (chatId, maxId, userId, revision, cleared)
        SELECT chatId, maxId, userId, revision, cleared FROM legacyAcknowledgement
        """)
      try db.drop(table: "legacyAcknowledgement")

      // ACK updates can precede their messages, so a required message FK
      // would drop valid off-page updates. Clean up when a cached row goes.
      try db.execute(sql: """
        CREATE TRIGGER deleteMessageAcknowledgements AFTER DELETE ON message
        WHEN OLD.messageId > 0 BEGIN
          DELETE FROM acknowledgement
          WHERE chatId = OLD.chatId AND maxId = OLD.messageId;
        END
        """)
    }

    migrator.registerMigration("chat following bots") { db in
      try db.alter(table: "chat") { table in
        table.add(column: "followingBots", .blob)
      }
    }

    migrator.registerMigration("stickers") { db in
      // The user's sticker library as the server last sent it (`StickerLibrary`), in one row, and the
      // stickers of each pack in it (`GetStickerPackResult`).
      try db.create(table: "stickerLibrary") { table in
        table.primaryKey("id", .integer)
        table.column("payload", .blob).notNull()
      }
      try db.create(table: "stickerPack") { table in
        table.primaryKey("id", .integer)
        table.column("payload", .blob).notNull()
      }
    }

    migrator.registerMigration("gifs") { db in
      // The user's GIFs as the server last sent them (`SavedGifs`) in row 1, and the first page of the
      // Inline library (`SearchGifsResult`) in row 2.
      try db.create(table: "gifList") { table in
        table.primaryKey("id", .integer)
        table.column("payload", .blob).notNull()
      }
    }

    return migrator
  }
}

extension AppDatabase {
  /// Repairs the known legacy presence representation before GRDB records are observed.
  /// `lastOnline` is cache metadata, so an undecodable or out-of-range value safely degrades to unknown.
  @discardableResult
  static func repairInvalidCachedUserPresence(in db: Database) throws -> Int {
    try db.execute(
      sql: """
      UPDATE "user"
      SET "lastOnline" = NULL
      WHERE "lastOnline" IS NOT NULL
        AND (
          typeof("lastOnline") NOT IN ('integer', 'real', 'text')
          OR (typeof("lastOnline") = 'text' AND julianday("lastOnline") IS NULL)
          OR (
            typeof("lastOnline") IN ('integer', 'real')
            AND ("lastOnline" < 0 OR "lastOnline" > 253402300799)
          )
        )
      """
    )
    return db.changesCount
  }
}

// MARK: - Database Configuration

public extension AppDatabase {
  struct LogoutCleanupError: Error, LocalizedError, Sendable, PrivacySafeErrorCategoryProviding {
    enum Phase: String, Equatable, Sendable {
      case openPersistent = "open_persistent"
      case discoverTables = "discover_tables"
      case deleteRows = "delete_rows"
      case resetSequence = "reset_sequence"
      case verifyEmpty = "verify_empty"
      case rotatePassphrase = "rotate_passphrase"
    }

    let phase: Phase
    let table: String?
    let reason: String

    public var errorDescription: String? {
      var details = "phase=\(phase.rawValue)"
      if let table {
        details += " table=\(table)"
      }
      return "Database logout cleanup failed \(details) reason=\(reason)" // l10n-ignore: diagnostics
    }

    public var privacySafeErrorCategory: String {
      "database_cleanup:\(phase.rawValue)"
    }
  }

  /// - parameter base: A base configuration.
  static func makeConfiguration(_ base: Configuration = Configuration()) -> Configuration {
    // Default configuration: prefer the stable database key if available; fall back to legacy "123".
    let passphrase: String = switch DatabaseKeyStore.load() {
      case let .available(key):
        key
      default:
        "123"
    }
    return makeConfiguration(passphrase: passphrase, base)
  }

  static func makeConfiguration(passphrase: String, _ base: Configuration = Configuration()) -> Configuration {
    makeConfiguration(base) { passphrase }
  }

  /// Process-wide SQLite options, applied once before the first connection opens.
  internal static let sqliteProcessConfiguration: Int32 = {
    let result = inline_sqlite_disable_memstatus()
    if result != 0 {
      // SQLite was initialized before the first AppDatabase connection; statistics stay on.
      AppDatabase.log.warning("SQLite memory statistics left on (\(result))")
    }
    return result
  }()

  private static func makeConfiguration(
    _ base: Configuration = Configuration(), passphrase: @escaping @Sendable () -> String
  ) -> Configuration {
    _ = sqliteProcessConfiguration
    var config = base

    // Let short-lived contention between database connections finish instead
    // of turning ordinary reads and writes into SQLITE_BUSY.
    config.busyMode = .timeout(5)

    config.prepareDatabase { db in
      db.trace(options: .statement) { log.trace($0.expandedDescription) }
      try db.usePassphrase(passphrase())
      // SQLCipher decrypts and authenticates every page that misses the cache; the 2 MiB default makes
      // large writes re-decrypt index pages repeatedly. Pages are only allocated as they load.
      try db.execute(sql: db.configuration.readonly ? "PRAGMA cache_size = -4096" : "PRAGMA cache_size = -16384")
      // SQLCipher is built with STAT4: without the planner stability guarantee, a cached statement whose
      // plan probed a bound value against index statistics (most `message` lookups) is recompiled on the
      // first step after that binding changes, which costs ~0.1 ms per execution and defeats caching.
      let qpsg = inline_sqlite_enable_qpsg(db.sqliteConnection)
      if qpsg != 0 { log.error("Failed to enable the query planner stability guarantee (\(qpsg))") }
    }

    return config
  }

  static func authenticated() async throws {
    let key = try requiredDatabaseKey(for: DatabaseKeyStore.getOrCreate())

    if AppDatabase.shared.isPersistent,
       AppDatabase.shared.isCredentialStoragePrepared(for: key)
    {
      return
    }

    if !AppDatabase.shared.isPersistent {
      _ = await promoteSharedToPersistentIfPossible()
      guard AppDatabase.shared.isPersistent else {
        log.error("AppDatabase.authenticated could not promote the in-memory database")
        throw DatabaseCredentialPreparationError.persistentDatabaseUnavailable
      }
    }

    try AppDatabase.shared.changePassphrase(key)
    AppDatabase.shared.markCredentialStoragePrepared(for: key)
  }

  /// Establishes durable database authority and removes stale account projection before credential
  /// authority changes. The post-key and in-transaction generation checks fence a logout that
  /// starts while passphrase preparation is suspended.
  @concurrent
  static func prepareForLogin(
    auth: AuthHandle,
    loginAttempt: AuthLoginAttempt
  ) async throws {
    try await authenticated()
    guard auth.isLoginAttemptCurrent(loginAttempt) else {
      throw AuthStorageError.loginSuperseded
    }
    try await AppDatabase.shared.dbWriter.write { db in
      try prepareLoginDatabase(db, isCurrent: { auth.isLoginAttemptCurrent(loginAttempt) })
    }
    // The local data was just wiped for the new sign-in; renamed copies of older data go with it.
    LostDatabaseKeyRecovery.wipeCopiesWithLocalData(directory: getDatabaseUrl().deletingLastPathComponent())
    log.info("Database prepared for login.")
  }

  /// Adds the new user's minimum projection only after credential authority was durably committed.
  /// A failed projection transaction leaves the already-cleared database empty for safe recovery.
  @concurrent
  static func commitLoginProjection<Result: Sendable>(
    auth: AuthHandle,
    loginAttempt: AuthLoginAttempt,
    writeProjection: @escaping @Sendable (Database) throws -> Result
  ) async throws -> Result {
    try await AppDatabase.shared.dbWriter.write { db in
      try writeLoginProjection(
        db,
        isCurrent: { auth.isLoginAttemptCurrent(loginAttempt) },
        reserveCommit: { auth.reserveLoginCommit(loginAttempt) },
        writeProjection: writeProjection
      )
    }
  }

  internal static func prepareLoginDatabase(
    _ db: Database,
    isCurrent: () -> Bool
  ) throws {
    guard isCurrent() else { throw AuthStorageError.loginSuperseded }
    try clearTables(db)
    guard isCurrent() else { throw AuthStorageError.loginSuperseded }
  }

  internal static func writeLoginProjection<Result>(
    _ db: Database,
    isCurrent: () -> Bool,
    reserveCommit: () -> Bool,
    writeProjection: (Database) throws -> Result
  ) throws -> Result {
    guard isCurrent() else { throw AuthStorageError.loginSuperseded }
    let result = try writeProjection(db)
    guard isCurrent() else { throw AuthStorageError.loginSuperseded }
    guard reserveCommit() else { throw AuthStorageError.loginSuperseded }
    return result
  }

  static func requiredDatabaseKey(
    for availability: DatabaseKeyAvailability
  ) throws -> String {
    switch availability {
      case let .available(key):
        return key
      case .locked:
        log.warning("AppDatabase.authenticated called while keychain is locked")
        throw DatabaseCredentialPreparationError.keychainLocked
      case .notFound:
        log.warning("AppDatabase.authenticated called without database key")
        throw DatabaseCredentialPreparationError.keyUnavailable
      case let .error(status):
        log.error("AppDatabase.authenticated failed to get database key status=\(status)")
        throw DatabaseCredentialPreparationError.keychainFailure(status)
    }
  }

  static func clearDB() throws {
    try AppDatabase.shared.dbWriter.write { db in
      try clearTables(db)
    }
    // Renamed copies of older data go with it: sign-out and Reset Local Data.
    LostDatabaseKeyRecovery.wipeCopiesWithLocalData(directory: getDatabaseUrl().deletingLastPathComponent())

    // Note(@mo): Commented because database file won't be availble for the next user!!!!! If you need this
    // find a way to re-create the database file
    // try deleteDatabaseFile()

    log.info("Database successfully cleared.")
  }

  internal static func clearTables(_ db: Database) throws {
    let ftsTables: Set<String>
    let tables: [String]
    do {
      ftsTables = try ftsTableNamesToSkip(db)
      tables = try String.fetchAll(
        db,
        sql: """
        SELECT name FROM sqlite_master
        WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
        AND name NOT LIKE 'grdb_%'
        """
      )
    } catch {
      throw logoutCleanupError(phase: .discoverTables, error: error)
    }

    for table in tables where !ftsTables.contains(table) {
      do {
        try db.execute(sql: "DELETE FROM \(quotedIdentifier(table))")
      } catch {
        throw logoutCleanupError(phase: .deleteRows, table: table, error: error)
      }
      do {
        try db.execute(sql: "DELETE FROM sqlite_sequence WHERE name = ?", arguments: [table])
      } catch {
        throw logoutCleanupError(phase: .resetSequence, table: table, error: error)
      }
    }

    let ftsVirtualTables = ftsVirtualTableNames(in: ftsTables)
    let verifiableTables = tables.filter { table in
      !ftsTables.contains(table) || ftsVirtualTables.contains(table)
    }
    for table in verifiableTables {
      do {
        let remaining = try Int.fetchOne(
          db,
          sql: "SELECT COUNT(*) FROM \(quotedIdentifier(table))"
        ) ?? 0
        guard remaining == 0 else {
          throw LogoutCleanupError(
            phase: .verifyEmpty,
            table: table,
            reason: "remaining_rows=\(remaining)"
          )
        }
      } catch let error as LogoutCleanupError {
        throw error
      } catch {
        throw logoutCleanupError(phase: .verifyEmpty, table: table, error: error)
      }
    }

    // Account admission fences old work across this reset. Recreate schema
    // metadata only after every account table has been verified empty.
    if tables.contains("sync_removal_revision") {
      do {
        try db.execute(sql: "INSERT INTO sync_removal_revision (id, revision) VALUES (1, 0)")
      } catch {
        throw logoutCleanupError(phase: .deleteRows, table: "sync_removal_revision", error: error)
      }
    }
  }

  private static func ftsTableNamesToSkip(_ db: Database) throws -> Set<String> {
    let virtualTables = try String.fetchAll(
      db,
      sql: """
      SELECT name FROM sqlite_master
      WHERE type = 'table'
      AND lower(sql) LIKE '%using fts%'
      """
    )

    let shadowSuffixes = ["_data", "_idx", "_docsize", "_config", "_content"]
    var names = Set(virtualTables)
    for table in virtualTables {
      for suffix in shadowSuffixes {
        names.insert("\(table)\(suffix)")
      }
    }
    return names
  }

  private static func ftsVirtualTableNames(in skippedNames: Set<String>) -> Set<String> {
    let shadowSuffixes = ["_data", "_idx", "_docsize", "_config", "_content"]
    return Set(skippedNames.filter { name in
      !shadowSuffixes.contains(where: name.hasSuffix)
    })
  }

  private static func logoutCleanupError(
    phase: LogoutCleanupError.Phase,
    table: String? = nil,
    error: any Error
  ) -> LogoutCleanupError {
    LogoutCleanupError(
      phase: phase,
      table: table,
      reason: "\(type(of: error)): \(error.localizedDescription)"
    )
  }

  private static func quotedIdentifier(_ value: String) -> String {
    "\"\(value.replacingOccurrences(of: "\"", with: "\"\""))\""
  }

  static func loggedOut() throws {
    do {
      guard AppDatabase.shared.isPersistent else {
        throw LogoutCleanupError(
          phase: .openPersistent,
          table: nil,
          reason: "persistent database unavailable" // l10n-ignore: diagnostics
        )
      }
      try clearDB()

      do {
        // Reset the database passphrase to a default value
        switch DatabaseKeyStore.getOrCreate() {
          case let .available(key):
            try AppDatabase.shared.changePassphrase(key)
            AppDatabase.shared.markCredentialStoragePrepared(for: key)
          default:
            try AppDatabase.shared.changePassphrase("123")
            AppDatabase.shared.markCredentialStoragePrepared(for: nil)
        }
      } catch {
        throw logoutCleanupError(phase: .rotatePassphrase, error: error)
      }
    } catch {
      log.error(error.localizedDescription, error: error)
      throw error
    }
  }

  /// Logout cleanup can scan and clear every local table and rekey SQLCipher.
  /// Keep that synchronous database work off UI actors while preserving one
  /// awaited, fail-closed completion point for callers.
  @concurrent
  static func loggedOutAsync() async throws {
    try await requirePersistentStorageForLogout()
    try loggedOut()
  }

  /// Returns an opaque proof only after table discovery, deletion, empty verification, and
  /// passphrase rotation have all succeeded for the authoritative logout fence.
  @concurrent
  static func loggedOutAsync(fence: AuthLogoutFence) async throws -> AuthDatabaseCleanupProof {
    try await requirePersistentStorageForLogout()
    try loggedOut()
    return AuthDatabaseCleanupProof(fence: fence)
  }

  /// A logout proof must apply to the on-disk account store, never only to the process-local
  /// fallback used while protected keychain authority is unavailable. If promotion cannot open the
  /// persistent store, fail closed and retain the durable logout marker for a later recovery retry.
  @concurrent
  internal static func requirePersistentStorageForLogout(
    _ database: AppDatabase = AppDatabase.shared,
    promote: @escaping @Sendable () async -> Bool = {
      await AppDatabase.promoteSharedToPersistentIfPossible()
    }
  ) async throws {
    guard database.isPersistent == false else { return }
    _ = await promote()
    guard database.isPersistent else {
      throw LogoutCleanupError(
        phase: .openPersistent,
        table: nil,
        reason: "persistent database unavailable" // l10n-ignore: diagnostics
      )
    }
  }

  /// The key pool connections open with: the raw key literal once the file has a salt. Tests only.
  internal var poolConnectionKey: String? {
    writerLock.withLock { storage }.poolPassphrase?.withLock { $0 }
  }

  internal func changePassphrase(_ passphrase: String) throws {
    let current = writerLock.withLock { storage }
    do {
      if let dbPool = current.writer as? DatabasePool {
        try dbPool.barrierWriteWithoutTransaction { db in
          // Rekey with the raw key derived from the new passphrase and the file's unchanged salt, then
          // publish the salted raw key so new readers skip the KDF. Fall back to the passphrase when the
          // file has no readable salt.
          let salt = SQLCipherRawKey.salt(forDatabaseAt: dbPool.path)
          let rekey = salt.flatMap { SQLCipherRawKey.rekeyLiteral(passphrase: passphrase, salt: $0) }
          let connectionKey = salt.flatMap { SQLCipherRawKey.literal(passphrase: passphrase, salt: $0) }
          try db.changePassphrase(rekey ?? passphrase)
          // Publish the key only after SQLCipher succeeds, while new readers are still excluded.
          current.poolPassphrase?.withLock { $0 = connectionKey ?? passphrase }
          dbPool.invalidateReadOnlyConnections()
        }
      } else if let dbQueue = current.writer as? DatabaseQueue {
        try dbQueue.write { db in
          try db.changePassphrase(passphrase)
        }
      }
    } catch {
      Self.log.error("Failed to change passphrase", error: error)
      throw error
    }
  }
}

public extension AppDatabase {
  private static func databaseFilesOnDisk() -> [URL] {
    let databaseUrl = getDatabaseUrl()
    return [
      databaseUrl,
      URL(fileURLWithPath: "\(databaseUrl.path)-wal"),
      URL(fileURLWithPath: "\(databaseUrl.path)-shm"),
      URL(fileURLWithPath: "\(databaseUrl.path)-journal"),
    ]
  }

  @discardableResult
  static func deleteDatabaseFilesOnDisk() throws -> [URL] {
    let fileManager = FileManager.default
    var deleted: [URL] = []

    for url in databaseFilesOnDisk() {
      guard fileManager.fileExists(atPath: url.path) else { continue }
      try fileManager.removeItem(at: url)
      deleted.append(url)
    }

    if deleted.isEmpty {
      log.warning("Database files not found.")
    } else {
      let names = deleted.map(\.lastPathComponent).joined(separator: ", ")
      log.info("Database files successfully deleted: \(names)")
    }

    return deleted
  }

  static func deleteDatabaseFile() throws {
    try deleteDatabaseFilesOnDisk()
  }
}

// MARK: - Database Access: Reads

public extension AppDatabase {
  /// Provides a read-only access to the database.
  var reader: any GRDB.DatabaseReader {
    dbWriter
  }
}

// MARK: - The database for the application

public extension AppDatabase {
  /// The database for the application
  static let shared: AppDatabase = {
    let database = makeShared()
    database.schedulePlannerStatisticsRefresh()
    return database
  }()

  private static var buildFlavor: String {
    #if DEBUG
    "debug"
    #elseif DEBUG_BUILD
    "debugBuild"
    #else
    "release"
    #endif
  }

  private static func keyStatus(_ availability: DatabaseKeyAvailability) -> String {
    switch availability {
      case .available:
        "available"
      case .locked:
        "locked"
      case .notFound:
        "notFound"
      case let .error(status):
        "error(\(status))"
    }
  }

  internal static func persistentOpenFailure(
    for availability: DatabaseKeyAvailability
  ) -> PersistentStoreOpenFailure? {
    switch availability {
      case .available:
        nil
      case .locked:
        PersistentStoreOpenFailure(
          reason: .keychainLocked,
          disposition: .retryable,
          sqliteCode: nil,
          sqliteExtendedCode: nil
        )
      case .notFound:
        PersistentStoreOpenFailure(
          reason: .keyUnavailable,
          disposition: .terminal,
          sqliteCode: nil,
          sqliteExtendedCode: nil
        )
      case .error:
        PersistentStoreOpenFailure(
          reason: .keychainFailure,
          disposition: .terminal,
          sqliteCode: nil,
          sqliteExtendedCode: nil
        )
    }
  }

  internal static func persistentOpenFailure(
    for error: any Error,
    duringMigration: Bool = false
  ) -> PersistentStoreOpenFailure {
    guard let databaseError = error as? DatabaseError else {
      return PersistentStoreOpenFailure(
        reason: duringMigration ? .migration : .unknown,
        disposition: .terminal,
        sqliteCode: nil,
        sqliteExtendedCode: nil
      )
    }

    let reason: PersistentStoreOpenFailureReason
    let disposition: PersistentStoreOpenFailure.Disposition
    switch databaseError.resultCode {
      case .SQLITE_BUSY:
        reason = .databaseBusy
        disposition = .retryable
      case .SQLITE_LOCKED:
        reason = .databaseLocked
        disposition = .retryable
      case .SQLITE_FULL:
        reason = .databaseFull
        disposition = .terminal
      case .SQLITE_READONLY:
        reason = .databaseReadOnly
        disposition = .terminal
      case .SQLITE_CANTOPEN:
        reason = .databaseCannotOpen
        disposition = .terminal
      case .SQLITE_IOERR:
        reason = .databaseIO
        disposition = .terminal
      case .SQLITE_CORRUPT, .SQLITE_NOTADB:
        reason = .databaseUnreadable
        disposition = .terminal
      default:
        reason = duringMigration ? .migration : .unknown
        disposition = .terminal
    }
    return PersistentStoreOpenFailure(
      reason: reason,
      disposition: disposition,
      sqliteCode: Int32(databaseError.resultCode.rawValue),
      sqliteExtendedCode: Int32(databaseError.extendedResultCode.rawValue)
    )
  }

  /// A failed passphrase probe cannot prove corruption while the authoritative
  /// database key is unavailable. Preserve the key-authority classification so
  /// a normal protected-data delay never becomes a terminal database reset.
  internal static func persistentOpenFailure(
    afterExhaustingCandidatesWith keyAvailability: DatabaseKeyAvailability,
    authoritativeKeyError: (any Error)? = nil,
    lastError: (any Error)?
  ) -> PersistentStoreOpenFailure {
    if let keyFailure = persistentOpenFailure(for: keyAvailability) {
      // Keep what SQLite said about the legacy passphrases: lost-key recovery needs to know the file
      // was read and rejected them, not that it was busy or could not be read.
      let databaseError = lastError as? DatabaseError
      return PersistentStoreOpenFailure(
        reason: keyFailure.reason,
        disposition: keyFailure.disposition,
        sqliteCode: databaseError.map { Int32($0.resultCode.rawValue) },
        sqliteExtendedCode: databaseError.map { Int32($0.extendedResultCode.rawValue) }
      )
    }
    if let authoritativeKeyError {
      return persistentOpenFailure(for: authoritativeKeyError, duringMigration: true)
    }
    if let lastError {
      return persistentOpenFailure(for: lastError)
    }
    return PersistentStoreOpenFailure(
      reason: .unknown,
      disposition: .terminal,
      sqliteCode: nil,
      sqliteExtendedCode: nil
    )
  }

  private static func getDatabaseUrl() -> URL {
    do {
      let fileManager = FileManager.default
      let appSupportURL = try fileManager.url(
        for: .applicationSupportDirectory, in: .userDomainMask,
        appropriateFor: nil, create: false
      )

      let directory =
        if let userProfile = ProjectConfig.userProfile {
          "Database_\(userProfile)"
        } else {
          "Database"
        }

      let directoryURL = appSupportURL.appendingPathComponent(directory, isDirectory: true)
      try fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)

      // Open or create the database
      //            #if DEBUG
      //            let databaseURL = directoryURL.appendingPathComponent("db_dev.sqlite")
      //            #else
      return directoryURL.appendingPathComponent("db.sqlite")
      //            #endif

    } catch {
      log.error("Failed to resolve database path", error: error)
      fatalError("Failed to resolve database path \(error)")
    }
  }

  private static func makeShared() -> AppDatabase {
    // Legacy singleton consumers in package tests must never open the user's
    // application database or request its encryption key. Individual tests
    // should still inject their own real GRDB writer for state isolation.
    if TestProcess.isRunning {
      do {
        return try AppDatabase(DatabaseQueue(configuration: makeConfiguration(passphrase: "test-only")))
      } catch {
        fatalError("Unable to initialize test database: \(error)")
      }
    }
    #if DEBUG
    // The macOS perf harness runs on a throwaway file database: a pool like the app's own, so reads
    // and storage admission behave as in production, seeded with synthetic chats before anything
    // reads it. The profile's own database is never opened.
    if PerfHarnessFixture.isRequested {
      do {
        let directory = FileManager.default.temporaryDirectory
          .appendingPathComponent(PerfHarnessFixture.databaseDirectoryName, isDirectory: true)
        try? FileManager.default.removeItem(at: directory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let pool = try DatabasePool(
          path: directory.appendingPathComponent("db.sqlite").path,
          configuration: makeConfiguration(passphrase: "perf-harness")
        )
        let database = try AppDatabase(pool)
        PerfHarnessFixture.seed(database)
        return database
      } catch {
        fatalError("Unable to initialize perf harness database: \(error)")
      }
    }
    #endif
    #if DEBUG
    // The iOS ChatList harness runs on an in-memory database: the app's own
    // database is never opened, and realtime never starts without persistent storage.
    if CommandLine.arguments.contains("--chatlist-harness") || CommandLine.arguments.contains("--peerinfo-harness") {
      do {
        return try AppDatabase(DatabaseQueue(configuration: makeConfiguration(passphrase: "chatlist-harness")))
      } catch {
        fatalError("Unable to initialize harness database: \(error)")
      }
    }
    #endif
    let startedAt = Date()
    let sharedSpan = PerformanceTrace.begin("DatabaseMakeShared", category: .launch)
    defer { sharedSpan.end() }

    let pathSpan = PerformanceTrace.begin("DatabaseResolvePath", category: .launch)
    let databaseUrl = getDatabaseUrl()
    pathSpan.end()
    let databasePath = databaseUrl.path
    // One key answer per launch: read with a database in place, read or added without one. Putting back a database
    // moved aside by lost-key recovery, creating a new one and the candidates below all use it.
    let keySpan = PerformanceTrace.begin("DatabaseKeyLoad", category: .launch)
    let launch = LostDatabaseKeyRecovery.launchAtStart(directory: databaseUrl.deletingLastPathComponent())
    let keyAvailability = launch.key
    keySpan.end()
    let fileManager = FileManager.default
    let fileExists = fileManager.fileExists(atPath: databasePath)
    var finalAdmission: PersistentStoreAdmission?
    var candidateAttempts = 0
    var lastCandidateLabel = "none"
    defer {
      if let finalAdmission {
        PersistentStoreStartupDiagnostics.report(
          admission: finalAdmission,
          durationMs: PerformanceTrace.elapsedMilliseconds(since: startedAt),
          fileExistedAtStart: fileExists,
          candidateAttempts: candidateAttempts,
          lastCandidateLabel: lastCandidateLabel
        )
      }
    }

    func admit(_ database: AppDatabase) -> AppDatabase {
      finalAdmission = database.persistentStoreAdmission
      // Before any view resolves a cached media path under the scoped root.
      if database.isPersistent {
        LegacyMediaCacheMigration.runIfNeeded(database: database)
        MediaCacheSweep.scheduleIfDue(database: database)
        #if os(iOS)
        LostDatabaseKeyRecovery.databaseDidOpen(directory: databaseUrl.deletingLastPathComponent())
        #endif
      }
      return database
    }

    var pathForLog = databasePath
    pathForLog.replace(" ", with: "\\ ")
    log.debug("Database path: \(pathForLog)")
    log.info(
      "Database config: build=\(buildFlavor)" +
        " profile=\(ProjectConfig.userProfile ?? "default")" +
        " keyAccount=\(DatabaseKeyStore.expectedKeychainAccount())" +
        " keyStatus=\(keyStatus(keyAvailability))" +
        " fileExists=\(fileExists ? 1 : 0)"
    )
    #if !DEBUG_BUILD
    if ProjectConfig.userProfile == "devbuild" {
      log
        .error(
          "DevBuild profile is active without DEBUG_BUILD; build devbuilds through scripts/macos/build-local-app.sh"
        )
    }
    #endif

    func openPersistent(
      passphrase: String,
      candidateLabel: String
    ) throws -> AppDatabase {
      candidateAttempts += 1
      lastCandidateLabel = candidateLabel
      let span = PerformanceTrace.begin("DatabaseOpenPersistent", category: .launch)
      do {
        let db = try AppDatabase(path: databasePath, passphrase: passphrase)
        span.end("success=1")
        return db
      } catch {
        span.end("success=0")
        throw error
      }
    }

    func openInMemory(after failure: PersistentStoreOpenFailure) -> AppDatabase {
      do {
        // Prefer dbKey if available; fall back to legacy.
        let passphrase: String = switch DatabaseKeyStore.load() {
          case let .available(key):
            key
          default:
            "123"
        }
        let dbQueue = try DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: passphrase))
        let database = try AppDatabase(dbQueue)
        database.recordPersistentOpenFailure(failure)
        return database
      } catch {
        // At this point we have no choice but to crash
        fatalError("Completely unable to initialize in-memory database: \(error)")
      }
    }

    // If the database file doesn't exist yet, only create it when the keychain is available.
    if fileExists == false {
      switch keyAvailability {
        case let .available(key):
          guard launch.mayCreateDatabase else {
            // A renamed database may still open with this key, after a failed put-back or for a reason that may pass.
            // A new empty one would sit beside it; the next promotion tries again.
            return admit(openInMemory(after: PersistentStoreOpenFailure(
              reason: .unknown,
              disposition: .retryable,
              sqliteCode: nil,
              sqliteExtendedCode: nil
            )))
          }
          do {
            return try admit(openPersistent(passphrase: key, candidateLabel: "new_db_key"))
          } catch {
            log.error("Failed to create persistent database with dbKey; using in-memory", error: error)
            return admit(openInMemory(after: persistentOpenFailure(for: error, duringMigration: true)))
          }
        case .locked:
          log.warning("Keychain locked; using in-memory database until credentials are available")
          return admit(openInMemory(after: persistentOpenFailure(
            afterExhaustingCandidatesWith: .locked,
            lastError: nil
          )))
        case .notFound:
          log.warning("No database key available; using in-memory database")
          return admit(openInMemory(after: persistentOpenFailure(
            afterExhaustingCandidatesWith: .notFound,
            lastError: nil
          )))
        case let .error(status):
          log.warning("Database key creation failed; using in-memory database")
          return admit(openInMemory(after: persistentOpenFailure(
            afterExhaustingCandidatesWith: .error(status: status),
            lastError: nil
          )))
      }
    }

    let dbKey: String? = switch keyAvailability {
      case let .available(key):
        key
      default:
        nil
    }

    let token = Auth.shared.getToken()

    var candidates: [(label: String, passphrase: String)] = []
    if let dbKey {
      candidates.append((label: "dbKey", passphrase: dbKey))
    }
    if let token, token != dbKey {
      candidates.append((label: "token", passphrase: token)) // l10n-ignore: diagnostics
    }
    candidates.append((label: "legacy123", passphrase: "123"))

    var authoritativeKeyError: (any Error)?
    var lastError: (any Error)?

    for candidate in candidates {
      do {
        let opened = try openPersistent(
          passphrase: candidate.passphrase,
          candidateLabel: candidate.label
        )

        // Migrate legacy DB encryption (token / "123") to dbKey once we can.
        if candidate.label != "dbKey" {
          switch DatabaseKeyStore.getOrCreate() {
            case let .available(newKey) where newKey != candidate.passphrase:
              do {
                try opened.changePassphrase(newKey)
                return try admit(openPersistent(passphrase: newKey, candidateLabel: "rotated_db_key"))
              } catch {
                log.error("Failed to rotate DB passphrase to dbKey; continuing with legacy key", error: error)
              }
            default:
              break
          }
        }

        return admit(opened)
      } catch {
        if candidate.label == "dbKey" {
          authoritativeKeyError = error
        }
        lastError = error
        continue
      }
    }

    // IMPORTANT: Do not delete the database file here.
    // A transient keychain failure (or auth token unavailable at launch) must not cause data loss.
    if let lastError {
      log.error("Failed to open persistent database; using in-memory fallback", error: lastError)
    } else {
      log.error("Failed to open persistent database; using in-memory fallback")
    }
    return admit(openInMemory(after: persistentOpenFailure(
      afterExhaustingCandidatesWith: keyAvailability,
      authoritativeKeyError: authoritativeKeyError,
      lastError: lastError
    )))
  }

  /// If `AppDatabase.shared` was initialized while the keychain was unavailable (common on iOS before
  /// first unlock), it may have fallen back to an in-memory database. This method attempts to reopen
  /// the persistent database and swap `shared`'s writer in-place so callers that hold on to the
  /// `AppDatabase` instance can recover without a process restart.
  ///
  /// Note: any observers that captured the old `DatabaseReader`/`DatabaseWriter` instance directly
  /// (e.g. GRDB `ValueObservation.publisher(in:)`) must be created *after* this promotion runs.
  internal func promoteToPersistentIfPossible(
    reopeningWith reopen: @escaping @Sendable () -> AppDatabase
  ) async -> Bool {
    await Self.promoteToPersistentIfPossible(self, reopenStorage: { self.reopenedStorage(with: reopen) })
  }

  private func reopenedStorage(with reopen: () -> AppDatabase) -> Storage? {
    let reopened = reopen()
    switch reopened.persistentStoreAdmission {
      case .ready:
        return reopened.writerLock.withLock { reopened.storage }
      case let .retryable(failure), let .terminal(failure):
        recordPersistentOpenFailure(failure)
        return nil
    }
  }

  @discardableResult
  static func promoteToPersistentIfPossible(
    _ db: AppDatabase,
    reopenWriter: @escaping @Sendable () -> (any DatabaseWriter)?
  ) async -> Bool {
    await promoteToPersistentIfPossible(db, reopenStorage: { reopenWriter().map { Storage(writer: $0) } })
  }

  private static func promoteToPersistentIfPossible(
    _ db: AppDatabase,
    reopenStorage: @escaping @Sendable () -> Storage?
  ) async -> Bool {
    // Already persistent.
    if db.dbWriter is DatabasePool {
      return false
    }

    return await Task.detached(priority: .userInitiated) {
      // Serialize reopen attempts so a later completion cannot replace an already-rekeyed pool.
      db.promotionLock.withLock {
        guard !db.isPersistent, let storage = reopenStorage(), storage.writer is DatabasePool else {
          return false
        }
        db.swapStorage(storage)
        log.info("Promoted in-memory database to persistent database writer")
        return true
      }
    }.value
  }

  @discardableResult
  static func promoteSharedToPersistentIfPossible() async -> Bool {
    let database = shared
    guard !database.isPersistent else { return false }
    #if os(iOS)
    let app = await LostDatabaseKeyRecovery.currentAppState()
    #endif
    return await promoteToPersistentIfPossible(database, reopenStorage: {
      if LostDatabaseKeyRecovery.isKeyStillMissing(after: database.persistentStoreAdmission) {
        // Opening the same file again would fail the same way.
        #if os(iOS)
        guard LostDatabaseKeyRecovery.recover(
          admission: database.persistentStoreAdmission,
          directory: getDatabaseUrl().deletingLastPathComponent(),
          app: app,
          environment: LostDatabaseKeyRecovery.live
        ) else { return nil }
        #else
        return nil
        #endif
      }
      return database.reopenedStorage(with: makeShared)
    })
  }

  /// Shared in-memory DB used as the default SwiftUI environment fallback.
  /// Keeping this cached avoids repeated in-memory database bootstrap work.
  static let environmentDefault = makeInMemory(passphrase: "123")

  private static func makeInMemory(passphrase: String) -> AppDatabase {
    do {
      let dbQueue = try DatabaseQueue(
        configuration: AppDatabase.makeConfiguration(passphrase: passphrase)
      )
      return try AppDatabase(dbQueue)
    } catch {
      fatalError("Unable to initialize in-memory database: \(error)")
    }
  }

  /// Creates an empty database for SwiftUI previews
  static func empty() -> AppDatabase {
    // For preview/test in-memory DBs we use the legacy passphrase directly and
    // avoid keychain reads on this hot path.
    makeInMemory(passphrase: "123")
  }

  static func emptyWithSpaces() -> AppDatabase {
    let db = AppDatabase.empty()
    do {
      try db.dbWriter.write { db in
        let space1 = Space(name: "Space X", date: Date.now)
        let space2 = Space(name: "Space Y", date: Date.now)
        let space3 = Space(name: "Space Z", date: Date.now)

        try space1.insert(db)
        try space2.insert(db)
        try space3.insert(db)
      }
    } catch {}
    return db
  }

  static func emptyWithChat() -> AppDatabase {
    let db = AppDatabase.empty()
    do {
      try db.dbWriter.write { db in
        let chat = Chat(id: 1_234, date: Date.now, type: .thread, title: String(localized: "Main"), spaceId: nil)

        try chat.insert(db)
      }
    } catch {}
    return db
  }

  /// Used for previews
  static func populated() -> AppDatabase {
    let db = AppDatabase.empty()

    // Populate with test data
    try! db.dbWriter.write { db in
      // Create test users
      let users: [User] = [
        User(
          id: 1, email: "current@example.com", firstName: "Current", lastName: "User",
          username: "current"
        ),
        User(
          id: 2, email: "alice@example.com", firstName: "Alice", lastName: "Smith",
          username: "alice"
        ),
        User(id: 3, email: "bob@example.com", firstName: "Bob", lastName: "Jones", username: "bob"),
        User(
          id: 4, email: "carol@example.com", firstName: "Carol", lastName: "Wilson",
          username: "carol"
        ),
      ]
      try users.forEach { try $0.save(db) }

      // Create test spaces
      let spaces: [Space] = [
        Space(id: 1, name: "Engineering", date: Date(), creator: true),
        Space(id: 2, name: "Design", date: Date(), creator: true),
      ]
      try spaces.forEach { try $0.save(db) }

      // Create test chats (both DMs and threads)
      let chats: [Chat] = [
        // DM chats
        Chat(id: 1, date: Date(), type: .privateChat, title: nil, spaceId: nil, peerUserId: 2),
        Chat(id: 2, date: Date(), type: .privateChat, title: nil, spaceId: nil, peerUserId: 3),

        // Thread chats
        Chat(id: 3, date: Date(), type: .thread, title: String(localized: "General"), spaceId: 1),
        Chat(id: 4, date: Date(), type: .thread, title: String(localized: "Random"), spaceId: 1),
        Chat(id: 5, date: Date(), type: .thread, title: String(localized: "Design System"), spaceId: 2),
      ]
      try chats.forEach { try $0.save(db) }

      // Create test messages
      let messages: [Message] = [
        // Messages in DM with Alice
        Message(
          messageId: 1, fromId: 1, date: Date().addingTimeInterval(-3_600), text: "Hey Alice!",
          peerUserId: 2, peerThreadId: nil, chatId: 1, out: true
        ),
        Message(
          messageId: 2, fromId: 2, date: Date().addingTimeInterval(-3_500),
          text: "Hi there! How are you?", peerUserId: 2, peerThreadId: nil, chatId: 1
        ),
        Message(
          messageId: 3, fromId: 1, date: Date().addingTimeInterval(-3_400),
          text: "I'm good! Just checking out the new chat app.", peerUserId: 2, peerThreadId: nil,
          chatId: 1, out: true
        ),

        // Messages in Engineering/General thread
        Message(
          messageId: 1, fromId: 1, date: Date().addingTimeInterval(-7_200),
          text: "Welcome to the Engineering space!", peerUserId: nil, peerThreadId: 3, chatId: 3,
          out: true
        ),
        Message(
          messageId: 2, fromId: 2, date: Date().addingTimeInterval(-7_100),
          text: "Thanks! Excited to be here.", peerUserId: nil, peerThreadId: 3, chatId: 3
        ),
        Message(
          messageId: 3, fromId: 3, date: Date().addingTimeInterval(-7_000),
          text: "Let's build something awesome!", peerUserId: nil, peerThreadId: 3, chatId: 3
        ),
      ]
      try messages.forEach { try $0.save(db) }

      // Create dialogs for quick access
      let dialogs: [Dialog] = [
        // DM dialogs
        Dialog(id: 2, peerUserId: 2, spaceId: nil), // Dialog with Alice
        Dialog(id: 3, peerUserId: 3, spaceId: nil), // Dialog with Bob

        // Thread dialogs
        Dialog(id: -3, peerThreadId: 3, spaceId: 1), // Engineering/General
        Dialog(id: -4, peerThreadId: 4, spaceId: 1), // Engineering/Random
        Dialog(id: -5, peerThreadId: 5, spaceId: 2), // Design/Design System
      ]
      try dialogs.forEach { try $0.save(db) }
    }

    return db
  }
}
