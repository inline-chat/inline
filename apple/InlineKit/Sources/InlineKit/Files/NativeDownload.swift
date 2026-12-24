import Auth
import CryptoKit
import Darwin
import Foundation
import InlineProtocol
import RealtimeV2

/// Implementations must honor task cancellation and the supplied RPC deadline.
public protocol NativeFilePartFetching: Sendable {
  func fetchFilePart(_ input: GetFilePartInput, timeout: Duration) async throws -> GetFilePartResult
}

public enum NativeFileDownloadError: Error, LocalizedError, Sendable {
  case invalidRequest, invalidResponse, integrity, fileTooLarge, inaccessible
  public var errorDescription: String? {
    switch self {
    case .invalidRequest: String(localized: "The file download request is invalid.")
    case .invalidResponse: String(localized: "The server returned an invalid file response.")
    case .integrity: String(localized: "The downloaded file failed its integrity check.")
    case .fileTooLarge: String(localized: "The file exceeds the download size limit.")
    case .inaccessible: String(localized: "The file is no longer available in this message.")
    }
  }
}

/// Sidecar of a resumable partial (`<file>.inline-partial.json`).
/// v1 described a contiguous prefix: the body's length, rounded down to a part.
/// v2 lists the parts present in a sparse body as half-open `[start, end)` part-index ranges.
/// The body's writes are ordered before every map write, and the map is replaced atomically, so
/// it never claims bytes that are not on disk; parts past the body's length are distrusted on open.
private struct NativeDownloadRecord: Codable {
  let v: Int
  let accountID: Int64
  let fileUniqueID: String
  let totalSize: UInt64
  var chatID: Int64?
  var messageID: Int64?
  var parts: [[UInt32]]?
}

/// Who is waiting for a file. Part slots go to the highest priority first, then round-robin.
public enum NativeDownloadPriority: Int, Comparable, Sendable {
  case background, prefetch, visible, userInitiated
  public static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
}

/// One owner for native downloads. Every file shares one window of part slots: it adapts to
/// per-part latency (grow by one under 5 s, halve over 15 s or on a transient failure) and is
/// granted by priority, then round-robin, so a small file is never stuck behind a large one.
/// Parts land at their own offsets in a sparse partial whose map survives relaunch.
/// A slot remains owned until its request returns, including after cancellation.
/// Callers asking for the same file share one transfer; a caller that is cancelled leaves it to
/// the others, and the transfer stops only when no caller is left.
public actor NativeDownloadManager {
  public static let shared = NativeDownloadManager()
  public struct Key: Hashable, Sendable {
    public let accountID: Int64
    public let fileUniqueID: String
    public init(accountID: Int64, fileUniqueID: String) {
      self.accountID = accountID; self.fileUniqueID = fileUniqueID
    }
  }
  public struct Request: Sendable {
    public let accountID: Int64
    /// The file's ID, or a local key for a peer photo size, a sticker or a GIF, whose location names the file.
    public let fileUniqueID: String
    public let message: FileMessageLocation?
    /// Set instead of `message` for a size of a peer's current photo; the server resolves the file.
    public let peerPhoto: FilePeerPhotoLocation?
    /// Set instead of `message` for a sticker's file.
    public let sticker: FileStickerLocation?
    /// Set instead of `message` for a GIF's video.
    public let gif: FileGifLocation?
    public let destination: URL
    public let maximumByteCount: UInt64
    public let accountToken: AuthAccountMutationToken?
    public let validateAccount: @Sendable () throws -> Void
    public let transport: any NativeFilePartFetching
    public let priority: NativeDownloadPriority
    /// How long the file may go without progress before failing; the manager's default if nil.
    public let stallBudget: Duration?
    var key: Key { Key(accountID: accountID, fileUniqueID: fileUniqueID) }
    public init(
      accountID: Int64, fileUniqueID: String, message: FileMessageLocation? = nil,
      peerPhoto: FilePeerPhotoLocation? = nil, sticker: FileStickerLocation? = nil,
      gif: FileGifLocation? = nil,
      destination: URL, maximumByteCount: UInt64 = 500_000_000,
      accountToken: AuthAccountMutationToken? = nil,
      validateAccount: @escaping @Sendable () throws -> Void = {},
      priority: NativeDownloadPriority = .visible,
      stallBudget: Duration? = nil,
      transport: any NativeFilePartFetching
    ) {
      self.accountID = accountID; self.fileUniqueID = fileUniqueID; self.message = message
      self.peerPhoto = peerPhoto; self.sticker = sticker; self.gif = gif
      self.destination = destination; self.maximumByteCount = maximumByteCount
      self.accountToken = accountToken; self.validateAccount = validateAccount
      self.priority = priority; self.stallBudget = stallBudget; self.transport = transport
    }
  }
  private struct Entry {
    let id: UUID
    let request: Request
    let task: Task<Void, Never>
    var destinations: [UUID: URL]
    var priority: NativeDownloadPriority
    var lastProgress = ContinuousClock.now
    var received: Int64 = 0
    var total: Int64 = 0
    var locations: [FileMessageLocation]
    var observers: [UUID: @Sendable (Int64, Int64) -> Void]
    /// Missing parts not yet handed out, one per granted slot: ascending, or from a player's
    /// read position first.
    var unassigned = IndexSet()
    /// Parts written to `body`, readable by a player while the file downloads.
    var present = IndexSet()
    var body: URL?
    /// Callers still waiting, each answered with its own path once the file is published.
    var callers: [UUID: CheckedContinuation<URL, any Error>] = [:]
    /// Callers that want only the file's start (see `downloadStart`), with the bytes each wants.
    var startCallers: [UUID: UInt64] = [:]
    /// False while every caller wants only the start, so nothing past it is handed out.
    var wantsWholeFile: Bool { destinations.keys.contains { startCallers[$0] == nil } }
    /// The last caller left, so the transfer is stopping. A new caller waits for it to let go
    /// of the partial, then starts over.
    var abandoned = false
  }
  private enum SlotGrant { case denied, granted(part: Int?) }
  private struct PartWaiter {
    let key: Key
    let id: UUID
    let ticket: UInt64
    let wantsPart: Bool
    let renewsBudget: Bool
    let continuation: CheckedContinuation<SlotGrant, Never>
  }
  private var entries: [Key: Entry] = [:]
  private var partWaiters: [PartWaiter] = []
  private var readers: [UUID: StreamReader] = [:]
  private var byteWaiters: [ByteWaiter] = []
  /// Bytes a stopped download left behind, readable before its next transfer reaches the server.
  private var savedBodies: [StreamTarget: SavedBody] = [:]
  /// How each reader's download ended, kept until the reader ends.
  private var finishedReads: [UUID: Result<(source: StreamSource, total: UInt64), any Error>] = [:]
  private var activeParts = 0
  private var nextTicket: UInt64 = 0
  /// When each file last got a slot; the least recent goes next among equal priorities.
  private var lastGrant: [Key: UInt64] = [:]
  private var stoppedAccounts: [Int64: Int] = [:]
  private var stoppedKeys: [Key: Int] = [:]
  private var knownDirectories: [Int64: Set<URL>] = [:]
  private let retryBudget: Duration
  private let retryBaseDelay: Duration
  /// Part slots shared by every file. The server admits 16 ranges per session; the cap leaves
  /// room for ranges it is still serving after the client has given up on them.
  private let windowLimits: ClosedRange<Int>
  private(set) var window: Int
  /// Ranges a file keeps queued for slots; more would only hold memory for nothing.
  static let maximumQueuedParts = 16
  /// Ranges waiting for a slot (tests).
  var waitingParts: Int { partWaiters.count }
  /// Callers waiting for only a file's start (tests).
  var startCallerCount: Int { entries.values.reduce(0) { $0 + $1.startCallers.count } }
  /// Player reads waiting for bytes (tests).
  var waitingReads: Int { byteWaiters.count }
  /// Time in the background does not count against a file's stall budget (see `remaining`).
  private let lifecycle: TransferLifecycle
  public init() {
    retryBudget = .seconds(180); retryBaseDelay = .seconds(1); windowLimits = 2 ... 12; window = 4
    lifecycle = .shared
  }
  init(retryBudget: Duration = .seconds(180), retryBaseDelay: Duration = .seconds(1),
       window limits: ClosedRange<Int> = 2 ... 12, initialWindow: Int = 4,
       lifecycle: TransferLifecycle = TransferLifecycle()) {
    self.retryBudget = retryBudget; self.retryBaseDelay = retryBaseDelay
    windowLimits = limits; window = min(max(initialWindow, limits.lowerBound), limits.upperBound)
    self.lifecycle = lifecycle
  }

  public func download(
    _ request: Request, progress: @escaping @Sendable (Int64, Int64) -> Void = { _, _ in }
  ) async throws -> URL {
    let file = try await join(request, startBytes: nil, progress: progress)
    do { try request.validateAccount() }
    catch { try? FileManager.default.removeItem(at: file); throw error }
    return file
  }

  /// Fetches what a player needs to begin: the file's first `byteCount` bytes and its last part,
  /// where an MP4 often keeps its header. The bytes stay in the file's partial, which a later
  /// stream reads at once and a later download continues. Joining a running download waits for
  /// the same parts without changing what that download fetches.
  public func downloadStart(_ request: Request, byteCount: UInt64) async throws {
    let file = try await join(request, startBytes: byteCount, progress: { _, _ in })
    // A full download that was publishing as this one joined gave it a copy nobody asked for.
    if file == request.destination { try? FileManager.default.removeItem(at: file) }
  }

  private func join(
    _ request: Request, startBytes: UInt64?, progress: @escaping @Sendable (Int64, Int64) -> Void
  ) async throws -> URL {
    try Self.validate(request)
    try Task.checkCancellation()
    try request.validateAccount()
    let key = request.key
    guard stoppedAccounts[key.accountID] == nil, stoppedKeys[key] == nil else { throw CancellationError() }
    // Joining a transfer that is already stopping would only fail with it.
    while let existing = entries[key], existing.abandoned {
      await existing.task.value
      try Task.checkCancellation()
      try request.validateAccount()
      guard stoppedAccounts[key.accountID] == nil, stoppedKeys[key] == nil else { throw CancellationError() }
    }
    if let existing = entries[key], existing.request.accountToken != request.accountToken {
      block(key)
      await drain(key)
      Self.removePartial(fileUniqueID: key.fileUniqueID, directory: existing.request.destination.deletingLastPathComponent(), accountID: key.accountID)
      unblock(key)
      try request.validateAccount()
      guard stoppedAccounts[key.accountID] == nil, stoppedKeys[key] == nil, entries[key] == nil else { throw CancellationError() }
    }
    let caller = UUID()
    let id: UUID
    if var entry = entries[key] {
      entry.observers[caller] = progress
      entry.destinations[caller] = request.destination
      entry.priority = max(entry.priority, request.priority)
      entry.startCallers[caller] = startBytes
      if let message = request.message, !entry.locations.contains(message) {
        entry.locations.append(message)
      }
      entries[key] = entry
      // Parts held back while only the start was wanted can go out now.
      grantWaiting()
      if entry.total > 0 { progress(entry.received, entry.total) }
      id = entry.id
    } else {
      let entryID = UUID()
      let task = Task {
        let outcome: Result<URL, any Error>
        do {
          try Task.checkCancellation()
          outcome = .success(try await Self.materialize(request, owner: self, id: entryID))
        } catch {
          outcome = .failure(error)
        }
        self.finished(key, id: entryID, outcome: outcome)
      }
      entries[key] = Entry(id: entryID, request: request, task: task, destinations: [caller: request.destination],
        priority: request.priority, locations: request.message.map { [$0] } ?? [], observers: [caller: progress])
      entries[key]?.startCallers[caller] = startBytes
      if key.accountID > 0 { knownDirectories[key.accountID, default: []].insert(request.destination.deletingLastPathComponent()) }
      id = entryID
    }
    // Successful atomic publication wins over a cancellation arriving later.
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<URL, any Error>) in
        guard entries[key]?.id == id else { continuation.resume(throwing: CancellationError()); return }
        entries[key]?.callers[caller] = continuation
        if Task.isCancelled { leave(key, id: id, caller: caller) } else { answerStartCallers(key, id: id) }
      }
    } onCancel: {
      Task { await self.leave(key, id: id, caller: caller) }
    }
  }

  /// Answers the callers whose start has arrived. When nobody else wants the file, its transfer
  /// stops there and keeps its partial.
  private func answerStartCallers(_ key: Key, id: UUID) {
    guard var entry = entries[key], entry.id == id, !entry.abandoned, entry.total > 0, let body = entry.body else { return }
    let total = UInt64(entry.total)
    let ready = entry.startCallers.compactMap { caller, bytes -> UUID? in
      guard entry.callers[caller] != nil, Self.startParts(bytes, total: total).isSubset(of: entry.present) else { return nil }
      return caller
    }
    guard !ready.isEmpty else { return }
    let stops = entry.callers.count == ready.count
    for caller in ready {
      let continuation = entry.callers.removeValue(forKey: caller)
      entry.observers[caller] = nil
      if !stops {
        entry.startCallers[caller] = nil
        entry.destinations[caller] = nil
      }
      continuation?.resume(returning: body)
    }
    if stops {
      entry.abandoned = true
      entry.task.cancel()
    }
    entries[key] = entry
    if stops { cancelWaiters(id: id) }
  }

  /// The parts holding a file's first `byteCount` bytes and its last part's worth of bytes.
  static func startParts(_ byteCount: UInt64, total: UInt64) -> IndexSet {
    guard total > 0 else { return IndexSet() }
    let head = Int((min(max(byteCount, 1), total) - 1) / partSize)
    return tailParts(total: total).union(IndexSet(integersIn: 0 ... head))
  }

  /// The parts holding a file's last part's worth of bytes: one or two, as the last may be short.
  private static func tailParts(total: UInt64) -> IndexSet {
    guard total > 0 else { return IndexSet() }
    return IndexSet(integersIn: Int((total - min(total, partSize)) / partSize) ..< partCount(total: total))
  }

  /// A cancelled caller stops waiting and leaves the file to the callers still waiting. The
  /// last caller instead stops the transfer and is answered once it has settled, so the partial
  /// is free again by the time it returns.
  private func leave(_ key: Key, id: UUID, caller: UUID) {
    guard var entry = entries[key], entry.id == id, let continuation = entry.callers[caller] else { return }
    entry.observers[caller] = nil
    guard entry.callers.count == 1 else {
      entry.callers[caller] = nil
      entry.destinations[caller] = nil
      entry.startCallers[caller] = nil
      entries[key] = entry
      continuation.resume(throwing: CancellationError())
      return
    }
    entry.abandoned = true
    entries[key] = entry
    entry.task.cancel()
    cancelWaiters(id: id)
  }

  /// Give every waiting cache owner its own path before any caller can remove the original
  /// result, then answer it. No completed-file registry survives this shared task, so a path no
  /// waiting caller asked for goes: its caller left before publication.
  /// Returns a published path that still exists, for players reading the finished file.
  @discardableResult
  private func publish(_ source: URL, entry: Entry) -> URL? {
    var linked: [URL: Result<URL, any Error>] = [source: .success(source)]
    for (caller, continuation) in entry.callers {
      guard let destination = entry.destinations[caller] else {
        continuation.resume(throwing: NativeFileDownloadError.invalidResponse)
        continue
      }
      if linked[destination] == nil {
        do {
          try FileManager.default.linkItem(at: source, to: destination)
          linked[destination] = .success(destination)
        } catch {
          linked[destination] = .failure(error)
        }
      }
      continuation.resume(with: linked[destination] ?? .failure(NativeFileDownloadError.invalidResponse))
    }
    if entry.callers.keys.contains(where: { entry.destinations[$0] == source }) { return source }
    try? FileManager.default.removeItem(at: source)
    return linked.values.lazy.compactMap { try? $0.get() }.first { $0 != source }
  }

  /// Moves every running download of this message up to `priority`, for a caller that joins a
  /// download already under way (a tap on a file that started as an auto-download).
  public func raisePriority(accountID: Int64, message: FileMessageLocation, to priority: NativeDownloadPriority) {
    for (key, entry) in entries where key.accountID == accountID && entry.locations.contains(message) {
      entries[key]?.priority = max(entry.priority, priority)
    }
  }

  // MARK: - Players reading while a file downloads

  /// The file a player reads: the one this message keeps in `directory` (a message has at most
  /// one video and one document). The player does not need the file's id, which its download
  /// looks up.
  public struct StreamTarget: Hashable, Sendable {
    public let accountID: Int64
    public let message: FileMessageLocation
    public let directory: URL
    public init(accountID: Int64, message: FileMessageLocation, directory: URL) {
      self.accountID = accountID; self.message = message; self.directory = directory.standardizedFileURL
    }
  }

  /// Where a player reads bytes it asked for.
  public enum StreamSource: Equatable, Sendable {
    /// The downloading body, which holds the requested bytes.
    case partial(URL)
    /// The finished file.
    case complete(URL)
  }

  private struct SavedBody {
    let body: URL
    let present: IndexSet
    let total: UInt64
  }

  /// Makes the bytes a stopped download left of this file readable at once. Without this a
  /// player would wait for the message lookup and a new part before it could read bytes already
  /// on disk. They were verified when written, for this account and message.
  @concurrent
  public nonisolated func loadSavedBytes(for target: StreamTarget, reader: UUID) async {
    guard target.accountID > 0 else { return }
    // Before looking at the disk: a transfer that stops meanwhile hands its bytes to its readers,
    // and the map it saved last may not list them yet.
    await openReader(reader, for: target)
    for body in Self.partialFiles(in: target.directory) {
      guard let record = Self.record(at: body.appendingPathExtension("json")),
            record.chatID == target.message.chatID, record.messageID == target.message.messageID
      else { continue }
      let length = (try? body.resourceValues(forKeys: [.fileSizeKey]).fileSize).map { UInt64(max(0, $0)) } ?? 0
      guard let present = Self.restoredParts(
        record, accountID: target.accountID, fileUniqueID: record.fileUniqueID,
        maximumByteCount: record.totalSize, bodyLength: length
      ), !present.isEmpty else { continue }
      await useSavedBytes(SavedBody(body: body, present: present, total: record.totalSize), for: target, reader: reader)
      return
    }
  }

  private func openReader(_ reader: UUID, for target: StreamTarget) {
    guard finishedReads[reader] == nil, readers[reader] == nil else { return }
    nextTicket += 1
    readers[reader] = StreamReader(target: target, offset: 0, ticket: nextTicket)
  }

  private func useSavedBytes(_ saved: SavedBody, for target: StreamTarget, reader: UUID) {
    // A transfer already reporting parts knows more than its last saved map, as does one that
    // stopped since and left its bytes here.
    guard readers[reader] != nil, finishedReads[reader] == nil, savedBodies[target] == nil,
          !entries.values.contains(where: { Self.matches($0, target) && $0.total > 0 }) else { return }
    savedBodies[target] = saved
    if !byteWaiters.isEmpty { resumeByteWaiters() }
  }

  /// A transfer that stops leaves its partial behind. An open player goes on reading it until the
  /// next transfer takes over, which first has to reach the server.
  private func keepBytesForPlayers(_ entry: Entry) {
    guard let body = entry.body, entry.total > 0, !entry.present.isEmpty else { return }
    for reader in readers.values where Self.matches(entry, reader.target) {
      savedBodies[reader.target] = SavedBody(body: body, present: entry.present, total: UInt64(entry.total))
    }
  }

  private struct StreamReader {
    let target: StreamTarget
    let offset: UInt64
    let ticket: UInt64
  }

  private struct ByteWaiter {
    let ticket: UInt64
    let reader: UUID
    let target: StreamTarget
    let offset: UInt64
    let length: UInt64
    let continuation: CheckedContinuation<(source: StreamSource, total: UInt64), any Error>
  }

  /// Waits until `length` bytes at `offset` can be read, clamped to the file's end, and says
  /// where. A `length` of 0 waits only for the file's size. The target's download then hands out
  /// parts from this offset first, as for the latest read of any of its readers.
  public func streamBytes(
    _ target: StreamTarget, reader: UUID, offset: UInt64, length: UInt64
  ) async throws -> (source: StreamSource, total: UInt64) {
    try Task.checkCancellation()
    if let finished = finishedReads[reader] { return try finished.get() }
    nextTicket += 1
    readers[reader] = StreamReader(target: target, offset: offset, ticket: nextTicket)
    if let ready = availability(target, offset: offset, length: length) { return try ready.get() }
    nextTicket += 1
    let ticket = nextTicket
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        guard !Task.isCancelled else { continuation.resume(throwing: CancellationError()); return }
        byteWaiters.append(ByteWaiter(
          ticket: ticket, reader: reader, target: target, offset: offset, length: length, continuation: continuation
        ))
        // A download after only the file's start may be holding back the part this read needs.
        grantWaiting()
      }
    } onCancel: { Task { await self.cancelByteWaiter(ticket: ticket) } }
  }

  /// Ends a player's reads: its file no longer prefers its read position.
  public func endReading(_ reader: UUID) {
    let target = readers.removeValue(forKey: reader)?.target
    finishedReads[reader] = nil
    if let target, !readers.values.contains(where: { $0.target == target }) { savedBodies[target] = nil }
  }

  /// Answers this reader's reads, now and later, with its download's outcome. A failure here is
  /// final: a native failure that the CDN takes over never reaches it. Kept until `endReading`,
  /// so a read that starts after the download ended still gets it.
  public func finishReads(_ reader: UUID, result: Result<URL, any Error>) {
    let outcome: Result<(source: StreamSource, total: UInt64), any Error> = result.flatMap { file in
      Result { (.complete(file), try Self.fileSize(file)) }
    }
    finishedReads[reader] = outcome
    byteWaiters.removeAll { waiter in
      guard waiter.reader == reader else { return false }
      waiter.continuation.resume(with: outcome)
      return true
    }
  }

  /// A finished download serves its players from the published file.
  private func completeStreams(_ key: Key, id: UUID, file: URL) {
    guard let entry = entries[key], entry.id == id else { return }
    for (reader, state) in readers where Self.matches(entry, state.target) {
      finishReads(reader, result: .success(file))
    }
  }

  private func availability(
    _ target: StreamTarget, offset: UInt64, length: UInt64
  ) -> Result<(source: StreamSource, total: UInt64), any Error>? {
    let body: URL, total: UInt64, present: IndexSet
    if let entry = entries.values.first(where: { Self.matches($0, target) }), entry.total > 0 {
      guard let partial = entry.body else { return nil }
      (body, total, present) = (partial, UInt64(entry.total), entry.present)
    } else if let saved = savedBodies[target] {
      // Clearing the cache or deleting the message can remove a stopped download's bytes.
      guard FileManager.default.fileExists(atPath: saved.body.path) else { savedBodies[target] = nil; return nil }
      (body, total, present) = (saved.body, saved.total, saved.present)
    } else {
      return nil
    }
    let end = min(offset.addingReportingOverflow(length).overflow ? total : offset + length, total)
    guard offset < end else { return .success((.partial(body), total)) }
    let parts = Int(offset / Self.partSize) ... Int((end - 1) / Self.partSize)
    return present.contains(integersIn: parts) ? .success((.partial(body), total)) : nil
  }

  private func resumeByteWaiters() {
    let count = byteWaiters.count
    byteWaiters.removeAll { waiter in
      guard let ready = availability(waiter.target, offset: waiter.offset, length: waiter.length) else { return false }
      waiter.continuation.resume(with: ready)
      return true
    }
    // An older read is the newest one waiting now, and its part may have been held back.
    if byteWaiters.count < count, !byteWaiters.isEmpty { grantWaiting() }
  }

  private func cancelByteWaiter(ticket: UInt64) {
    guard let index = byteWaiters.firstIndex(where: { $0.ticket == ticket }) else { return }
    byteWaiters.remove(at: index).continuation.resume(throwing: CancellationError())
    if !byteWaiters.isEmpty { grantWaiting() }
  }

  private static func matches(_ entry: Entry, _ target: StreamTarget) -> Bool {
    entry.request.accountID == target.accountID && entry.locations.contains(target.message) &&
      entry.request.destination.deletingLastPathComponent().standardizedFileURL.path == target.directory.path
  }

  /// The file's next part to hand out, or nil when it has none to give now. A player gets the
  /// part its newest waiting read needs, then the file's end (an MP4's header is often there,
  /// and nothing plays without it), then what follows its read position, wrapping to the start.
  /// With no player it is the first missing part. While only the file's start is wanted, the
  /// rest is held back.
  private func nextPart(_ entry: Entry) -> Int? {
    let total = UInt64(entry.total)
    if !readers.isEmpty {
      let waiting = byteWaiters.filter { Self.matches(entry, $0.target) }.max { $0.ticket < $1.ticket }?.offset
      if let waiting, entry.unassigned.contains(Int(waiting / Self.partSize)) { return Int(waiting / Self.partSize) }
      let position = waiting ?? readers.values.filter { Self.matches(entry, $0.target) }
        .max { $0.ticket < $1.ticket }?.offset
      if let position, entry.wantsWholeFile {
        if let tail = Self.tailParts(total: total).intersection(entry.unassigned).first { return tail }
        if let part = entry.unassigned.integerGreaterThanOrEqualTo(Int(position / Self.partSize)) { return part }
      }
    }
    if entry.wantsWholeFile { return entry.unassigned.first }
    let start = entry.startCallers.values.reduce(into: IndexSet()) { $0.formUnion(Self.startParts($1, total: total)) }
    return start.intersection(entry.unassigned).first
  }

  /// Whether a request for this file's next part has to wait: parts are missing, but only ones
  /// nobody wants yet.
  private func isHeld(_ key: Key) -> Bool {
    guard let entry = entries[key], !entry.wantsWholeFile, !entry.unassigned.isEmpty else { return false }
    return nextPart(entry) == nil
  }

  private static func fileSize(_ file: URL) throws -> UInt64 {
    let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
    return UInt64(max(0, size))
  }

  /// A stopped download's verified bytes, read from its sidecar.
  public struct SavedPartial: Equatable, Sendable {
    public let chatID: Int64
    public let messageID: Int64
    public let bytesReceived: Int64
    public let totalBytes: Int64
  }

  /// The resumable partials this account keeps in `directories` that name their message, except
  /// files downloading now (they report live progress). Lists the directories off this actor, so
  /// running downloads never wait on the scan.
  @concurrent
  public nonisolated func savedPartials(accountID: Int64, in directories: [URL]) async -> [SavedPartial] {
    let running = await runningBodies()
    return directories.flatMap { directory in
      Self.partialFiles(in: directory).compactMap { body -> SavedPartial? in
        guard !running.contains(body), let record = Self.record(at: body.appendingPathExtension("json")),
              record.accountID == accountID,
              let chatID = record.chatID, let messageID = record.messageID, chatID > 0, messageID > 0,
              record.totalSize > 0, record.totalSize <= UInt64(Int64.max)
        else { return nil }
        let length = (try? body.resourceValues(forKeys: [.fileSizeKey]).fileSize).map { UInt64(max(0, $0)) } ?? 0
        guard let parts = Self.restoredParts(record, accountID: accountID, fileUniqueID: record.fileUniqueID,
                                             maximumByteCount: record.totalSize, bodyLength: length)
        else { return nil }
        // A partial holding every part (kept when publication found its destination taken) is
        // not progress toward anything.
        let bytes = Self.presentBytes(parts, total: record.totalSize)
        guard bytes > 0, bytes < record.totalSize else { return nil }
        return SavedPartial(chatID: chatID, messageID: messageID, bytesReceived: Int64(bytes), totalBytes: Int64(record.totalSize))
      }
    }
  }

  private func runningBodies() -> Set<URL> {
    Set(entries.values.map { Self.partial($0.request.fileUniqueID, in: $0.request.destination.deletingLastPathComponent()) })
  }

  public func stop(_ key: Key) async {
    block(key)
    defer { unblock(key) }
    await drain(key)
  }

  private func block(_ key: Key) { stoppedKeys[key, default: 0] += 1 }
  private func unblock(_ key: Key) {
    if stoppedKeys[key] == 1 { stoppedKeys[key] = nil }
    else { stoppedKeys[key, default: 1] -= 1 }
  }

  private func drain(_ key: Key) async {
    guard let entry = entries[key] else { return }
    entry.task.cancel()
    cancelWaiters(id: entry.id)
    await entry.task.value
  }

  public func stopAll(accountID: Int64, cacheDirectories: [URL] = []) async {
    stoppedAccounts[accountID, default: 0] += 1
    defer {
      if stoppedAccounts[accountID] == 1 { stoppedAccounts[accountID] = nil }
      else { stoppedAccounts[accountID, default: 1] -= 1 }
    }
    let owned = entries.filter { $0.key.accountID == accountID }
    for entry in owned.values { entry.task.cancel(); cancelWaiters(id: entry.id) }
    for entry in owned.values { await entry.task.value }
    let directories = (knownDirectories.removeValue(forKey: accountID) ?? []).union(cacheDirectories)
    for directory in directories { purge(accountID: accountID, directory: directory) }
  }

  public func discard(fileUniqueID: String, accountID: Int64, cacheDirectory: URL) async {
    let key = Key(accountID: accountID, fileUniqueID: fileUniqueID)
    guard Self.validFileID(fileUniqueID) else { return }
    block(key)
    defer { unblock(key) }
    let ownedDirectory = entries[key]?.request.destination.deletingLastPathComponent()
    await drain(key)
    for directory in Set([cacheDirectory, ownedDirectory].compactMap { $0 }) {
      let recordURL = Self.partial(fileUniqueID, in: directory).appendingPathExtension("json")
      if directory == ownedDirectory || Self.record(at: recordURL)?.accountID == accountID {
        Self.removePartial(fileUniqueID: fileUniqueID, directory: directory, accountID: accountID)
      }
    }
  }

  public func discard(message: FileMessageLocation, accountID: Int64, cacheDirectories: [URL]) async {
    await discard(messages: [message], accountID: accountID, cacheDirectories: cacheDirectories)
  }

  private struct MessageRef: Hashable {
    let chatID: Int64
    let messageID: Int64
  }

  /// Active duplicate references are tracked: a running file stops, and loses its partial, only
  /// when deleted messages were all that used it; otherwise it keeps going for the rest. Idle
  /// provenance belongs to the first owner. Legacy records without IDs remain resumable and
  /// expire normally. Each folder is listed once for the whole batch, not once per message.
  public func discard(messages: [FileMessageLocation], accountID: Int64, cacheDirectories: [URL]) async {
    let deleted = Set(messages.map { MessageRef(chatID: $0.chatID, messageID: $0.messageID) })
    guard !deleted.isEmpty else { return }
    var owned: [Key: Entry] = [:]
    for (key, entry) in entries where key.accountID == accountID {
      let remaining = entry.locations.filter { !deleted.contains(MessageRef(chatID: $0.chatID, messageID: $0.messageID)) }
      guard remaining.count < entry.locations.count else { continue }
      if remaining.isEmpty { owned[key] = entry } else { entries[key]?.locations = remaining }
    }
    for key in owned.keys { block(key) }
    defer { for key in owned.keys { unblock(key) } }
    for entry in owned.values { entry.task.cancel(); cancelWaiters(id: entry.id) }
    for entry in owned.values { await entry.task.value }
    for entry in owned.values {
      Self.removePartial(fileUniqueID: entry.request.fileUniqueID, directory: entry.request.destination.deletingLastPathComponent(), accountID: accountID)
    }
    for directory in cacheDirectories {
      for body in Self.partialFiles(in: directory) where !isOwned(body) {
        Self.removeIdlePartial(body) { saved in
          guard let saved, saved.accountID == accountID, let chatID = saved.chatID, let messageID = saved.messageID
          else { return false }
          return deleted.contains(MessageRef(chatID: chatID, messageID: messageID))
        }
      }
    }
  }

  /// Called under the coordinator's cache-maintenance admission barrier.
  public func clearIdleCache(directory: URL) {
    for body in Self.partialFiles(in: directory) where !isOwned(body) {
      Self.removeIdlePartial(body)
    }
  }

  public func sweep(directory: URL) {
    let cutoff = Date().addingTimeInterval(-7 * 24 * 60 * 60)
    for body in Self.partialFiles(in: directory) where !isOwned(body) {
      let record = body.appendingPathExtension("json")
      Self.removeIdlePartial(body) { _ in
        let latest = [body, record].compactMap {
          try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
        }.max()
        return latest.map({ $0 < cutoff }) ?? true
      }
    }
  }

  private func purge(accountID: Int64, directory: URL) {
    for body in Self.partialFiles(in: directory) where !isOwned(body) {
      // Account cleanup cannot attribute missing/malformed records. Launch
      // expiry or explicit cache clearing can remove those once inactive.
      Self.removeIdlePartial(body) { $0?.accountID == accountID }
    }
  }
  private func isOwned(_ body: URL) -> Bool {
    entries.values.contains { Self.partial($0.request.fileUniqueID, in: $0.request.destination.deletingLastPathComponent()) == body }
  }
  private static func partialFiles(in directory: URL) -> [URL] {
    let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
    return Array(Set(files.compactMap { url in
      if url.lastPathComponent.hasSuffix(".inline-partial") { return url }
      if url.lastPathComponent.hasSuffix(".inline-partial.json") { return url.deletingPathExtension() }
      return nil
    }))
  }
  private static func partial(_ file: String, in directory: URL) -> URL {
    directory.appendingPathComponent("\(file).inline-partial")
  }
  private static func record(at url: URL) -> NativeDownloadRecord? {
    let descriptor = url.withUnsafeFileSystemRepresentation { path in
      path.map { Darwin.open($0, O_RDONLY | O_CLOEXEC | O_NOFOLLOW) } ?? -1
    }
    guard descriptor >= 0 else { return nil }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    guard let data = try? handle.read(upToCount: 16_385), data.count <= 16_384 else { return nil }
    return try? JSONDecoder().decode(NativeDownloadRecord.self, from: data)
  }
  private static func removePartial(fileUniqueID: String, directory: URL, accountID: Int64) {
    removeIdlePartial(partial(fileUniqueID, in: directory)) { $0 == nil || $0?.accountID == accountID }
  }
  private static func removeIdlePartial(_ body: URL, matching: (NativeDownloadRecord?) -> Bool = { _ in true }) {
    let descriptor = body.withUnsafeFileSystemRepresentation { path in
      path.map { Darwin.open($0, O_RDWR | O_CLOEXEC | O_NOFOLLOW) } ?? -1
    }
    if descriptor < 0, errno != ENOENT { return }
    defer { if descriptor >= 0 { Darwin.close(descriptor) } }
    // A different manager/process may own this cache-adjacent file. Its lock
    // protects the body while it creates or refreshes the small sidecar.
    if descriptor >= 0, flock(descriptor, LOCK_EX | LOCK_NB) != 0 { return }
    let metadata = body.appendingPathExtension("json")
    guard matching(record(at: metadata)) else { return }
    try? FileManager.default.removeItem(at: body)
    try? FileManager.default.removeItem(at: metadata)
  }
  /// Waits for a slot for a range the caller already chose: the file's first range, or a retry.
  /// A retry's slot does not renew the retry budget, so a range that keeps failing still runs
  /// out of time. The caller must release it.
  fileprivate func acquirePart(_ key: Key, id: UUID, renewsBudget: Bool) async throws {
    _ = try await waitForSlot(key, id: id, wantsPart: false, renewsBudget: renewsBudget)
  }

  /// Waits for a slot and takes the file's next missing part with it, so slots reach a file's
  /// parts in ascending order whatever order its requests queued in. Returns nil, holding no
  /// slot, once every part has been handed out.
  fileprivate func acquireNextPart(_ key: Key, id: UUID) async throws -> Int? {
    try await waitForSlot(key, id: id, wantsPart: true, renewsBudget: true)
  }

  fileprivate func setPendingParts(_ parts: [Int], key: Key, id: UUID) {
    guard entries[key]?.id == id else { return }
    entries[key]?.unassigned = IndexSet(parts)
  }

  private func waitForSlot(_ key: Key, id: UUID, wantsPart: Bool, renewsBudget: Bool) async throws -> Int? {
    try Task.checkCancellation()
    guard entries[key]?.id == id else { throw CancellationError() }
    // Requests held back by their own file do not keep others in line.
    if activeParts < window, !(wantsPart && isHeld(key)), partWaiters.allSatisfy({ $0.wantsPart && isHeld($0.key) }) {
      return grant(key, wantsPart: wantsPart, renewsBudget: renewsBudget)
    }
    nextTicket += 1
    let ticket = nextTicket
    let granted = await withTaskCancellationHandler {
      await withCheckedContinuation { (continuation: CheckedContinuation<SlotGrant, Never>) in
        guard !Task.isCancelled else { continuation.resume(returning: .denied); return }
        partWaiters.append(PartWaiter(key: key, id: id, ticket: ticket, wantsPart: wantsPart,
          renewsBudget: renewsBudget, continuation: continuation))
      }
    } onCancel: { Task { await self.cancelWaiter(ticket: ticket) } }
    guard case let .granted(part) = granted else { throw CancellationError() }
    return part
  }

  /// Returns a slot, adapting the window to the latency of a part that succeeded.
  fileprivate func releasePart(latency: Duration?) {
    activeParts -= 1
    if let latency { adaptWindow(after: latency) }
    grantWaiting()
  }

  /// A part under 5 s grows the window by one; one over 15 s halves it; between, it holds. A
  /// part's latency includes the round trip, so a far server alone must not cap the window.
  func adaptWindow(after latency: Duration) {
    if latency < .seconds(5) { window = min(window + 1, windowLimits.upperBound) }
    else if latency > .seconds(15) { window = max(window / 2, windowLimits.lowerBound) }
  }

  /// A transient failure is congestion until proven otherwise.
  func partFailedTransiently() {
    window = max(window / 2, windowLimits.lowerBound)
  }

  /// Takes a slot, plus the next pending part when asked. A file with nothing left to hand out
  /// takes no slot.
  private func grant(_ key: Key, wantsPart: Bool, renewsBudget: Bool) -> Int? {
    var part: Int?
    if wantsPart {
      guard var entry = entries[key], let next = nextPart(entry) else { return nil }
      entry.unassigned.remove(next)
      entries[key] = entry
      part = next
    }
    activeParts += 1
    nextTicket += 1
    lastGrant[key] = nextTicket
    // Waiting for a new range's slot is not a stall: the budget runs from when it is served.
    if renewsBudget { entries[key]?.lastProgress = .now }
    return part
  }

  private func grantWaiting() {
    partWaiters.removeAll { waiter in
      guard entries[waiter.key]?.id != waiter.id else { return false }
      waiter.continuation.resume(returning: .denied)
      return true
    }
    while activeParts < window {
      // Highest priority first; among equals, the file served least recently; then arrival.
      let ready = partWaiters.indices.filter { !(partWaiters[$0].wantsPart && isHeld(partWaiters[$0].key)) }
      let index = ready.max { lhs, rhs in
        let left = partWaiters[lhs], right = partWaiters[rhs]
        let leftPriority = entries[left.key]?.priority ?? .background
        let rightPriority = entries[right.key]?.priority ?? .background
        if leftPriority != rightPriority { return leftPriority < rightPriority }
        let leftGrant = lastGrant[left.key] ?? 0, rightGrant = lastGrant[right.key] ?? 0
        if leftGrant != rightGrant { return leftGrant > rightGrant }
        return left.ticket > right.ticket
      }
      guard let index else { return }
      let next = partWaiters.remove(at: index)
      next.continuation.resume(returning: .granted(
        part: grant(next.key, wantsPart: next.wantsPart, renewsBudget: next.renewsBudget)
      ))
    }
  }

  private func cancelWaiter(ticket: UInt64) {
    guard let index = partWaiters.firstIndex(where: { $0.ticket == ticket }) else { return }
    partWaiters.remove(at: index).continuation.resume(returning: .denied)
  }

  private func cancelWaiters(id: UUID) {
    partWaiters.removeAll { waiter in
      guard waiter.id == id else { return false }
      waiter.continuation.resume(returning: .denied)
      return true
    }
  }

  /// Answers every caller still waiting with the transfer's outcome, then retires the entry.
  private func finished(_ key: Key, id: UUID, outcome: Result<URL, any Error>) {
    guard let entry = entries[key], entry.id == id else { return }
    switch outcome {
    case let .success(file):
      // The original goes when no waiting caller asked for it; players read a linked copy.
      let kept = publish(file, entry: entry)
      completeStreams(key, id: id, file: kept ?? file)
    case let .failure(error):
      for continuation in entry.callers.values { continuation.resume(throwing: error) }
      keepBytesForPlayers(entry)
    }
    cancelWaiters(id: id)
    entries.removeValue(forKey: key)
    lastGrant.removeValue(forKey: key)
  }

  private func received(_ present: IndexSet, total: UInt64, body: URL?, key: Key, id: UUID) {
    guard var entry = entries[key], entry.id == id else { return }
    if !savedBodies.isEmpty { savedBodies = savedBodies.filter { !Self.matches(entry, $0.key) } }
    let count = Int64(Self.presentBytes(present, total: total))
    if count > entry.received { entry.lastProgress = .now }
    entry.received = count; entry.total = Int64(total)
    entry.present = present; entry.body = body
    entries[key] = entry
    for observer in entry.observers.values { observer(count, Int64(total)) }
    if !byteWaiters.isEmpty { resumeByteWaiters() }
    answerStartCallers(key, id: id)
  }

  /// A transfer found an earlier one's bytes on disk. Players can read them at once, and a
  /// caller after only the file's start may already have it. Returns the part to ask for first,
  /// nil when none is missing.
  private func restored(
    _ present: IndexSet, missing: IndexSet, total: UInt64, body: URL, key: Key, id: UUID
  ) -> Int? {
    guard var entry = entries[key], entry.id == id else { return nil }
    entry.present = present; entry.unassigned = missing; entry.body = body
    entry.received = Int64(Self.presentBytes(present, total: total)); entry.total = Int64(total)
    entries[key] = entry
    savedBodies = savedBodies.filter { !Self.matches(entry, $0.key) }
    if !byteWaiters.isEmpty { resumeByteWaiters() }
    answerStartCallers(key, id: id)
    return nextPart(entry) ?? missing.first
  }

  /// The server disowned the restored bytes: nothing reads them, and the file starts over.
  private func discardedRestored(_ key: Key, id: UUID) {
    guard var entry = entries[key], entry.id == id else { return }
    entry.present = IndexSet(); entry.unassigned = IndexSet()
    entry.received = 0; entry.total = 0; entry.body = nil
    entries[key] = entry
  }
  /// What is left of a file's stall budget. It does not run in the background, and restarts on
  /// return to the foreground: a stall there is the system suspending the app, so a file locked
  /// away for ten minutes resumes on return instead of failing on its first dead socket.
  private func remaining(_ key: Key, id: UUID) -> Duration {
    guard let entry = entries[key], entry.id == id else { return .zero }
    let budget = entry.request.stallBudget ?? retryBudget
    guard let start = lifecycle.budgetStart(lastProgress: entry.lastProgress) else { return budget }
    return ContinuousClock.now.duration(to: start.advanced(by: budget))
  }
  private func retryDelay(_ attempt: Int) -> Duration { min(retryBaseDelay * (1 << min(attempt, 3)), .seconds(8)) }

  private static func validate(_ request: Request) throws {
    guard request.destination.isFileURL, !request.destination.path.contains("\0"), request.maximumByteCount > 0,
          validFileID(request.fileUniqueID),
          [request.message != nil, request.peerPhoto != nil, request.sticker != nil, request.gif != nil]
          .count(where: \.self) <= 1,
          request.gif.map({ $0.gifID != 0 }) ?? true,
          request.sticker.map({ $0.stickerID != 0 }) ?? true,
          request.peerPhoto.map({ $0.photoID > 0 && !$0.size.isEmpty }) ?? true,
          request.message.map({ $0.chatID > 0 && $0.messageID > 0 && $0.chatID <= 2_147_483_647 && $0.messageID <= 2_147_483_647 }) ?? true
    else { throw NativeFileDownloadError.invalidRequest }
  }

  private static func validFileID(_ file: String) -> Bool {
    (6 ... 128).contains(file.utf8.count) && file.utf8.allSatisfy {
      (48 ... 57).contains($0) || (65 ... 90).contains($0) || (97 ... 122).contains($0) || $0 == 45 || $0 == 95
    }
  }

  private static var partSize: UInt64 { UInt64(NativeFileDownloader.partSize) }
  static func partCount(total: UInt64) -> Int { Int((total + partSize - 1) / partSize) }
  private static func partEnd(_ index: Int, total: UInt64) -> UInt64 { min(UInt64(index + 1) * partSize, total) }
  private static func presentBytes(_ parts: IndexSet, total: UInt64) -> UInt64 {
    parts.reduce(0) { $0 + partEnd($1, total: total) - UInt64($1) * partSize }
  }

  /// Parts a saved record vouches for, distrusting any that the body does not fully hold.
  private static func restoredParts(
    _ saved: NativeDownloadRecord?, accountID: Int64, fileUniqueID: String, maximumByteCount: UInt64, bodyLength: UInt64
  ) -> IndexSet? {
    guard let saved, saved.v == 1 || saved.v == 2, saved.accountID == accountID,
          saved.fileUniqueID == fileUniqueID, saved.totalSize > 0,
          saved.totalSize <= maximumByteCount, bodyLength <= saved.totalSize
    else { return nil }
    let total = saved.totalSize
    let count = partCount(total: total)
    var claimed = IndexSet()
    if saved.v == 1 {
      // A v1 body is a contiguous prefix of whole parts.
      claimed.insert(integersIn: 0 ..< count)
    } else {
      for range in saved.parts ?? [] {
        guard range.count == 2, range[0] < range[1], Int(range[1]) <= count else { return nil }
        claimed.insert(integersIn: Int(range[0]) ..< Int(range[1]))
      }
    }
    return claimed.filteredIndexSet { partEnd($0, total: total) <= bodyLength }
  }

  /// Flushes the body to stable storage, past the drive cache that a plain fsync leaves on Darwin.
  /// Costly, so only a finished file pays it, right before it is published.
  private static func fullSync(_ descriptor: Int32) throws {
    if fcntl(descriptor, F_FULLFSYNC) == 0 { return }
    guard fsync(descriptor) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
  }

  /// Orders the body's writes before any later write, such as the map that claims them. That is
  /// all the map needs, and far cheaper than a full flush once a second per file.
  private static func barrierSync(_ descriptor: Int32) throws {
    if fcntl(descriptor, F_BARRIERFSYNC) == 0 { return }
    guard fsync(descriptor) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
  }

  /// At most this many ranges are recorded; a pathological map keeps its first ranges.
  private static let maximumRecordedRanges = 512

  private static func encodeRecord(_ request: Request, total: UInt64, parts: IndexSet) throws -> Data {
    let ranges = parts.rangeView.prefix(maximumRecordedRanges).map { [UInt32($0.lowerBound), UInt32($0.upperBound)] }
    return try JSONEncoder().encode(NativeDownloadRecord(
      v: 2, accountID: request.accountID, fileUniqueID: request.fileUniqueID, totalSize: total,
      chatID: request.message?.chatID, messageID: request.message?.messageID, parts: ranges
    ))
  }

  @concurrent
  private static func materialize(_ request: Request, owner: NativeDownloadManager, id: UUID) async throws -> URL {
    let destination = request.destination
    try Task.checkCancellation(); try request.validateAccount()
    if FileManager.default.fileExists(atPath: destination.path) { throw POSIXError(.EEXIST) }
    let persistent = request.accountID > 0
    let body = persistent ? partial(request.fileUniqueID, in: destination.deletingLastPathComponent()) :
      destination.deletingLastPathComponent().appendingPathComponent(".\(destination.lastPathComponent).inline-download-\(UUID().uuidString).partial")
    let metadata = body.appendingPathExtension("json")
    let descriptor = body.withUnsafeFileSystemRepresentation { path in
      path.map { Darwin.open($0, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, S_IRUSR | S_IWUSR) } ?? -1
    }
    guard descriptor >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else { try? handle.close(); throw POSIXError(.EBUSY) }
    var retain = false
    var complete = false
    var present = IndexSet()
    var total: UInt64 = 0
    defer {
      if !complete && !retain { try? FileManager.default.removeItem(at: metadata) }
      if !complete && !retain { try? FileManager.default.removeItem(at: body) }
      // Keep the original staging flock until cleanup has relinquished paths.
      try? handle.close()
    }
    func reset() throws {
      present = IndexSet(); total = 0
      try handle.truncate(atOffset: 0)
    }
    do {
      let saved = persistent ? record(at: metadata) : nil
      let length = try handle.seekToEnd()
      if let restored = restoredParts(saved, accountID: request.accountID, fileUniqueID: request.fileUniqueID,
                                      maximumByteCount: request.maximumByteCount, bodyLength: length), let saved {
        present = restored; total = saved.totalSize
      } else {
        try reset()
      }
      var base = GetFilePartInput()
      base.fileUniqueID = request.fileUniqueID; base.limit = NativeFileDownloader.partSize
      if let message = request.message { base.message = message }
      // A peer photo location names its file; the request's file ID is only a local key.
      if let peerPhoto = request.peerPhoto { base.peerPhoto = peerPhoto; base.fileUniqueID = "" }
      if let sticker = request.sticker { base.sticker = sticker; base.fileUniqueID = "" }
      if let gif = request.gif { base.gif = gif; base.fileUniqueID = "" }
      func input(_ index: Int) -> GetFilePartInput {
        var input = base; input.offset = UInt64(index) * partSize; return input
      }
      // The first range authorizes the file and confirms its size before saved bytes are published.
      // It is the part a player or the file's start needs, else the first missing one. With every
      // part present, it re-reads the last one, then publishes the verified body.
      let count = total > 0 ? partCount(total: total) : 0
      var firstIndex = 0
      if count > 0 {
        let wanted = await owner.restored(
          present, missing: IndexSet(integersIn: 0 ..< count).subtracting(present), total: total, body: body,
          key: request.key, id: id
        )
        try Task.checkCancellation()
        firstIndex = wanted ?? count - 1
      }
      var first: GetFilePartResult
      do {
        first = try await fetchWithSlot(input(firstIndex), request: request, owner: owner, id: id)
      } catch {
        guard !present.isEmpty, isGeometryFailure(error) else { throw error }
        await owner.discardedRestored(request.key, id: id)
        try reset()
        first = try await fetchWithSlot(input(0), request: request, owner: owner, id: id)
      }
      if total > 0 && first.totalSize != total {
        await owner.discardedRestored(request.key, id: id)
        try reset()
        first = try await fetchWithSlot(input(0), request: request, owner: owner, id: id)
      }
      total = first.totalSize
      var lastMapWrite = ContinuousClock.now
      func writeMap() throws {
        guard persistent else { return }
        try encodeRecord(request, total: total, parts: present).write(to: metadata, options: .atomic)
        lastMapWrite = .now
      }
      try writeMap()
      await owner.received(present, total: total, body: body, key: request.key, id: id)
      func write(_ part: GetFilePartResult) async throws {
        try Task.checkCancellation(); try request.validateAccount()
        guard part.totalSize == total, part.offset % partSize == 0, part.offset < total else {
          throw NativeFileDownloadError.invalidResponse
        }
        let index = Int(part.offset / partSize)
        guard !present.contains(index) else { return }
        try handle.seek(toOffset: part.offset)
        try handle.write(contentsOf: part.data)
        present.insert(index)
        // Bytes reach disk before the map that claims them; at most one map write a second.
        if persistent, ContinuousClock.now - lastMapWrite >= .seconds(1) {
          try barrierSync(descriptor)
          try writeMap()
        }
        await owner.received(present, total: total, body: body, key: request.key, id: id)
      }
      try await write(first)
      let missing = (0 ..< partCount(total: total)).filter { !present.contains($0) }
      await owner.setPendingParts(missing, key: request.key, id: id)
      let template = base
      try await withThrowingTaskGroup(of: GetFilePartResult?.self) { group in
        // Each request takes whichever part the scheduler hands it when its slot is granted.
        var spawned = 0
        var queued = 0
        func refill() {
          while queued < maximumQueuedParts, spawned < missing.count {
            spawned += 1; queued += 1
            group.addTask { try await fetchNextPart(template, request: request, owner: owner, id: id) }
          }
        }
        refill()
        // Each range is written as it arrives, in any order, so nothing waits in memory.
        while let result = try await group.next() {
          queued -= 1
          if let part = result { try await write(part) }
          try Task.checkCancellation(); try request.validateAccount()
          refill()
        }
      }
      guard present.count == partCount(total: total), try handle.seekToEnd() == total else {
        throw NativeFileDownloadError.invalidResponse
      }
      try fullSync(descriptor)
      try Task.checkCancellation(); try request.validateAccount()
      // Players stop reading the body by path; they move to the published file.
      await owner.received(present, total: total, body: nil, key: request.key, id: id)
      if persistent {
        // Retire our sidecar before rename frees the stable body pathname for a
        // successor. Only this owner writes it; duplicates track locations in memory.
        try FileManager.default.removeItem(at: metadata)
      }
      let result = body.withUnsafeFileSystemRepresentation { source in
        destination.withUnsafeFileSystemRepresentation { target in
          guard let source, let target else { return EINVAL }
          return Darwin.renameatx_np(AT_FDCWD, source, AT_FDCWD, target, UInt32(RENAME_EXCL)) == 0 ? 0 : errno
        }
      }
      guard result == 0 else { throw POSIXError(POSIXErrorCode(rawValue: result) ?? .EIO) }
      complete = true
      return destination
    } catch {
      // Stopping never discards verified bytes; only a file the server refuses or corrupts goes.
      // A CDN failure says nothing about bytes already verified, so those stay too, unless the
      // CDN's object changed under them.
      let cdnFailure = error as? CDNRangeError
      retain = persistent && !present.isEmpty && total > 0 && (try? request.validateAccount()) != nil &&
        (error is CancellationError || (cdnFailure != nil && cdnFailure != .objectChanged) ||
         NativeFileDownloader.isRetryableTransportFailure(error) || (error as? POSIXError)?.code == .EEXIST)
      if retain {
        // Rename did not free the body pathname on EEXIST, so the original flock still protects
        // restoring the map for complete-body recovery. A map is written only over synced bytes;
        // if the sync fails the previous map stays, claiming less.
        if (try? barrierSync(descriptor)) != nil {
          try? encodeRecord(request, total: total, parts: present).write(to: metadata, options: .atomic)
        }
      }
      throw error
    }
  }

  /// The next part the scheduler hands this file, under its slot; nil when none remain.
  @concurrent
  private static func fetchNextPart(
    _ base: GetFilePartInput, request: Request, owner: NativeDownloadManager, id: UUID
  ) async throws -> GetFilePartResult? {
    guard let index = try await owner.acquireNextPart(request.key, id: id) else { return nil }
    var input = base
    input.offset = UInt64(index) * partSize
    return try await fetchHoldingSlot(input, request: request, owner: owner, id: id)
  }

  /// One range under a freshly acquired slot.
  @concurrent
  private static func fetchWithSlot(
    _ input: GetFilePartInput, request: Request, owner: NativeDownloadManager, id: UUID
  ) async throws -> GetFilePartResult {
    try await owner.acquirePart(request.key, id: id, renewsBudget: true)
    return try await fetchHoldingSlot(input, request: request, owner: owner, id: id)
  }

  /// Fetches a range under a slot the caller holds and always releases it. Transient failures
  /// retry within the file's budget; the slot goes back during each backoff, so a flaky range
  /// never keeps other files waiting while it sleeps.
  @concurrent
  private static func fetchHoldingSlot(
    _ input: GetFilePartInput, request: Request, owner: NativeDownloadManager, id: UUID
  ) async throws -> GetFilePartResult {
    var attempt = 0
    while true {
      do {
        let (part, latency) = try await attemptPart(input, request: request, owner: owner, id: id)
        await owner.releasePart(latency: latency)
        return part
      } catch {
        await owner.releasePart(latency: nil)
        try Task.checkCancellation(); try request.validateAccount()
        guard NativeFileDownloader.isRetryableTransportFailure(error) else { throw error }
        await owner.partFailedTransiently()
        let delay = await owner.retryDelay(attempt)
        let remaining = await owner.remaining(request.key, id: id)
        guard remaining > .zero else { throw error }
        attempt += 1
        try await Task.sleep(for: min(delay, remaining))
        try await owner.acquirePart(request.key, id: id, renewsBudget: false)
      }
    }
  }

  private static func isGeometryFailure(_ error: any Error) -> Bool {
    if let error = error as? NativeFileDownloadError {
      switch error {
      case .invalidRequest, .invalidResponse: return true
      case .integrity, .fileTooLarge, .inaccessible: return false
      }
    }
    if case let .rpcError(_, _, status)? = error as? RealtimeDirectRpcError { return status == 400 }
    return false
  }

  /// One verified attempt at a range within the file's remaining budget, with its latency.
  @concurrent
  private static func attemptPart(
    _ input: GetFilePartInput, request: Request, owner: NativeDownloadManager, id: UUID
  ) async throws -> (GetFilePartResult, Duration) {
    try Task.checkCancellation(); try request.validateAccount()
    let remaining = await owner.remaining(request.key, id: id)
    guard remaining > .zero else { throw RealtimeDirectRpcError.timeout }
    let started = ContinuousClock.now
    let part = try await request.transport.fetchFilePart(input, timeout: min(.seconds(30), remaining))
    let latency = ContinuousClock.now - started
    try Task.checkCancellation(); try request.validateAccount()
    guard part.offset == input.offset, part.totalSize > 0, part.totalSize <= UInt64(Int64.max), part.totalSize >= input.offset else {
      throw NativeFileDownloadError.invalidResponse
    }
    guard part.totalSize <= request.maximumByteCount else { throw NativeFileDownloadError.fileTooLarge }
    let expected = min(UInt64(input.limit), part.totalSize - input.offset)
    guard UInt64(part.data.count) == expected, part.sha256.count == 32 else { throw NativeFileDownloadError.invalidResponse }
    guard Data(SHA256.hash(data: part.data)) == part.sha256 else { throw NativeFileDownloadError.integrity }
    return (part, latency)
  }
}

/// Transport facade; account-bound app downloads route through the shared owner.
public struct NativeFileDownloader: Sendable {
  static let partSize: UInt32 = 524_288
  private let transport: any NativeFilePartFetching
  private let manager: NativeDownloadManager
  public init(transport: any NativeFilePartFetching) { self.transport = transport; manager = .shared }
  init(transport: any NativeFilePartFetching, manager: NativeDownloadManager) { self.transport = transport; self.manager = manager }
  @concurrent
  public func download(fileUniqueID: String, message: FileMessageLocation? = nil, to destination: URL,
    maximumByteCount: UInt64 = 500_000_000, progress: @escaping @Sendable (Int64, Int64) -> Void = { _, _ in }) async throws -> URL {
    try await manager.download(.init(accountID: -Int64.random(in: 1 ... Int64.max), fileUniqueID: fileUniqueID,
      message: message, destination: destination, maximumByteCount: maximumByteCount, transport: transport), progress: progress)
  }
  static func isRetryableTransportFailure(_ error: any Error) -> Bool {
    if let error = error as? CDNRangeError { return error.isTransient }
    if let error = error as? RealtimeDirectRpcError {
      switch error {
      case .notConnected, .timeout, .commitOutcomeUnknown: return true
      case let .unknown(underlying): return isRetryableNetworkFailure(underlying)
      case let .rpcError(code, _, status): return (code == .internalError && status == 408) || (code == .rateLimit && status == 429)
      case .notAuthorized, .capacityExceeded: return false
      }
    }
    return isRetryableNetworkFailure(error)
  }
  private static func isRetryableNetworkFailure(_ error: any Error) -> Bool {
    let error = error as NSError
    guard error.domain == NSURLErrorDomain else { return false }
    switch URLError.Code(rawValue: error.code) {
    case .timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed: return true
    default: return false
    }
  }
}

/// Fetch identity at explicit download admission, without adding persistent media
/// fields for the experiment. Bind all RPCs to the account that started it.
struct NativeMessageFileDownload: NativeFilePartFetching {
  static let freshRequestReplayMessage = "Retry getFilePart with a fresh request ID"

  enum Media: Sendable {
    case document(Int64)
    case video(Int64)
    case voice(Int64)
  }

  let auth: AuthHandle
  let accountToken: AuthAccountMutationToken

  init(auth: AuthHandle = Auth.shared.handle) throws {
    self.auth = auth
    accountToken = try auth.beginAccountMutation()
  }

  func fetchFilePart(_ input: GetFilePartInput, timeout: Duration) async throws -> GetFilePartResult {
    let deadline = ContinuousClock.now.advanced(by: timeout)
    let result = try await Self.callFilePartRPCWithReplay(
      call: {
        // Reconnect and the range RPC share this attempt's remaining budget.
        let remaining = ContinuousClock.now.duration(to: deadline)
        guard remaining > .zero else { throw RealtimeDirectRpcError.timeout }
        return try await Api.realtime.withUserInitiatedConnection(
          accountToken: accountToken, timeout: remaining
        ) { realtime in
          let remaining = ContinuousClock.now.duration(to: deadline)
          guard remaining > .zero else { throw RealtimeDirectRpcError.timeout }
          return try await realtime.callRpcDirect(
            method: .getFilePart,
            input: .getFilePart(input),
            timeout: remaining,
            accountToken: accountToken
          )
        }
      },
      validateAccount: { try auth.validateAccountMutation(accountToken) }
    )
    guard case let .getFilePart(part)? = result else { throw NativeFileDownloadError.invalidResponse }
    return part
  }

  static func callFilePartRPCWithReplay(
    call: () async throws -> RpcResult.OneOf_Result?,
    validateAccount: () throws -> Void
  ) async throws -> RpcResult.OneOf_Result? {
    for attempt in 0 ... 1 {
      let result: RpcResult.OneOf_Result?
      do {
        result = try await call()
      } catch {
        try validateAccount()
        guard attempt == 0, isFreshRequestReplayTombstone(error) else { throw error }
        continue
      }
      try validateAccount()
      return result
    }
    throw NativeFileDownloadError.invalidResponse
  }

  private static func isFreshRequestReplayTombstone(_ error: any Error) -> Bool {
    guard let error = error as? RealtimeDirectRpcError,
          case let .rpcError(errorCode, message, code) = error
    else {
      return false
    }
    return errorCode == .rateLimit && code == 429 && message == freshRequestReplayMessage
  }

  /// How long native may stall before the CDN takes over: the fallback resumes the same
  /// partial, so leaving early costs nothing.
  static let fallbackStallBudget: Duration = .seconds(30)

  func download(
    media: Media, message: Message, to destination: URL, fallback link: CDNLink? = nil,
    priority: NativeDownloadPriority = .visible,
    progress: @escaping @Sendable (Int64, Int64) -> Void
  ) async throws -> NativeDownloadOutcome {
    var location = FileMessageLocation()
    location.chatID = message.chatId
    location.messageID = message.messageId
    // Like Telegram, a stopped file looks like any remote file until it is asked for again;
    // then its progress starts at what it already holds, not at zero until the first round trip.
    await Self.reportSavedProgress(
      manager: .shared, accountID: accountToken.userID, location: location,
      directory: destination.deletingLastPathComponent(), progress: progress
    )
    let fileID = try await lookUpFileID(media: media, message: message, location: location)
    let auth = auth
    let accountToken = accountToken
    let provenance = location
    return try await Self.downloadWithRangeFallback(
      manager: .shared, native: self, link: link, progress: progress,
      validateAccount: { try auth.validateAccountMutation(accountToken) }
    ) { transport, stallBudget in
      .init(
        accountID: accountToken.userID, fileUniqueID: fileID, message: provenance, destination: destination,
        accountToken: accountToken, validateAccount: { try auth.validateAccountMutation(accountToken) },
        priority: priority, stallBudget: stallBudget, transport: transport
      )
    }
  }

  /// Fetches only the file's start, for a player to begin at once (see
  /// `NativeDownloadManager.downloadStart`). `destination` names the folder its partial is in.
  func downloadStart(
    media: Media, message: Message, to destination: URL, byteCount: UInt64, manager: NativeDownloadManager
  ) async throws {
    var location = FileMessageLocation()
    location.chatID = message.chatId
    location.messageID = message.messageId
    let fileID = try await lookUpFileID(media: media, message: message, location: location)
    let auth = auth
    let accountToken = accountToken
    try await manager.downloadStart(.init(
      accountID: accountToken.userID, fileUniqueID: fileID, message: location, destination: destination,
      accountToken: accountToken, validateAccount: { try auth.validateAccountMutation(accountToken) },
      priority: .prefetch, stallBudget: Self.fallbackStallBudget, transport: self
    ), byteCount: byteCount)
  }

  /// The file's ID, from the message as the server has it now.
  private func lookUpFileID(media: Media, message: Message, location: FileMessageLocation) async throws -> String {
    let peer = message.peerId.toInputPeer()
    let messageID = message.messageId
    let accountToken = accountToken
    let response = try await Self.retryingTransientFailures(
      validateAccount: { try auth.validateAccountMutation(accountToken) }
    ) {
      try await Api.realtime.withUserInitiatedConnection(
        accountToken: accountToken, timeout: .seconds(60)
      ) { realtime in
        try await realtime.callRpcDirect(
          method: .getMessages,
          input: .getMessages(.with {
            $0.peerID = peer
            $0.messageIds = [messageID]
          }), timeout: .seconds(30), accountToken: accountToken
        )
      }
    }
    try auth.validateAccountMutation(accountToken)
    guard case let .getMessages(messages)? = response else { throw NativeFileDownloadError.invalidResponse }
    return try Self.fileID(in: messages, media: media, location: location)
  }

  /// Runs `call` again after a transient transport failure, a few times. The lookup before a
  /// transfer is the step most likely to be cut by suspension (its timeout runs out while the app
  /// is away, then fails on return); giving up there would restart the file as a whole-file CDN
  /// download that cannot resume.
  static func retryingTransientFailures<Value: Sendable>(
    attempts: Int = 3, baseDelay: Duration = .seconds(1),
    validateAccount: () throws -> Void,
    _ call: () async throws -> Value
  ) async throws -> Value {
    var attempt = 0
    while true {
      do {
        return try await call()
      } catch {
        attempt += 1
        try Task.checkCancellation(); try validateAccount()
        guard attempt < attempts, NativeFileDownloader.isRetryableTransportFailure(error) else { throw error }
        try await Task.sleep(for: baseDelay * (1 << (attempt - 1)))
      }
    }
  }

  /// Reports the bytes a stopped download of this message already holds, so a resumed file's
  /// progress starts where it left off. Reports nothing for a fresh, finished or running file.
  static func reportSavedProgress(
    manager: NativeDownloadManager, accountID: Int64, location: FileMessageLocation, directory: URL,
    progress: @Sendable (Int64, Int64) -> Void
  ) async {
    let saved = await manager.savedPartials(accountID: accountID, in: [directory])
      .first { $0.chatID == location.chatID && $0.messageID == location.messageID }
    if let saved { progress(saved.bytesReceived, saved.totalBytes) }
  }

  /// Downloads a file whose identity the caller already holds, such as a stored photo size,
  /// without re-fetching its message. The message location still authorizes every range.
  func download(
    fileID: String, location: FileMessageLocation, to destination: URL,
    priority: NativeDownloadPriority = .visible, stallBudget: Duration? = fallbackStallBudget,
    progress: @escaping @Sendable (Int64, Int64) -> Void = { _, _ in }
  ) async throws -> URL {
    let auth = auth
    let accountToken = accountToken
    return try await NativeDownloadManager.shared.download(.init(
      accountID: accountToken.userID, fileUniqueID: fileID, message: location, destination: destination,
      accountToken: accountToken, validateAccount: { try auth.validateAccountMutation(accountToken) },
      priority: priority, stallBudget: stallBudget, transport: self
    ), progress: progress)
  }

  /// Downloads natively, and if that fails for a reason the CDN could get past, lets the CDN
  /// fill the same partial with range requests. Permission failures and cancellation never fall
  /// back, and a changed account stops both.
  static func downloadWithRangeFallback(
    manager: NativeDownloadManager,
    native: any NativeFilePartFetching,
    link: CDNLink?,
    progress: @escaping @Sendable (Int64, Int64) -> Void,
    validateAccount: @Sendable () throws -> Void,
    request: @Sendable (any NativeFilePartFetching, Duration?) -> NativeDownloadManager.Request
  ) async throws -> NativeDownloadOutcome {
    let nativeRequest = request(native, link == nil ? nil : fallbackStallBudget)
    do {
      let file = try await manager.download(nativeRequest, progress: progress)
      return NativeDownloadOutcome(file: file, fallback: nil)
    } catch {
      guard let link, !Task.isCancelled, !(error is CancellationError), !isPermissionFailure(error),
            (error as? POSIXError)?.code != .EEXIST, (try? validateAccount()) != nil
      else { throw error }
      do {
        let source = CDNRangeSource(link: link, acceptsHTML: DownloadedFileValidation.mayBeHTML(nativeRequest.destination))
        let file = try await manager.download(request(source, nil), progress: progress)
        return NativeDownloadOutcome(file: file, fallback: error)
      } catch let cdnError {
        if Task.isCancelled || cdnError is CancellationError { throw cdnError }
        throw NativeRangeFallbackFailure(native: error, cdn: cdnError)
      }
    }
  }

  /// Only explicit refusals. The server answers 400 both for a file this message cannot reach
  /// and for a legacy file it has no size or path for, and 404 for one it cannot find; the client
  /// cannot tell them apart, and the signed CDN link may still serve the legacy ones.
  static func isPermissionFailure(_ error: any Error) -> Bool {
    if error is AuthStorageError { return true }
    if case .inaccessible? = error as? NativeFileDownloadError { return true }
    if case .notAuthorized? = error as? RealtimeDirectRpcError { return true }
    if case let .rpcError(code, _, status)? = error as? RealtimeDirectRpcError {
      return status == 401 || status == 403 || code == .unauthenticated
    }
    return false
  }

  static func fileID(in result: GetMessagesResult, media: Media, location: FileMessageLocation) throws -> String {
    guard location.chatID > 0, location.messageID > 0,
          let message = result.messages.first(where: { $0.chatID == location.chatID && $0.id == location.messageID })
    else { throw NativeFileDownloadError.inaccessible }
    let fileID: String
    switch (media, message.media.media) {
    case let (.document(id), .document(value)?) where id > 0 && value.document.id == id:
      fileID = value.document.fileUniqueID
    case let (.video(id), .video(value)?) where id > 0 && value.video.id == id:
      fileID = value.video.fileUniqueID
    case let (.voice(id), .voice(value)?) where id > 0 && value.voice.id == id:
      fileID = value.voice.fileUniqueID
    default:
      throw NativeFileDownloadError.inaccessible
    }
    guard !fileID.isEmpty else { throw NativeFileDownloadError.inaccessible }
    return fileID
  }
}
