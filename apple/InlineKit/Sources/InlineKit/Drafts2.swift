import Auth
import Foundation
import GRDB
import InlineProtocol
import Logger

public struct Drafts2Attachment: Codable, Sendable {
  public var id: String
  public var media: FileMediaItem
  public var createdAt: Int64

  public init(id: String, media: FileMediaItem, createdAt: Int64 = Drafts2.nowSeconds()) {
    self.id = id
    self.media = media
    self.createdAt = createdAt
  }
}

public struct Drafts2Snapshot: Sendable {
  public var peer: Peer
  public var text: String
  public var entities: MessageEntities?
  public var attachments: [Drafts2Attachment]
  public var revision: Int64
  public var updatedAt: Int64

  public var isEmpty: Bool {
    text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty
  }

  public init(
    peer: Peer,
    text: String = "",
    entities: MessageEntities? = nil,
    attachments: [Drafts2Attachment] = [],
    revision: Int64 = 0,
    updatedAt: Int64 = Drafts2.nowSeconds()
  ) {
    self.peer = peer
    self.text = text
    self.entities = entities
    self.attachments = attachments
    self.revision = revision
    self.updatedAt = updatedAt
  }
}

public struct Drafts2SendSnapshot: Sendable {
  public var text: String?
  public var entities: MessageEntities?
  public var mediaItems: [FileMediaItem]

  public init(text: String?, entities: MessageEntities?, mediaItems: [FileMediaItem]) {
    self.text = text
    self.entities = entities
    self.mediaItems = mediaItems
  }
}

/// A draft's text and formatting, without its attachments.
public struct Drafts2Text: Equatable, Sendable {
  public var text: String
  public var entities: MessageEntities?

  public init(text: String, entities: MessageEntities? = nil) {
    self.text = text
    self.entities = entities
  }

  var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

public enum Drafts2AttachmentResult: Sendable {
  case pending(pendingId: String)
  case success(pendingId: String, attachment: Drafts2Attachment)
  case failure(pendingId: String, message: String)
  case cancelled(pendingId: String)
}

public typealias Drafts2AttachmentCompletion = @MainActor @Sendable (Drafts2AttachmentResult) -> Void

struct Drafts2AttachmentBlob: Codable, Sendable, DatabaseValueConvertible {
  var attachments: [Drafts2Attachment]

  var databaseValue: DatabaseValue {
    do {
      return try JSONEncoder().encode(self).databaseValue
    } catch {
      Log.shared.error("Failed to encode Drafts2 attachments", error: error)
      return DatabaseValue.null
    }
  }

  static func fromDatabaseValue(_ dbValue: DatabaseValue) -> Drafts2AttachmentBlob? {
    guard let data = Data.fromDatabaseValue(dbValue) else { return nil }

    do {
      return try JSONDecoder().decode(Drafts2AttachmentBlob.self, from: data)
    } catch {
      Log.shared.error("Failed to decode Drafts2 attachments", error: error)
      return nil
    }
  }
}

struct Drafts2Row: Codable, FetchableRecord, PersistableRecord, TableRecord, Sendable {
  static let databaseTableName = "draft2"

  var peerKey: String
  var text: String
  var entities: MessageEntities?
  var attachments: Drafts2AttachmentBlob?
  var updatedAt: Int64
  var revision: Int64

  enum Columns {
    static let peerKey = Column(CodingKeys.peerKey)
    static let revision = Column(CodingKeys.revision)
  }

  init(snapshot: Drafts2Snapshot) {
    peerKey = snapshot.peer.toString()
    text = snapshot.text
    entities = Drafts2.normalizedEntities(snapshot.entities)
    attachments = snapshot.attachments.isEmpty ? nil : Drafts2AttachmentBlob(attachments: snapshot.attachments)
    updatedAt = snapshot.updatedAt
    revision = snapshot.revision
  }

  func snapshot(peer: Peer) -> Drafts2Snapshot {
    Drafts2Snapshot(
      peer: peer,
      text: text,
      entities: Drafts2.normalizedEntities(entities),
      attachments: attachments?.attachments ?? [],
      revision: revision,
      updatedAt: updatedAt
    )
  }
}

private enum Drafts2PersistenceOperation: Sendable {
  case save(Drafts2Row, AuthAccountMutationToken?)
  case clear(peerKey: String, revision: Int64, AuthAccountMutationToken?)

  var peerKey: String {
    switch self {
      case let .save(row, _):
        row.peerKey
      case let .clear(peerKey, _, _):
        peerKey
    }
  }

  var revision: Int64 {
    switch self {
      case let .save(row, _):
        row.revision
      case let .clear(_, revision, _):
        revision
    }
  }

  var mutationToken: AuthAccountMutationToken? {
    switch self {
      case let .save(_, token), let .clear(_, _, token): token
    }
  }
}

private final class Drafts2PersistenceWriter: @unchecked Sendable {
  private let database: AppDatabase
  private let auth: AuthHandle?
  private let log = Log.scoped("Drafts2PersistenceWriter")
  private let lock = NSLock()
  private let queue = DispatchQueue(label: "chat.inline.Drafts2.persistence", qos: .utility)

  private var pending: [String: Drafts2PersistenceOperation] = [:]
  private var isDraining = false

  init(database: AppDatabase, auth: AuthHandle?) {
    self.database = database
    self.auth = auth
  }

  func save(_ row: Drafts2Row) {
    guard let token = mutationTokenIfAllowed() else { return }
    enqueue(.save(row, token))
  }

  func clear(peerKey: String, revision: Int64) {
    guard let token = mutationTokenIfAllowed() else { return }
    enqueue(.clear(peerKey: peerKey, revision: revision, token))
  }

  func flushBlocking() {
    queue.sync {
      drain()
    }
  }

  func flush() async {
    await withCheckedContinuation { continuation in
      queue.async { [weak self] in
        self?.drain()
        continuation.resume()
      }
    }
  }

  private func enqueue(_ operation: Drafts2PersistenceOperation) {
    var shouldStartDrain = false

    lock.lock()
    if let existing = pending[operation.peerKey], existing.revision > operation.revision {
      lock.unlock()
      return
    }
    pending[operation.peerKey] = operation
    if !isDraining {
      isDraining = true
      shouldStartDrain = true
    }
    lock.unlock()

    if shouldStartDrain {
      queue.async { [weak self] in
        self?.drain()
      }
    }
  }

  private func drain() {
    while true {
      let operations = nextBatch()
      guard !operations.isEmpty else { return }
      write(operations)
    }
  }

  private func nextBatch() -> [Drafts2PersistenceOperation] {
    lock.lock()
    defer { lock.unlock() }

    guard !pending.isEmpty else {
      isDraining = false
      return []
    }

    let operations = Array(pending.values)
    pending.removeAll()
    return operations
  }

  private func write(_ operations: [Drafts2PersistenceOperation]) {
    do {
      try database.dbWriter.write { db in
        for operation in operations {
          if let token = operation.mutationToken {
            try auth?.validateAccountMutation(token)
          }
          let existing = try Drafts2Row.fetchOne(db, key: operation.peerKey)
          guard (existing?.revision ?? 0) <= operation.revision else { continue }

          switch operation {
            case let .save(row, _):
              try row.save(db)
            case let .clear(peerKey, _, _):
              try Drafts2Row.filter(Drafts2Row.Columns.peerKey == peerKey).deleteAll(db)
          }
        }
      }
    } catch {
      log.error("Failed to persist Drafts2 batch", error: error)
    }
  }

  /// Outer optional distinguishes test/no-auth operation admission from rejected production work.
  private func mutationTokenIfAllowed() -> AuthAccountMutationToken?? {
    guard let auth else { return .some(nil) }
    guard let token = try? auth.beginAccountMutation() else { return nil }
    return .some(token)
  }
}

public final class Drafts2: @unchecked Sendable {
  private let database: AppDatabase
  private let writer: Drafts2PersistenceWriter
  private let auth: AuthHandle?
  private let log = Log.scoped("Drafts2")
  private let stateQueue = DispatchQueue(label: "chat.inline.Drafts2.state")
  private var loadedPeerKeys: Set<String> = []
  private var cache: [String: Drafts2Snapshot] = [:]
  private var latestRevisionByPeerKey: [String: Int64] = [:]
  private var pendingAttachmentIdsByPeerKey: [String: Set<String>] = [:]
  private var pendingAttachmentTasks: [String: Task<Void, Never>] = [:]
  private var attachmentObservers: [String: [UUID: Drafts2AttachmentCompletion]] = [:]
  private var textsBeforeEdit: [String: Drafts2Text] = [:]

  public static let shared = Drafts2(auth: Auth.shared.handle)

  public init(database: AppDatabase = .shared, auth: AuthHandle? = nil) {
    self.database = database
    self.auth = auth
    self.writer = Drafts2PersistenceWriter(database: database, auth: auth)
  }

  public static func nowSeconds() -> Int64 {
    Int64(Date().timeIntervalSince1970)
  }

  public static func normalizedEntities(_ entities: MessageEntities?) -> MessageEntities? {
    guard let entities, !entities.entities.isEmpty else { return nil }
    return entities
  }

  public func cached(peer: Peer) -> Drafts2Snapshot? {
    let peerKey = peer.toString()
    return stateQueue.sync {
      cache[peerKey]
    }
  }

  public func load(peer: Peer, legacyDraftMessage: InlineProtocol.DraftMessage? = nil) -> Drafts2Snapshot? {
    let peerKey = peer.toString()
    let loadedSnapshot = stateQueue.sync { () -> (loaded: Bool, snapshot: Drafts2Snapshot?) in
      (loadedPeerKeys.contains(peerKey), cache[peerKey])
    }
    if loadedSnapshot.loaded {
      return loadedSnapshot.snapshot
    }

    let row = try? database.dbWriter.read { db in
      try Drafts2Row.fetchOne(db, key: peerKey)
    }
    if let row {
      let snapshot = row.snapshot(peer: peer)
      markLoaded(snapshot, peerKey: peerKey)
      return snapshot
    }

    if let legacyDraftMessage,
       !legacyDraftMessage.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
      let snapshot = Drafts2Snapshot(
        peer: peer,
        text: legacyDraftMessage.text,
        entities: legacyDraftMessage.hasEntities ? legacyDraftMessage.entities : nil,
        revision: nextRevision(peerKey: peerKey),
        updatedAt: Self.nowSeconds()
      )
      markLoaded(snapshot, peerKey: peerKey)
      persist(snapshot)
      return snapshot
    }

    stateQueue.sync {
      loadedPeerKeys.insert(peerKey)
      latestRevisionByPeerKey[peerKey] = latestRevisionByPeerKey[peerKey] ?? 0
    }
    return nil
  }

  /// Saving the text the loaded draft already holds (a compose leaving a chat it did not
  /// edit) returns the current revision and writes nothing.
  @discardableResult
  public func updateText(peer: Peer, text: String) -> Int64 {
    if let revision = unchangedTextRevision(peer: peer, text: text) {
      return revision
    }
    let snapshot = stage(peer: peer) { draft in
      draft.text = text
      if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        draft.entities = nil
      }
    }
    persist(snapshot)
    return snapshot.revision
  }

  /// Keeps the text a composer held when editing a sent message took its place. The draft itself holds
  /// the edit from then on, so both survive leaving the chat and quitting. Attachments stay in the draft.
  public func keepTextBeforeEdit(peer: Peer, _ text: Drafts2Text) {
    let key = Self.beforeEditKey(peer)
    // A copy an earlier edit left behind is newer to the store than this process knows.
    let stored = storedTextBeforeEdit(key: key)?.revision ?? 0
    let revision = stateQueue.sync { () -> Int64 in
      textsBeforeEdit[key] = text.isEmpty ? nil : text
      let next = max(latestRevisionByPeerKey[key] ?? 0, stored) + 1
      latestRevisionByPeerKey[key] = next
      return next
    }
    guard !text.isEmpty else {
      persistEmpty(peerKey: key, revision: revision)
      return
    }
    var row = Drafts2Row(snapshot: Drafts2Snapshot(
      peer: peer, text: text.text, entities: text.entities, revision: revision, updatedAt: Self.nowSeconds()
    ))
    row.peerKey = key
    writer.save(row)
  }

  /// The text kept by `keepTextBeforeEdit`, once: the edit is over and the composer has it back.
  public func takeTextBeforeEdit(peer: Peer) -> Drafts2Text? {
    let key = Self.beforeEditKey(peer)
    let cached = stateQueue.sync { textsBeforeEdit.removeValue(forKey: key) }
    let stored = storedTextBeforeEdit(key: key)
    guard cached != nil || stored != nil else { return nil }
    let revision = stateQueue.sync { () -> Int64 in
      let next = max(latestRevisionByPeerKey[key] ?? 0, stored?.revision ?? 0) + 1
      latestRevisionByPeerKey[key] = next
      return next
    }
    persistEmpty(peerKey: key, revision: revision)
    return cached ?? stored.map { Drafts2Text(text: $0.text, entities: Self.normalizedEntities($0.entities)) }
  }

  private func storedTextBeforeEdit(key: String) -> Drafts2Row? {
    // The store is read once per key: after that this process wrote whatever it holds.
    guard stateQueue.sync(execute: { loadedPeerKeys.insert(key).inserted }) else { return nil }
    return try? database.dbWriter.read { db in try Drafts2Row.fetchOne(db, key: key) }
  }

  /// A row of its own beside the peer's draft.
  private static func beforeEditKey(_ peer: Peer) -> String {
    "\(peer.toString()):before-edit"
  }

  @discardableResult
  public func updateEntities(peer: Peer, entities: MessageEntities?, forRevision revision: Int64) -> Bool {
    let staged = stateQueue.sync { () -> (snapshot: Drafts2Snapshot, changed: Bool)? in
      let peerKey = peer.toString()
      guard var draft = cache[peerKey], draft.revision == revision else { return nil }
      let normalized = Self.normalizedEntities(entities)
      guard draft.entities != normalized else { return (draft, false) }
      draft.entities = normalized
      draft.updatedAt = Self.nowSeconds()
      cache[peerKey] = draft
      return (draft, true)
    }

    guard let staged else { return false }
    if staged.changed {
      persist(staged.snapshot)
    }
    return true
  }

  @discardableResult
  public func appendAttachment(peer: Peer, media: FileMediaItem, id: String? = nil) -> Drafts2Attachment {
    let attachment = Drafts2Attachment(id: id ?? media.getItemUniqueId(), media: media)
    let snapshot = stage(peer: peer) { draft in
      draft.attachments.removeAll { $0.id == attachment.id }
      draft.attachments.append(attachment)
    }
    persist(snapshot)
    // Removal cancels by attachment ID, which must then be the upload's.
    if attachment.id == media.getItemUniqueId() { Self.startEarlyUpload(media) }
    return attachment
  }

  /// Adds a decoded image. Pass `sourceURL` when the image came from a file: the photo is then
  /// prepared from the file itself, which keeps it available for sending as the original.
  @discardableResult
  public func addImage(
    peer: Peer,
    image: PlatformImage,
    sourceURL: URL? = nil,
    onComplete: Drafts2AttachmentCompletion? = nil
  ) -> String {
    startMaterialization(peer: peer, prefix: "pending_photo") {
      try await AttachmentMediaMaterializer.image(image, sourceURL: sourceURL)
    } onComplete: { result in
      onComplete?(result)
    }
  }

  /// Adds a photo from its encoded source without decoding it on the caller's side.
  @discardableResult
  public func addPhoto(
    peer: Peer,
    source: MediaSendPreparation.PhotoSource,
    originalFileName: String? = nil,
    onComplete: Drafts2AttachmentCompletion? = nil
  ) -> String {
    startMaterialization(peer: peer, prefix: "pending_photo") {
      try await AttachmentMediaMaterializer.photo(source, originalFileName: originalFileName)
    } onComplete: { result in
      onComplete?(result)
    }
  }

  @discardableResult
  public func addVideo(
    peer: Peer,
    url: URL,
    thumbnail: PlatformImage? = nil,
    onComplete: Drafts2AttachmentCompletion? = nil
  ) -> String {
    startMaterialization(peer: peer, prefix: "pending_video") {
      try await AttachmentMediaMaterializer.video(url, thumbnail: thumbnail)
    } onComplete: { result in
      onComplete?(result)
    }
  }

  @discardableResult
  public func addAnimatedImage(
    peer: Peer,
    url: URL,
    onComplete: Drafts2AttachmentCompletion? = nil
  ) -> String {
    startMaterialization(peer: peer, prefix: "pending_animated_image") {
      try await AttachmentMediaMaterializer.animatedImage(url)
    } onComplete: { result in
      onComplete?(result)
    }
  }

  @discardableResult
  public func addFile(
    peer: Peer,
    url: URL,
    onComplete: Drafts2AttachmentCompletion? = nil
  ) -> String {
    startMaterialization(peer: peer, prefix: "pending_document") {
      try await AttachmentMediaMaterializer.file(url)
    } onComplete: { result in
      onComplete?(result)
    }
  }

  /// Puts another form of the same item in an attachment's place (Send as Original switches a
  /// photo to its file and back). Returns the new attachment, or nil when `id` has left the
  /// draft, for example because it was sent meanwhile.
  @discardableResult
  public func replaceAttachment(peer: Peer, id: String, with media: FileMediaItem) -> Drafts2Attachment? {
    var replacement: Drafts2Attachment?
    let snapshot = stage(peer: peer) { draft in
      guard let index = draft.attachments.firstIndex(where: { $0.id == id }) else { return }
      let attachment = Drafts2Attachment(
        id: media.getItemUniqueId(),
        media: media,
        createdAt: draft.attachments[index].createdAt
      )
      draft.attachments[index] = attachment
      replacement = attachment
    }
    guard replacement != nil else { return nil }
    persist(snapshot)
    // The replaced form's upload is not what gets sent.
    if id != media.getItemUniqueId() { Self.cancelEarlyUpload(id: id) }
    Self.startEarlyUpload(media)
    return replacement
  }

  /// Attachments start uploading while the message is written; the send takes the upload over.
  private static func startEarlyUpload(_ media: FileMediaItem) {
    guard FileUploader.startsEarly(media) else { return }
    Task { await FileUploader.shared.startEarlyUpload(media: media) }
  }

  /// A removed attachment's upload is deleted on the server, unless a send already took it over.
  private static func cancelEarlyUpload(id: String) {
    Task { await FileUploader.shared.cancelEarlyUpload(uploadId: id) }
  }

  public func removeAttachment(peer: Peer, id: String) {
    let peerKey = peer.toString()
    let taskKey = Self.pendingTaskKey(peerKey: peerKey, id: id)
    let removedPendingTask = stateQueue.sync { () -> Task<Void, Never>? in
      pendingAttachmentIdsByPeerKey[peerKey]?.remove(id)
      return pendingAttachmentTasks.removeValue(forKey: taskKey)
    }
    removedPendingTask?.cancel()

    let snapshot = stage(peer: peer) { draft in
      draft.attachments.removeAll { $0.id == id }
    }
    persist(snapshot)
    Self.cancelEarlyUpload(id: id)
  }

  public func hasPendingAttachments(peer: Peer) -> Bool {
    let peerKey = peer.toString()
    return stateQueue.sync {
      pendingAttachmentIdsByPeerKey[peerKey]?.isEmpty == false
    }
  }

  public func pendingAttachmentIDs(peer: Peer) -> [String] {
    let peerKey = peer.toString()
    return stateQueue.sync {
      Array(pendingAttachmentIdsByPeerKey[peerKey] ?? []).sorted()
    }
  }

  /// Stops every in-flight attachment materialization before an account's
  /// database is cleared. Removing the pending IDs first prevents a task that
  /// races cancellation from committing media into the next account's draft
  /// cache.
  public func cancelAllPendingAttachments() {
    let pendingTasks = stateQueue.sync { () -> [Task<Void, Never>] in
      pendingAttachmentIdsByPeerKey.removeAll()
      let tasks = Array(pendingAttachmentTasks.values)
      pendingAttachmentTasks.removeAll()
      return tasks
    }
    pendingTasks.forEach { $0.cancel() }
  }

  public func cancelAllPendingAttachmentsAndWait() async {
    let pendingTasks = stateQueue.sync { () -> [Task<Void, Never>] in
      pendingAttachmentIdsByPeerKey.removeAll()
      let tasks = Array(pendingAttachmentTasks.values)
      pendingAttachmentTasks.removeAll()
      return tasks
    }
    pendingTasks.forEach { $0.cancel() }
    for task in pendingTasks {
      await task.value
    }
  }

  /// Clears account-owned in-memory draft state after draining writes that
  /// were accepted by the old account. Call this before clearing its database.
  public func resetForAccountChange() async {
    await cancelAllPendingAttachmentsAndWait()
    await writer.flush()
    stateQueue.sync {
      loadedPeerKeys.removeAll()
      cache.removeAll()
      latestRevisionByPeerKey.removeAll()
      attachmentObservers.removeAll()
      textsBeforeEdit.removeAll()
    }
  }

  /// Runs after every send as well, so it leaves uploads alone: the send takes those over, and an
  /// abandoned one expires on the server.
  public func clear(peer: Peer) {
    let peerKey = peer.toString()
    let pendingTasks = stateQueue.sync { () -> [Task<Void, Never>] in
      let pendingIds = pendingAttachmentIdsByPeerKey.removeValue(forKey: peerKey) ?? []
      let tasks = pendingIds.compactMap { pendingAttachmentTasks.removeValue(forKey: Self.pendingTaskKey(peerKey: peerKey, id: $0)) }
      loadedPeerKeys.insert(peerKey)
      cache.removeValue(forKey: peerKey)
      latestRevisionByPeerKey[peerKey] = (latestRevisionByPeerKey[peerKey] ?? 0) + 1
      return tasks
    }
    pendingTasks.forEach { $0.cancel() }
    persistEmpty(peerKey: peerKey, revision: latestRevisionByPeerKeyValue(peerKey: peerKey))
  }

  public func prepareSend(peer: Peer) async throws -> Drafts2SendSnapshot {
    let snapshot = load(peer: peer)
    let text = snapshot?.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? snapshot?.text : nil
    return Drafts2SendSnapshot(
      text: text,
      entities: snapshot?.entities,
      mediaItems: snapshot?.attachments.map(\.media) ?? []
    )
  }

  public func flushBlocking() {
    writer.flushBlocking()
  }

  public func flush() async {
    await writer.flush()
  }

  public func observeAttachmentResults(
    peer: Peer,
    onComplete: @escaping Drafts2AttachmentCompletion
  ) -> @Sendable () -> Void {
    let peerKey = peer.toString()
    let id = UUID()
    stateQueue.sync {
      attachmentObservers[peerKey, default: [:]][id] = onComplete
    }

    return { [weak self] in
      self?.stateQueue.sync {
        self?.attachmentObservers[peerKey]?.removeValue(forKey: id)
        if self?.attachmentObservers[peerKey]?.isEmpty == true {
          self?.attachmentObservers.removeValue(forKey: peerKey)
        }
      }
    }
  }

  func startMaterialization(
    peer: Peer,
    prefix: String,
    makeMedia: @escaping @Sendable () async throws -> FileMediaItem,
    discardMedia: @escaping @Sendable (FileMediaItem) async -> Void = discardMaterializedMedia,
    onComplete: Drafts2AttachmentCompletion?
  ) -> String {
    let peerKey = peer.toString()
    let pendingId = "\(prefix)_\(UUID().uuidString)"
    let mutationToken: AuthAccountMutationToken?
    if let auth {
      do {
        mutationToken = try auth.beginAccountMutation()
      } catch {
        let result = Drafts2AttachmentResult.cancelled(pendingId: pendingId)
        Task { @MainActor in onComplete?(result) }
        return pendingId
      }
    } else {
      mutationToken = nil
    }
    let taskKey = Self.pendingTaskKey(peerKey: peerKey, id: pendingId)
    _ = stateQueue.sync {
      pendingAttachmentIdsByPeerKey[peerKey, default: []].insert(pendingId)
    }
    emitAttachmentResult(
      peerKey: peerKey,
      result: .pending(pendingId: pendingId)
    )

    let task = Task.detached(priority: .userInitiated) { [weak self] in
      guard let self else { return }

      do {
        let media = try await makeMedia()
        guard !Task.isCancelled else {
          await discardMedia(media)
          let result = Drafts2AttachmentResult.cancelled(pendingId: pendingId)
          emitAttachmentResult(peerKey: peerKey, result: result)
          await MainActor.run { onComplete?(result) }
          return
        }
        if let mutationToken {
          do {
            try auth?.validateAccountMutation(mutationToken)
          } catch {
            await discardMedia(media)
            finishFailedMaterialization(peerKey: peerKey, pendingId: pendingId)
            let result = Drafts2AttachmentResult.cancelled(pendingId: pendingId)
            emitAttachmentResult(peerKey: peerKey, result: result)
            await MainActor.run { onComplete?(result) }
            return
          }
        }
        guard let attachment = finishMaterialization(peer: peer, pendingId: pendingId, media: media) else {
          await discardMedia(media)
          let result = Drafts2AttachmentResult.cancelled(pendingId: pendingId)
          emitAttachmentResult(peerKey: peerKey, result: result)
          await MainActor.run { onComplete?(result) }
          return
        }
        let result = Drafts2AttachmentResult.success(pendingId: pendingId, attachment: attachment)
        emitAttachmentResult(peerKey: peerKey, result: result)
        await MainActor.run { onComplete?(result) }
      } catch {
        finishFailedMaterialization(peerKey: peerKey, pendingId: pendingId)
        if Task.isCancelled {
          let result = Drafts2AttachmentResult.cancelled(pendingId: pendingId)
          emitAttachmentResult(peerKey: peerKey, result: result)
          await MainActor.run { onComplete?(result) }
        } else {
          log.error("Failed to materialize draft attachment", error: error)
          let result = Drafts2AttachmentResult.failure(pendingId: pendingId, message: error.localizedDescription)
          emitAttachmentResult(peerKey: peerKey, result: result)
          await MainActor.run { onComplete?(result) }
        }
      }
    }

    stateQueue.sync {
      // A very small attachment can finish before the detached task reaches
      // this registration point. Do not retain an already-completed task.
      guard pendingAttachmentIdsByPeerKey[peerKey]?.contains(pendingId) == true else { return }
      pendingAttachmentTasks[taskKey] = task
    }
    return pendingId
  }

  static func discardMaterializedMedia(_ media: FileMediaItem) async {
    guard case let .document(documentInfo) = media else { return }
    await FileCache.discardLocalDocument(documentInfo)
  }

  private func finishMaterialization(peer: Peer, pendingId: String, media: FileMediaItem) -> Drafts2Attachment? {
    let peerKey = peer.toString()
    let taskKey = Self.pendingTaskKey(peerKey: peerKey, id: pendingId)
    let attachment = Drafts2Attachment(id: media.getItemUniqueId(), media: media)
    let snapshot = stateQueue.sync { () -> Drafts2Snapshot? in
      guard pendingAttachmentIdsByPeerKey[peerKey]?.remove(pendingId) != nil else { return nil }
      pendingAttachmentTasks.removeValue(forKey: taskKey)
      var draft = cache[peerKey] ?? Drafts2Snapshot(peer: peer, revision: latestRevisionByPeerKey[peerKey] ?? 0)
      draft.revision = (latestRevisionByPeerKey[peerKey] ?? draft.revision) + 1
      draft.updatedAt = Self.nowSeconds()
      draft.attachments.removeAll { $0.id == pendingId || $0.id == attachment.id }
      draft.attachments.append(attachment)
      cache[peerKey] = draft
      loadedPeerKeys.insert(peerKey)
      latestRevisionByPeerKey[peerKey] = draft.revision
      return draft
    }

    guard let snapshot else { return nil }
    persist(snapshot)
    Self.startEarlyUpload(media)
    return attachment
  }

  private func finishFailedMaterialization(peerKey: String, pendingId: String) {
    stateQueue.sync {
      pendingAttachmentIdsByPeerKey[peerKey]?.remove(pendingId)
      pendingAttachmentTasks.removeValue(forKey: Self.pendingTaskKey(peerKey: peerKey, id: pendingId))
    }
  }

  private func emitAttachmentResult(peerKey: String, result: Drafts2AttachmentResult) {
    let observers = stateQueue.sync { () -> [Drafts2AttachmentCompletion] in
      guard let observers = attachmentObservers[peerKey] else { return [] }
      return Array(observers.values)
    }

    for observer in observers {
      Task { @MainActor in
        observer(result)
      }
    }
  }

  private func markLoaded(_ snapshot: Drafts2Snapshot, peerKey: String) {
    stateQueue.sync {
      loadedPeerKeys.insert(peerKey)
      cache[peerKey] = snapshot
      latestRevisionByPeerKey[peerKey] = snapshot.revision
    }
  }

  private func unchangedTextRevision(peer: Peer, text: String) -> Int64? {
    let peerKey = peer.toString()
    return stateQueue.sync {
      // An unloaded peer may have a stored draft this text must replace.
      guard loadedPeerKeys.contains(peerKey) else { return nil }
      if let draft = cache[peerKey] {
        return draft.text == text ? draft.revision : nil
      }
      // An empty draft has no cache entry; an empty text keeps it empty.
      guard text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
      return latestRevisionByPeerKey[peerKey] ?? 0
    }
  }

  private func stage(peer: Peer, mutate: (inout Drafts2Snapshot) -> Void) -> Drafts2Snapshot {
    stateQueue.sync {
      let peerKey = peer.toString()
      var draft = cache[peerKey] ?? Drafts2Snapshot(peer: peer, revision: latestRevisionByPeerKey[peerKey] ?? 0)
      mutate(&draft)
      draft.revision = (latestRevisionByPeerKey[peerKey] ?? draft.revision) + 1
      draft.updatedAt = Self.nowSeconds()
      loadedPeerKeys.insert(peerKey)
      latestRevisionByPeerKey[peerKey] = draft.revision
      if draft.isEmpty {
        cache.removeValue(forKey: peerKey)
      } else {
        cache[peerKey] = draft
      }
      return draft
    }
  }

  private func nextRevision(peerKey: String) -> Int64 {
    stateQueue.sync {
      let next = (latestRevisionByPeerKey[peerKey] ?? 0) + 1
      latestRevisionByPeerKey[peerKey] = next
      return next
    }
  }

  private func latestRevisionByPeerKeyValue(peerKey: String) -> Int64 {
    stateQueue.sync {
      latestRevisionByPeerKey[peerKey] ?? 0
    }
  }

  private func persist(_ snapshot: Drafts2Snapshot) {
    let peerKey = snapshot.peer.toString()
    if snapshot.isEmpty {
      persistEmpty(peerKey: peerKey, revision: snapshot.revision)
      return
    }

    let row = Drafts2Row(snapshot: snapshot)
    writer.save(row)
  }

  private func persistEmpty(peerKey: String, revision: Int64) {
    writer.clear(peerKey: peerKey, revision: revision)
  }

  private static func pendingTaskKey(peerKey: String, id: String) -> String {
    "\(peerKey):\(id)"
  }
}
