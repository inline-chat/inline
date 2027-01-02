import Auth
import Combine
import Foundation
import GRDB
import Logger
import RealtimeV2

/// Immutable history-continuity evidence for one loaded transcript window.
/// Message rows are materialization only; certified continuity and edges are
/// derived from the persisted history-hole intervals.
public struct MessageHistoryCoverageProjection: Sendable, Equatable {
  public static let unknown = MessageHistoryCoverageProjection(
    messages: [],
    holes: [
      MessageHistoryHole(
        chatId: 0,
        lowerId: 1,
        upperId: MessageHistoryHole.positiveMessageIDMax
      ),
    ],
    olderCandidateMessageID: nil,
    newerCandidateMessageID: nil
  )

  /// The oldest row reaches its nearest local candidate, or absolute start,
  /// without crossing a persisted hole.
  public let hasCertifiedOlderEdge: Bool
  /// The newest row reaches its nearest local candidate, or absolute tail,
  /// without crossing a persisted hole.
  public let hasCertifiedNewerEdge: Bool
  /// No newer local candidate exists and coverage reaches the positive tail.
  public let isAtCertifiedLiveEnd: Bool

  private let unknownRanges: [ClosedRange<Int64>]

  init(
    messages: [FullMessage],
    holes: [MessageHistoryHole],
    olderCandidateMessageID: Int64?,
    newerCandidateMessageID: Int64?
  ) {
    self.init(
      serverMessageIDs: Self.serverMessageIDs(in: messages), holes: holes,
      olderCandidateMessageID: olderCandidateMessageID, newerCandidateMessageID: newerCandidateMessageID
    )
  }

  /// The lowest and highest server ID among the rows. A send without one has no place in history yet.
  static func serverMessageIDs(in messages: [FullMessage]) -> ClosedRange<Int64>? {
    var lowest = Int64.max
    var highest = Int64.min
    for index in messages.indices {
      let id = messages[index].message.messageId
      guard id > 0 else { continue }
      lowest = min(lowest, id)
      highest = max(highest, id)
    }
    return lowest <= highest ? lowest ... highest : nil
  }

  fileprivate init(
    serverMessageIDs: ClosedRange<Int64>?,
    holes: [MessageHistoryHole],
    olderCandidateMessageID: Int64?,
    newerCandidateMessageID: Int64?
  ) {
    let unknownRanges = Self.normalizedRanges(holes)
    self.unknownRanges = unknownRanges

    guard let oldestMessageID = serverMessageIDs?.lowerBound, let newestMessageID = serverMessageIDs?.upperBound else {
      hasCertifiedOlderEdge = unknownRanges.isEmpty && olderCandidateMessageID == nil
      hasCertifiedNewerEdge = unknownRanges.isEmpty && newerCandidateMessageID == nil
      isAtCertifiedLiveEnd = hasCertifiedNewerEdge
      return
    }

    let olderBoundaryID = olderCandidateMessageID ?? 1
    hasCertifiedOlderEdge = !Self.intersects(
      unknownRanges,
      lowerID: min(olderBoundaryID, oldestMessageID),
      upperID: max(olderBoundaryID, oldestMessageID)
    )

    let newerBoundaryID = newerCandidateMessageID ?? MessageHistoryHole.positiveMessageIDMax
    hasCertifiedNewerEdge = !Self.intersects(
      unknownRanges,
      lowerID: min(newestMessageID, newerBoundaryID),
      upperID: max(newestMessageID, newerBoundaryID)
    )
    isAtCertifiedLiveEnd = newerCandidateMessageID == nil && hasCertifiedNewerEdge
  }

  /// Returns whether two materialized rows belong to one certified history
  /// interval. Optimistic rows do not represent persisted history coordinates.
  public func isCertifiedContinuation(
    between firstMessageID: Int64,
    and secondMessageID: Int64
  ) -> Bool {
    guard firstMessageID > 0, secondMessageID > 0, firstMessageID != secondMessageID else { return true }
    return !Self.intersects(
      unknownRanges,
      lowerID: min(firstMessageID, secondMessageID),
      upperID: max(firstMessageID, secondMessageID)
    )
  }

  /// A cached resource or search row is not evidence that transcript history
  /// through its coordinate has been loaded.
  public func isCertifiedMessage(_ messageID: Int64) -> Bool {
    messageID > 0 && !Self.intersects(unknownRanges, lowerID: messageID, upperID: messageID)
  }

  /// Selects one continuous materialized component. Consecutive cached IDs can
  /// stay visible without certifying history; sparse rows require coverage to
  /// cross an unknown interval.
  public func contiguousWindow(
    from messages: [FullMessage],
    around anchorID: Int64? = nil
  ) -> [FullMessage] {
    let ids = Array(Set(messages.lazy.map(\.message.messageId).filter { $0 > 0 })).sorted()
    guard let newestID = ids.last else { return messages }
    let coordinate = anchorID ?? newestID
    let anchorIndex = ids.firstIndex(where: { $0 >= coordinate }) ?? (ids.count - 1)
    var lower = anchorIndex
    var upper = anchorIndex
    while lower > 0,
          ids[lower] - ids[lower - 1] == 1
            || isCertifiedContinuation(between: ids[lower - 1], and: ids[lower])
    {
      lower -= 1
    }
    while upper + 1 < ids.count,
          ids[upper + 1] - ids[upper] == 1
            || isCertifiedContinuation(between: ids[upper], and: ids[upper + 1])
    {
      upper += 1
    }
    let includesLiveRows = upper == ids.count - 1 && anchorID == nil
    return messages.filter {
      let id = $0.message.messageId
      return id > 0 ? (ids[lower] ... ids[upper]).contains(id) : includesLiveRows
    }
  }

  /// Returns the highest concrete read marker that can advance from the
  /// authoritative dialog frontier without crossing unknown history.
  ///
  /// A hole beginning immediately after (or containing) the current frontier
  /// rejects the advance. A later hole caps it at the last certified ID before
  /// that hole. Optimistic IDs never become server read coordinates.
  public func certifiedReadMaxID(
    after currentReadMaxID: Int64,
    through highestVisibleIncomingID: Int64
  ) -> Int64? {
    let frontier = max(0, currentReadMaxID)
    guard highestVisibleIncomingID > frontier, highestVisibleIncomingID > 0 else { return nil }

    guard let firstUnknownRange = unknownRanges.first(where: {
      $0.upperBound > frontier && $0.lowerBound <= highestVisibleIncomingID
    }) else {
      return highestVisibleIncomingID
    }

    let cappedReadMaxID = firstUnknownRange.lowerBound - 1
    return cappedReadMaxID > frontier ? cappedReadMaxID : nil
  }

  private static func normalizedRanges(_ holes: [MessageHistoryHole]) -> [ClosedRange<Int64>] {
    var ranges: [ClosedRange<Int64>] = []
    for hole in holes.sorted(by: { $0.lowerId < $1.lowerId }) {
      let lower = max(1, hole.lowerId)
      let upper = min(MessageHistoryHole.positiveMessageIDMax, hole.upperId)
      guard lower <= upper else { continue }
      guard let previous = ranges.last else {
        ranges.append(lower ... upper)
        continue
      }

      let touchesPrevious = previous.upperBound == MessageHistoryHole.positiveMessageIDMax
        || lower <= previous.upperBound + 1
      if touchesPrevious {
        ranges[ranges.count - 1] = previous.lowerBound ... max(previous.upperBound, upper)
      } else {
        ranges.append(lower ... upper)
      }
    }
    return ranges
  }

  private static func intersects(
    _ ranges: [ClosedRange<Int64>],
    lowerID: Int64,
    upperID: Int64
  ) -> Bool {
    var lowerBound = 0
    var upperBound = ranges.count
    while lowerBound < upperBound {
      let middle = lowerBound + (upperBound - lowerBound) / 2
      if ranges[middle].upperBound < lowerID {
        lowerBound = middle + 1
      } else {
        upperBound = middle
      }
    }
    guard lowerBound < ranges.count else { return false }
    return ranges[lowerBound].lowerBound <= upperID
  }
}

// todos
// - listen to changes of count to first id - last id to detect new messages in between
// - do a refetch on update instead of manually checking things (90/10)
// -

@MainActor
public class MessagesProgressiveViewModel {
  // props
  public let peer: Peer
  public var reversed: Bool = false

  // state
  public var messagesByID: [Int64: FullMessage] = [:]
  public var messages: [FullMessage] = [] {
    didSet {
      // `changeRows` updates the entries it changes itself.
      guard !isChangingRowsInPlace else { return }
      messagesByID = Dictionary(uniqueKeysWithValues: messages.map { ($0.id, $0) })
    }
  }

  private var isChangingRowsInPlace = false
  /// The window `trimWindow` is reading coverage for; its row publications wait for that read.
  /// A replacement window (a jump, a reload into another place) publishes as usual.
  private var trimmingEpoch: UInt64?
  var isTrimmingWindow: Bool { trimmingEpoch == windowEpoch }
  /// Ordered, revisioned row snapshots of this window (`ChatRowFeed.swift`).
  public let rowFeed = ChatRowFeed()

  // Used to ignore range when reloading if at bottom
  private var atBottom: Bool = true
  private var historyAnchorID: Int64?
  // note: using date is most reliable as our sorting is based on date
  private var minDate: Date = .init()
  private var maxDate: Date = .init()
  /// The edges of the loaded window: what is loaded, and what can be loaded past it. Nil until a
  /// first window is read. Every paging answer below comes from this one value.
  private(set) var windowMetadata: LoadedWindowMetadata?
  public var oldestLoadedMessageId: Int64? { windowMetadata?.oldestLoadedMessageId }
  public var newestLoadedMessageId: Int64? { windowMetadata?.newestLoadedMessageId }
  public var canLoadOlderFromLocal: Bool { windowMetadata?.canLoadOlderFromLocal ?? false }
  public var canLoadNewerFromLocal: Bool { windowMetadata?.canLoadNewerFromLocal ?? false }
  public var historyCoverage: MessageHistoryCoverageProjection { windowMetadata?.historyCoverage ?? .unknown }
  private var hasNewerLocalMessages: Bool { windowMetadata?.hasNewerLocalMessages ?? false }
  /// Live changes that had to read the window's edges from the database on the main thread, for tests.
  private(set) var liveMetadataDatabaseReads = 0
  public var needsNewerHistoryRepair: Bool {
    !canLoadNewerFromLocal && !historyCoverage.isAtCertifiedLiveEnd
  }

  public private(set) var threadAnchor: FullMessage?
  private(set) var threadAnchorFetchTask: Task<Void, Never>?
  private var didExhaustThreadAnchorFetch = false

  public struct InitialState: Sendable {
    public enum ThreadAnchor: Sendable {
      /// Not read with the window; the view model reads it when built.
      case unresolved
      /// Read with the window: the thread's parent message, or nil when there is none locally.
      case resolved(FullMessage?)
    }

    public let messages: [FullMessage]
    public let threadAnchorState: ThreadAnchor
    public let loadedWindowMetadata: LoadedWindowMetadata
    /// `MessagesPublisher.publicationRevision(for:)` taken before the read. Updates published
    /// after it reached no view model, so one built from this state reads the chat again.
    public let publicationRevision: UInt64?
    /// Where the list opens on these rows, decided with them. The list places it in its first
    /// layout and sets the history anchor then.
    public let openAnchor: ChatOpenAnchor
    /// The last read id the unread line is drawn after, frozen when the chat opened, whichever
    /// anchor won. Nil when nothing was unread.
    public let unreadBoundary: Int64?
    /// Set when the cache couldn't show the unread line, so the rows are the latest messages;
    /// the list may fetch history around the line and open there instead.
    public let uncachedUnreadBoundary: Int64?

    public var threadAnchor: FullMessage? {
      if case let .resolved(anchor) = threadAnchorState { anchor } else { nil }
    }

    public var oldestLoadedMessageId: Int64? {
      loadedWindowMetadata.oldestLoadedMessageId
    }

    public var newestLoadedMessageId: Int64? {
      loadedWindowMetadata.newestLoadedMessageId
    }

    public var canLoadOlderFromLocal: Bool {
      loadedWindowMetadata.canLoadOlderFromLocal
    }

    public var canLoadNewerFromLocal: Bool {
      loadedWindowMetadata.canLoadNewerFromLocal
    }

    public var historyCoverage: MessageHistoryCoverageProjection {
      loadedWindowMetadata.historyCoverage
    }

    public init(
      messages: [FullMessage],
      threadAnchor: ThreadAnchor = .unresolved,
      loadedWindowMetadata: LoadedWindowMetadata,
      publicationRevision: UInt64? = nil,
      openAnchor: ChatOpenAnchor = .latest,
      unreadBoundary: Int64? = nil,
      uncachedUnreadBoundary: Int64? = nil
    ) {
      self.messages = messages
      threadAnchorState = threadAnchor
      self.loadedWindowMetadata = loadedWindowMetadata
      self.publicationRevision = publicationRevision
      self.openAnchor = openAnchor
      self.unreadBoundary = unreadBoundary
      self.uncachedUnreadBoundary = uncachedUnreadBoundary
    }
  }

  /// internals
  /// was 80
  public static func defaultInitialLimit() -> Int {
    if let height = ScreenMetrics.height {
      (Int(height.rounded()) / 24) + 30
    } else {
      60
    }
  }

  private lazy var initialLimit: Int = Self.defaultInitialLimit()

  private let log = Log.scoped("MessagesViewModel", level: .info)
  /// Lets transcript queries seek the chat's `(chatId, messageId)` index. Known for every
  /// thread; a direct message's chat is known only when the caller passes it.
  private let chatId: Int64?
  private let db: AppDatabase
  private let publisher: MessagesPublisher
  private let currentUserId: Int64?
  private let accountMutationToken: AuthAccountMutationToken?
  private var cancellable = Set<AnyCancellable>()
  private var callback: ((_ changeSet: MessagesChangeSet) -> Void)?
  private var loadedWindowMetadataGeneration: UInt64 = 0
  /// Advances with every reload that starts, and names it.
  private(set) var reloadGeneration: UInt64 = 0
  private var pendingReload: PendingReload?
  /// Advances when a caller asks for a different window (latest, unread line, jump), so a
  /// request that finishes after a newer one is dropped. Live publications never advance it:
  /// they change rows, not which window was asked for.
  private var windowRequestGeneration: UInt64 = 0
  /// Advances when the rows are replaced by a different window (latest, unread line, jump), so
  /// a page read for the earlier one is dropped. Edits, new messages, scroll anchors and
  /// reloads of the same window leave it alone; `pageStillAdjoins` checks the edge instead.
  private var windowEpoch: UInt64 = 0
  /// What was published while each page now being read was read.
  private var publicationsDuringPages: [UUID: PublicationsDuringRead] = [:]

  /// A reload reading the database. Live changes don't disturb it: they reach the rows on screen, and
  /// the rows it returns, through `published`.
  private struct PendingReload {
    let generation: UInt64
    /// The window it reads.
    let mode: PublisherReloadMode
    var task: Task<Void, Never>?
    var published = PublicationsDuringRead()
    /// Another reload was asked for after this one may have read. It starts when this one has landed,
    /// so a chat that keeps asking still shows each result.
    var next: ReloadRequest?
  }

  private struct ReloadRequest {
    let animated: Bool?
  }

  deinit {
    threadAnchorFetchTask?.cancel()
  }

  /// Note:
  /// limit, cursor, range, etc are internals to this module. the view layer should not care about this.
  public init(
    peer: Peer,
    chatId: Int64? = nil,
    reversed: Bool = false,
    initialState: InitialState? = nil,
    collapsedMaxId: Int64? = nil,
    database: AppDatabase = .shared,
    publisher: MessagesPublisher = .shared,
    currentUserId: Int64? = Auth.shared.getCurrentUserId()
  ) {
    db = database
    self.publisher = publisher
    self.currentUserId = currentUserId
    accountMutationToken = try? Auth.shared.handle.beginAccountMutation()
    self.peer = peer
    self.chatId = chatId ?? peer.asThreadId()
    self.reversed = reversed
    if let initialState {
      applyInitialState(initialState)
      if case .unresolved = initialState.threadAnchorState {
        loadThreadAnchorFromLocalIfNeeded()
      }
      warmReplyThreadAuthors()
    } else {
      loadThreadAnchorFromLocalIfNeeded()
      // get initial batch
      loadMessages(.limit(initialLimit))
    }

    // subscribe to changes
    publisher.publisher
      .sink { [weak self] update in
        guard let self else { return }
        Log.shared.trace("Received update \(update)")
        recordForReadsInFlight(update)
        let rowsBefore = messages
        let changeset = applyChanges(update: update)
        if let changeset {
          callback?(changeset)
          if case let .added(added, _) = changeset, added.contains(where: { $0.message.status == .sending }) {
            PerformanceMonitor.shared.sentMessageAppeared()
          }
          loadLatestIfTailUnknown()
        }
        publishRows(after: update, previous: rowsBefore, changed: changeset != nil)
      }
      .store(in: &cancellable)

    // A send confirmed or failed, or a message added, edited, deleted or pinned after the
    // prepared read was published before this subscription. The database has it; read it again.
    if let revision = initialState?.publicationRevision, revision != publisher.publicationRevision(for: peer) {
      startReload(animated: false)
    }
    loadLatestIfTailUnknown()
    publishInitialRows(
      openAnchor: initialState?.openAnchor ?? .latest, unreadBoundary: initialState?.unreadBoundary,
      collapsedMaxId: collapsedMaxId
    )
  }

  /// The list shows one continuous stretch of history, so an unknown tail is
  /// fetched as soon as it is seen, however it appeared. A latest page ends it.
  private func loadLatestIfTailUnknown() {
    // The coordinator describes the shared database only.
    guard db === AppDatabase.shared,
          !historyCoverage.isCertifiedMessage(MessageHistoryHole.positiveMessageIDMax)
    else { return }
    let peer = peer
    Task { await MessageHistoryRepairCoordinator.shared.loadLatest(peer: peer) }
  }

  /// A reload is reading the database, for tests of when one is scheduled.
  var hasPendingReload: Bool { pendingReload != nil }

  private func applyInitialState(_ state: InitialState, around anchorID: Int64? = nil) {
    windowEpoch &+= 1
    let projected = state.loadedWindowMetadata.projecting(state.messages, around: anchorID)
    messages = reapplyingPendingAcknowledgements(to: Self.stableSortedMessages(projected.messages, reversed: reversed))
    threadAnchor = state.threadAnchor?.withoutAcknowledgements
    if messages.isEmpty {
      minDate = .init()
      maxDate = .init()
    } else {
      updateRange()
    }
    windowMetadata = projected.metadata
    atBottom = projected.metadata.historyCoverage.isAtCertifiedLiveEnd
  }

  private func loadThreadAnchorFromLocalIfNeeded() {
    guard case .thread = peer else {
      threadAnchor = nil
      return
    }

    do {
      let peer = peer
      let anchor = try db.reader.read { db in try Self.localThreadAnchor(db, peer: peer) }
      threadAnchor = anchor?.withoutAcknowledgements
    } catch {
      log.error("Failed to load thread anchor message", error: error)
      threadAnchor = nil
    }
  }

  /// The thread's parent message as stored locally; nil for direct messages and when it isn't stored.
  private nonisolated static func localThreadAnchor(_ db: Database, peer: Peer) throws -> FullMessage? {
    guard case let .thread(threadId) = peer,
          let chat = try Chat.fetchOne(db, id: threadId),
          let parentChatId = chat.parentChatId,
          let parentMessageId = chat.parentMessageId
    else {
      return nil
    }

    return try FullMessageQuery()
      .filter(Column("chatId") == parentChatId)
      .filter(Column("messageId") == parentMessageId)
      .fetchOne(db)
  }

  /// Reads the window a chat opens on and the thread's parent message off the main actor, so a
  /// chat view can be built from them without reading the database while it is constructed.
  /// The window is the saved place's, else the unread line's, else the latest messages
  /// (`ChatOpening.resolve`), all from the cache in one snapshot. A saved place that was passed
  /// and could not be shown comes back with another `openAnchor`; the caller clears it.
  /// Updates published during the read are reconciled when a view model subscribes.
  public static func prepareInitialState(
    peer: Peer,
    chatId: Int64? = nil,
    limit: Int = defaultInitialLimit(),
    savedPlace: ChatReadingPlace? = nil,
    database: AppDatabase = .shared,
    publisher: MessagesPublisher = .shared,
    currentUserId: Int64? = Auth.shared.getCurrentUserId()
  ) async throws -> InitialState {
    let publicationRevision = publisher.publicationRevision(for: peer)
    return try await database.reader.read { db in
      try openingState(
        db, peer: peer, chatId: chatId, limit: limit, savedPlace: savedPlace,
        publicationRevision: publicationRevision, currentUserId: currentUserId
      )
    }
  }

  /// `prepareInitialState` on the caller's thread, for a chat shown before anything read it ahead.
  static func initialStateNow(
    peer: Peer,
    chatId: Int64? = nil,
    limit: Int = defaultInitialLimit(),
    savedPlace: ChatReadingPlace? = nil,
    database: AppDatabase = .shared,
    publisher: MessagesPublisher = .shared,
    currentUserId: Int64? = Auth.shared.getCurrentUserId()
  ) throws -> InitialState {
    let publicationRevision = publisher.publicationRevision(for: peer)
    return try database.reader.read { db in
      try openingState(
        db, peer: peer, chatId: chatId, limit: limit, savedPlace: savedPlace,
        publicationRevision: publicationRevision, currentUserId: currentUserId
      )
    }
  }

  private nonisolated static func openingState(
    _ db: Database, peer: Peer, chatId: Int64?, limit: Int, savedPlace: ChatReadingPlace?,
    publicationRevision: UInt64, currentUserId: Int64?
  ) throws -> InitialState {
    let chatId = try chatId ?? historyChatID(for: peer, db: db)
    let snapshot = try publisherReloadSnapshot(
      db, peer: peer, chatId: chatId, currentUserId: currentUserId, reversed: false,
      existingMessages: [], mode: .replaceLatest(limit: limit)
    )
    let dialog = try Dialog.get(peerId: peer).fetchOne(db)
    let opening = try ChatOpening.resolve(
      db, peer: peer, chatId: chatId, saved: savedPlace,
      unreadCount: dialog?.unreadCount, readInboxMaxId: dialog?.readInboxMaxId,
      latest: snapshot.messages
    )
    // The latest page keeps the metadata read with it; another window reads its own.
    let isLatestPage = opening.messages.map(\.id) == snapshot.messages.map(\.id)
    return try InitialState(
      messages: opening.messages,
      threadAnchor: .resolved(localThreadAnchor(db, peer: peer)),
      loadedWindowMetadata: isLatestPage
        ? snapshot.metadata
        : loadedWindowMetadata(db, peer: peer, messages: opening.messages),
      publicationRevision: publicationRevision,
      openAnchor: opening.anchor,
      unreadBoundary: opening.unreadBoundary,
      uncachedUnreadBoundary: opening.uncachedUnreadBoundary
    )
  }

  /// Set an observer to update the UI
  public func observe(_ callback: @escaping (MessagesChangeSet) -> Void) {
    if self.callback != nil {
      Log.shared.warning(
        "Callback already set, re-setting it to a new one will result in undefined behaviour"
      )
    }

    self.callback = callback
  }

  public enum MessagesLoadDirection: Sendable {
    case older
    case newer
  }

  public func loadBatch(at direction: MessagesLoadDirection, publish: Bool = true) {
    if direction == .newer, historyCoverage.isAtCertifiedLiveEnd {
      return
    }
    let request = buildAdditionalLoadRequest(direction: direction)
    log.trace(
      "Loading batch direction=\(request.direction.logLabel) limit=\(request.limit) prepend=\(request.prepend)"
    )
    loadAdditionalMessages(request: request, publish: publish)
    publishRows(direction == .older ? .olderPage : .newerPage)
  }

  @discardableResult
  public func loadBatchAsync(
    at direction: MessagesLoadDirection,
    publish: Bool = true,
    allowUnavailableLocal: Bool = false
  ) async -> Bool {
    if direction == .newer, historyCoverage.isAtCertifiedLiveEnd {
      return false
    }
    if !allowUnavailableLocal {
      if direction == .older, !canLoadOlderFromLocal {
        return false
      }
      if direction == .newer, !canLoadNewerFromLocal {
        return false
      }
    }

    let request = buildAdditionalLoadRequest(direction: direction)
    log.trace(
      "Loading batch async direction=\(request.direction.logLabel) limit=\(request.limit) prepend=\(request.prepend)"
    )
    let didLoad = await loadAdditionalMessagesAsync(request: request, publish: publish)
    publishRows(direction == .older ? .olderPage : .newerPage)
    return didLoad
  }

  /// The most messages a window keeps after paging; `trimWindow` cuts back to it.
  public static let maximumWindowMessages = 600
  /// Messages removed at a time: one large page.
  public static let windowTrimStep = 200

  /// Keeps a long window bounded: when it holds more than `maximum` messages,
  /// whole steps of `step` messages leave the side away from `keeping` (the
  /// side the reader pages into), then the window's metadata is read again so
  /// that side can page back. Never removes the history anchor or unsent
  /// messages. Publishes `.trim`; true when rows left.
  @discardableResult
  public func trimWindow(
    keeping side: MessagesLoadDirection, maximum: Int = maximumWindowMessages, step: Int = windowTrimStep
  ) async -> Bool {
    let count = messages.count
    guard count > maximum, step > 0 else { return false }
    // Whole steps, so a long window is cut back once per few pages rather than on every page.
    let removing = ((count - maximum + step - 1) / step) * step
    guard removing > 0, removing < count else { return false }
    // Chronological order; `reversed` windows keep the newest first.
    let chronological = reversed ? Array(messages.reversed()) : messages
    let kept: ArraySlice<FullMessage> = side == .older
      ? chronological.dropLast(removing)
      : chronological.dropFirst(removing)
    let removed = side == .older ? chronological.suffix(removing) : chronological.prefix(removing)
    if let anchor = historyAnchorID, removed.contains(where: { $0.message.messageId == anchor }) { return false }
    if removed.contains(where: { $0.message.messageId <= 0 }) { return false }
    let epoch = windowEpoch
    // Row publications wait for the metadata read, so none shows the trimmed rows with the
    // coverage of the untrimmed window (it would claim the trimmed side has nothing to load).
    trimmingEpoch = epoch
    defer { trimmingEpoch = nil }
    messages = reversed ? Array(kept.reversed()) : Array(kept)
    updateRange()
    if side == .older {
      // The newest rows left: the window no longer reaches the live end.
      atBottom = false
    }
    await updateLoadedWindowMetadataAsync(retainingMessageIDs: Set(messages.map(\.id)))
    trimmingEpoch = nil
    // A replacement window meanwhile published itself.
    guard epoch == windowEpoch else { return true }
    publishRows(.trim)
    log.debug("Trimmed \(removing) messages from the \(side == .older ? "newer" : "older") side")
    return true
  }

  public func setAtBottom(_ atBottom: Bool) {
    self.atBottom = atBottom && historyCoverage.isAtCertifiedLiveEnd
    // Back at the end of the cached rows, a reload follows the tail even if it
    // is still unknown, so a message sent from here stays in the window.
    if atBottom, !hasNewerLocalMessages {
      historyAnchorID = nil
    }
  }

  /// Keep history reloads in the continuous component containing the visible coordinate.
  public func setHistoryAnchor(_ messageID: Int64) {
    guard messageID > 0 else { return }
    historyAnchorID = messageID
    atBottom = false
    // Scrolling between rows leaves a reload reading. One that chose a different window from
    // the earlier position (the latest rows, read before the user scrolled up) reads again.
    if let pendingReload, !pendingReload.mode.readsSameWindow(as: reloadMode()) {
      startReload(animated: false)
    }
  }

  /// Replaces the window with the one a chat opens on for its unread line
  /// (`ChatUnreadOpening.localOpeningWindow`), after history around the line was fetched.
  /// False, leaving the window alone, when the cache still cannot show the line.
  @discardableResult
  public func loadUnreadOpeningWindowAsync(boundary: Int64) async throws -> Bool {
    cancelReload()
    windowRequestGeneration &+= 1
    let request = windowRequestGeneration
    let revision = publisher.publicationRevision(for: peer)
    let (peer, chatId, currentUserId, limit) = (peer, chatId, currentUserId, initialLimit)
    let window = try await db.reader.read { db -> (messages: [FullMessage], metadata: LoadedWindowMetadata)? in
      let latest = try Self.latestWindowQuery(peer: peer, chatId: chatId, currentUserId: currentUserId)
        .limit(limit)
        .fetchAll(db)
        .reversed()
      guard let messages = try ChatUnreadOpening.localOpeningWindow(
        db, peer: peer, chatId: chatId, boundary: boundary, latest: Array(latest)
      ) else { return nil }
      return (messages, try Self.loadedWindowMetadata(db, peer: peer, messages: messages))
    }
    try Task.checkCancellation()
    guard request == windowRequestGeneration, let window else { return false }
    loadedWindowMetadataGeneration &+= 1
    applyInitialState(.init(
      messages: window.messages,
      threadAnchor: .resolved(threadAnchor),
      loadedWindowMetadata: window.metadata
    ))
    // A window inside history keeps reloads there, anchored where the list places the line.
    historyAnchorID = historyCoverage.isAtCertifiedLiveEnd
      ? nil
      : ChatUnreadOpening.firstUnreadMessageId(in: messages, boundary: boundary, of: self)
    reloadAfterWindowReplacement(readAt: revision)
    publishRows(.jump(.unreadLine(boundary: boundary)))
    return true
  }

  /// Updates published while a replacement window was being read reached the old rows, and a
  /// reload scheduled meanwhile chose its window from the old position. Read again from here.
  private func reloadAfterWindowReplacement(readAt revision: UInt64) {
    if pendingReload != nil || revision != publisher.publicationRevision(for: peer) {
      startReload(animated: false)
    }
  }

  @discardableResult
  public func loadLatestWindowAsync() async throws -> Bool {
    cancelReload()
    windowRequestGeneration &+= 1
    let request = windowRequestGeneration
    let revision = publisher.publicationRevision(for: peer)
    let snapshot = try await Self.publisherReloadSnapshot(
      database: db, peer: peer, chatId: chatId, currentUserId: currentUserId, reversed: reversed,
      existingMessages: messages, mode: .replaceLatest(limit: initialLimit)
    )
    try Task.checkCancellation()
    guard request == windowRequestGeneration else { return false }
    loadedWindowMetadataGeneration &+= 1
    applyInitialState(.init(
      messages: snapshot.messages,
      threadAnchor: .resolved(threadAnchor),
      loadedWindowMetadata: snapshot.metadata
    ))
    messages = reapplyingPendingAcknowledgements(to: messages)
    historyAnchorID = nil
    reloadAfterWindowReplacement(readAt: revision)
    publishRows(.jump(.latest))
    return true
  }

  @discardableResult
  public func reloadThreadAnchorFromLocal() -> Bool {
    let previousAnchor = threadAnchor
    loadThreadAnchorFromLocalIfNeeded()
    return previousAnchor != threadAnchor
  }

  /// Parent messages have their own chat sequence and admission token. Hydrate
  /// them with an exact parent query, independent of the reply transcript page.
  /// Call after attaching an observer; cells and row construction stay pure.
  public func ensureThreadAnchorCached() {
    let account = accountMutationToken
    ensureThreadAnchorCached { parentPeer, messageID in
      guard let account else { throw TransactionExecutionError.historyUnavailable }
      let hasParent = try await AppDatabase.shared.reader.read { db in
        try Chat.getByPeerId(db: db, peerId: parentPeer) != nil
      }
      if !hasParent {
        _ = try await Api.realtime.send(.getChat(peer: parentPeer), expectedAccount: account)
      }
      let result = try await Api.realtime.send(
        .getMessages(peer: parentPeer, messageIds: [messageID]),
        expectedAccount: account
      )
      guard case let .getMessages(response) = result else { throw TransactionExecutionError.invalid }
      return response.messages.contains { $0.id == messageID }
    }
  }

  func ensureThreadAnchorCached(
    using fetch: @escaping @Sendable (Peer, Int64) async throws -> Bool
  ) {
    guard case .thread = peer, threadAnchor == nil,
          threadAnchorFetchTask == nil, !didExhaustThreadAnchorFetch else { return }
    let database = db
    let threadPeer = peer
    let log = log
    threadAnchorFetchTask = Task { [weak self] in
      defer { self?.threadAnchorFetchTask = nil }
      for attempt in 1 ... 3 {
        guard !Task.isCancelled, self != nil, self?.threadAnchor == nil else { return }
        do {
          let local = try await database.reader.read { db in
            try Self.threadAnchorSnapshot(db, peer: threadPeer)
          }
          guard !Task.isCancelled else { return }
          // Chat metadata may arrive with the transcript's initial load. A
          // future ordinary publication can retry once the parent is known.
          guard let local else { return }
          if let anchor = local.anchor {
            self?.threadAnchor = anchor.withoutAcknowledgements
            self?.callback?(.reload(animated: false))
            self?.publishRows(.refresh)
            return
          }
          let hasRemoteBody = try await fetch(local.parentPeer, local.messageID)
          guard !Task.isCancelled else { return }
          let refreshed = try await database.reader.read { db in
            try Self.threadAnchorSnapshot(db, peer: threadPeer)
          }
          guard !Task.isCancelled else { return }
          let previous = self?.threadAnchor
          self?.threadAnchor = refreshed?.anchor?.withoutAcknowledgements
          if previous != self?.threadAnchor {
            self?.callback?(.reload(animated: false))
            self?.publishRows(.refresh)
          }
          // A successful exact lookup with no body is authoritative absence.
          // Retry only failures, never poll a deleted/unavailable parent.
          self?.didExhaustThreadAnchorFetch = !hasRemoteBody || self?.threadAnchor == nil
          return
        } catch is CancellationError {
          return
        } catch {
          log.error("Failed to hydrate reply thread anchor", error: error)
          if attempt == 3 {
            return
          }
          do { try await Task.sleep(for: .seconds(attempt)) }
          catch { return }
        }
      }
    }
  }

  public func cancelThreadAnchorHydration() {
    threadAnchorFetchTask?.cancel()
  }

  private struct ThreadAnchorSnapshot: Sendable {
    let parentPeer: Peer
    let messageID: Int64
    let anchor: FullMessage?
  }

  private nonisolated static func threadAnchorSnapshot(_ db: Database, peer: Peer) throws -> ThreadAnchorSnapshot? {
    guard case let .thread(threadID) = peer,
          let chat = try Chat.fetchOne(db, id: threadID),
          let parentID = chat.parentChatId,
          let messageID = chat.parentMessageId, messageID > 0 else { return nil }
    let parent = try Chat.fetchOne(db, id: parentID)
    let anchor = try FullMessageQuery()
      .filter(Column("chatId") == parentID && Column("messageId") == messageID)
      .fetchOne(db)
    return ThreadAnchorSnapshot(
      parentPeer: parent?.peerId.toPeer() ?? .thread(id: parentID),
      messageID: messageID,
      anchor: anchor
    )
  }

  /// `messages` stays in timeline order through every change. Indices are positions in
  /// `messages` after the change.
  public enum MessagesChangeSet {
    /// Rows inserted at their places in the timeline, in window order; usually at the newest
    /// end, but a message that arrives after newer ones lands inside the window.
    case added([FullMessage], indexSet: [Int])
    /// Rows whose content changed. A changed date or ID (a send's server ID and date) can also
    /// move the row: lists compare the order of `messages` with what they show.
    case updated([FullMessage], indexSet: [Int], animated: Bool?)
    // Global IDs for list identity
    case deleted([Int64], indexSet: [Int])
    case reload(animated: Bool?)
  }

  private func applyChanges(update: MessagesPublisher.UpdateType) -> MessagesChangeSet? {
    let updateLabel = update.traceLabel
    let beforeCount = messages.count
    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesApplyChanges",
      category: .messages,
      "type=\(updateLabel) before=\(beforeCount)"
    )
    defer {
      let durationMs = PerformanceTrace.elapsedMilliseconds(since: startedAt)
      span.end(
        "type=\(updateLabel) before=\(beforeCount) after=\(messages.count) duration_ms=\(durationMs)"
      )
      PerformanceTrace.slowBreadcrumb(
        "slow message change apply",
        category: "messages.reload",
        durationMs: durationMs,
        thresholdMs: 150,
        data: [
          "type": updateLabel,
          "before": beforeCount,
          "after": messages.count,
        ]
      )
    }

    //    log.trace("Applying changes: \(update)")
    switch update {
      case let .add(messageAdd):
        if messageAdd.peer == peer {
          // A message older than every row, while older history exists, is not this window's: as its
          // oldest row it would become the older page's cursor, and the page would skip the messages
          // between it and the row that was oldest. Paging brings it in at its place. A send still
          // pending is always taken: it has no server ID to page from, and its sender sees it.
          let oldestRow = reversed
            ? messages.last { $0.message.messageId > 0 }
            : messages.first { $0.message.messageId > 0 }
          let reachesOldest = !canLoadOlderFromLocal && historyCoverage.hasCertifiedOlderEdge
          var leftToPaging = false
          // Check if we have it to not add it again
          let newMessages = reapplyingPendingAcknowledgements(
            to: messageAdd.messages.filter {
              guard messagesByID[$0.id] == nil else { return false }
              if !reachesOldest, $0.message.messageId > 0, let oldestRow,
                 Self.compareMessages($0, oldestRow) == .orderedAscending
              {
                leftToPaging = true
                return false
              }
              // Scrolling up does not detach a window that already ends at
              // the newest message; only a window with newer rows below it
              // leaves new messages to paging.
              guard historyAnchorID != nil, !atBottom, hasNewerLocalMessages else { return true }
              return $0.message.messageId > 0
                && $0.message.messageId >= (oldestLoadedMessageId ?? 0)
                && $0.message.messageId <= (newestLoadedMessageId ?? 0)
            }
          )
          guard !newMessages.isEmpty else {
            // A message left to paging can be the window's new older candidate.
            if historyAnchorID != nil || leftToPaging {
              refreshLoadedWindowMetadata()
            }
            return nil
          }

          // Each new row goes to its place in the timeline: the newest end for a live message, inside
          // the window for one that reached us after newer ones (publications hop through separate
          // tasks, and a sync batch can deliver history late). Rows already shown keep their order.
          let next = Self.insertingInTimelineOrder(newMessages, into: messages, reversed: reversed)
          changeRows(to: next.messages, setting: newMessages)

          updateRange()
          refreshLoadedWindowMetadata(addedMessageIDs: newMessages.map(\.message.messageId))

          return MessagesChangeSet.added(next.inserted.map { messages[$0] }, indexSet: next.inserted)
        }

      // .messageId, then globalID out for lists
      case let .delete(messageDelete):
        if let threadAnchor,
           messageDelete.peer == threadAnchor.peerId,
           messageDelete.messageIds.contains(threadAnchor.message.messageId)
        {
          loadThreadAnchorFromLocalIfNeeded()
          return MessagesChangeSet.reload(animated: nil)
        }

        if messageDelete.peer == peer {
          let deletedIndices = messages.enumerated()
            .filter { messageDelete.messageIds.contains($0.element.message.messageId) }
            .map(\.offset)
          let deletedGlobalIds: [Int64] = deletedIndices.map { messages[$0].id }

          // Store indices in reverse order to safely remove items
          let sortedIndices = deletedIndices.sorted(by: >)

          var remaining = messages
          sortedIndices.forEach { remaining.remove(at: $0) }
          changeRows(to: remaining, removing: deletedGlobalIds)

          updateRange()
          refreshLoadedWindowMetadata()

          // Return changeset
          return MessagesChangeSet.deleted(deletedGlobalIds, indexSet: sortedIndices)
        }

      case let .update(messageUpdate):
        if let threadAnchor, messageUpdate.message.id == threadAnchor.id {
          self.threadAnchor = messageUpdate.message.withoutAcknowledgements
          return MessagesChangeSet.updated(
            [messageUpdate.message.withoutAcknowledgements],
            indexSet: [],
            animated: messageUpdate.animated ?? true
          )
        }

        if messageUpdate.peer == peer {
          let id = messageUpdate.message.id
          // Streaming edits land on the newest rows, so search from that end.
          guard messagesByID[id] != nil,
                let index = reversed
                ? messages.firstIndex(where: { $0.id == id })
                : messages.lastIndex(where: { $0.id == id })
          else {
            // Confirming an optimistic message outside an anchored window can
            // create its first positive newer candidate. Refresh the edge even
            // though that message does not belong in the visible projection.
            if historyAnchorID != nil {
              refreshLoadedWindowMetadata()
            }
            return nil
          }

          let message = reapplyingPendingAcknowledgements(to: messageUpdate.message)
          let previous = messages[index]
          // Applying a read taken before a send was acknowledged would put the row back at its local date.
          if PublicationsDuringRead.isStale(message, comparedTo: previous) {
            return nil
          }
          if previous != message,
             previous.message.messageId == message.message.messageId,
             previous.message.date == message.message.date
          {
            // An edit leaves the date range and the window's edges as they were.
            replaceRow(at: index, with: message)
          } else {
            // A send gaining its server ID or a new date moves them. A row published
            // unchanged still refreshes them: it can follow a saved coverage change.
            // The new date or ID can also put the row elsewhere in the timeline (a send
            // stamped by the server, a clock ahead of it): it moves there, and lists
            // diff the order of `messages` to move it on screen.
            let moved = Self.replacingInTimelineOrder(at: index, with: message, in: messages, reversed: reversed)
            changeRows(to: moved.messages, setting: [message])
            updateRange()
            // A send gaining its server ID puts that ID into the window. Anything else reads.
            let confirmedID = message.message.messageId
            refreshLoadedWindowMetadata(
              addedMessageIDs: previous.message.messageId <= 0 && confirmedID > 0 ? [confirmedID] : nil
            )
            return MessagesChangeSet.updated(
              [messageUpdate.message], indexSet: [moved.index], animated: messageUpdate.animated
            )
          }
          return MessagesChangeSet.updated([messageUpdate.message], indexSet: [index], animated: messageUpdate.animated)
        }

      case let .pinnedMessages(change):
        guard pinChangeCanAffectThisChat(change.chatId) else { return nil }
        var updated: [FullMessage] = []
        var indices: [Int] = []
        for index in messages.indices {
          var message = messages[index]
          if change.apply(to: &message) {
            replaceRow(at: index, with: message)
            updated.append(message)
            indices.append(index)
          }
        }
        if var anchor = threadAnchor, change.apply(to: &anchor) {
          threadAnchor = anchor
          updated.append(anchor)
        }
        guard !updated.isEmpty else { return nil }
        return .updated(updated, indexSet: indices, animated: false)

      case let .acknowledgements(change):
        guard change.peer == peer else { return nil }
        var updated: [FullMessage] = []
        var indices: [Int] = []
        for index in messages.indices {
          let previous = messages[index]
          var next = previous
          for projection in change.projections {
            next.applyAcknowledgement(projection, currentUserId: currentUserId)
          }
          if previous.acknowledgements != next.acknowledgements
            || previous.currentUserAcknowledgement != next.currentUserAcknowledgement
          {
            replaceRow(at: index, with: next)
            updated.append(next)
            indices.append(index)
          }
        }
        guard !updated.isEmpty else { return nil }
        return .updated(updated, indexSet: indices, animated: change.animated)

      case let .reload(reloadPeer, animated):
        if let threadAnchor, reloadPeer == threadAnchor.peerId {
          loadThreadAnchorFromLocalIfNeeded()
          if let updatedAnchor = self.threadAnchor {
            return MessagesChangeSet.updated([updatedAnchor], indexSet: [], animated: animated ?? true)
          }
          return MessagesChangeSet.reload(animated: animated)
        }

        if reloadPeer == peer {
          requestReload(animated: animated)
          return nil
        }

      case let .historyCoverageChanged(changedPeer):
        // The rows on screen are still right. What lies past them may not be known any more.
        guard changedPeer == peer else { return nil }
        refreshLoadedWindowMetadata()
        loadLatestIfTailUnknown()
    }

    return nil
  }

  /// Before the change reaches the rows on screen, so a read that lands because of it has it too.
  private func recordForReadsInFlight(_ update: MessagesPublisher.UpdateType) {
    pendingReload?.published.record(update, for: peer)
    for id in Array(publicationsDuringPages.keys) {
      publicationsDuringPages[id]?.record(update, for: peer)
    }
  }

  private enum PublisherReloadMode: Sendable {
    case around(anchorID: Int64, limit: Int)
    case replaceLatest(limit: Int)
    /// Every row from `fromMessageID` up, so rows committed since join the loaded ones instead
    /// of pushing the oldest out. At least the latest `limit` rows, at most `maximum`.
    case keepLatest(fromMessageID: Int64, limit: Int, maximum: Int)
    case preserveRange(minDate: Date, maxDate: Date, limit: Int)
    case mergeLatest(limit: Int)

    /// Same kind of window. An `.around` read still fits after its anchor moves between rows.
    func readsSameWindow(as other: Self) -> Bool {
      switch (self, other) {
        case (.around, .around), (.replaceLatest, .replaceLatest), (.keepLatest, .keepLatest),
             (.replaceLatest, .keepLatest), (.keepLatest, .replaceLatest),
             (.preserveRange, .preserveRange), (.mergeLatest, .mergeLatest):
          true
        default:
          false
      }
    }
  }

  private struct PublisherReloadSnapshot: Sendable {
    let messages: [FullMessage]
    let metadata: LoadedWindowMetadata
  }

  /// The database changed in a way only a read can tell. A reload already reading may have read before
  /// that, so another follows it; one reading a window the reader has since left starts over.
  private func requestReload(animated: Bool?) {
    if let pendingReload, pendingReload.mode.readsSameWindow(as: reloadMode()) {
      self.pendingReload?.next = ReloadRequest(animated: animated)
    } else {
      startReload(animated: animated)
    }
  }

  /// Reads the window from the database, off the main thread, in place of any reload still reading.
  private func startReload(animated: Bool?) {
    pendingReload?.task?.cancel()
    reloadGeneration &+= 1
    let generation = reloadGeneration
    let mode = reloadMode()
    pendingReload = PendingReload(generation: generation, mode: mode)
    let database = db
    let peer = peer
    let chatId = chatId
    let currentUserId = currentUserId
    let reversed = reversed
    let existingMessages = messages

    pendingReload?.task = Task { [weak self] in
      do {
        let snapshot = try await Self.publisherReloadSnapshot(
          database: database,
          peer: peer,
          chatId: chatId,
          currentUserId: currentUserId,
          reversed: reversed,
          existingMessages: existingMessages,
          mode: mode
        )
        guard !Task.isCancelled, let self, let reload = pendingReload, reload.generation == generation else { return }
        pendingReload = nil
        // Rows on the far side of a gap give way to the window being read.
        // A send still waiting for its server ID always stays.
        let waitingToSend = Set(existingMessages.lazy.filter { $0.message.messageId <= 0 }.map(\.id))
        let isSettled = installReload(snapshot, published: reload.published, retainingMessageIDs: waitingToSend)
        callback?(.reload(animated: animated))
        publishRows(.refresh)
        loadLatestIfTailUnknown()
        // Unless showing the rows started one, which reads later still.
        if let next = reload.next ?? (isSettled ? nil : ReloadRequest(animated: false)), pendingReload == nil {
          startReload(animated: next.animated)
        }
      } catch is CancellationError {
        return
      } catch {
        guard !Task.isCancelled, let self, let reload = pendingReload, reload.generation == generation else { return }
        pendingReload = nil
        Log.shared.error("Failed to reload messages", error: error)
        if let next = reload.next { startReload(animated: next.animated) }
      }
    }
  }

  /// Puts the rows a reload read on screen, as they are after everything published since it began.
  /// False when the two disagree about a row. A publication reads its row in a task of its own, so it can
  /// arrive after the reload read something newer: a message since cleared, a reaction since removed.
  /// What was published is shown, and another read has the last word.
  private func installReload(
    _ snapshot: PublisherReloadSnapshot, published: PublicationsDuringRead, retainingMessageIDs: Set<Int64>
  ) -> Bool {
    // New rows the window took while the reload was reading are right as they are. It may not have seen them.
    let addedSince = messages.filter { published.addedIDs.contains($0.id) }

    messages = reapplyingPendingAcknowledgements(to: snapshot.messages)
    updateRange()
    let metadataRequest = beginLoadedWindowMetadataRequest()
    _ = applyLoadedWindowMetadata(snapshot.metadata, for: metadataRequest, retainingMessageIDs: retainingMessageIDs)

    let read = messages
    let current = reapplyingPendingAcknowledgements(to: published.applying(to: read, currentUserId: currentUserId))
    let missing = addedSince.filter { messagesByID[$0.id] == nil }
    let joining = missing.filter { joinsWindow($0.message.messageId) }
    if !joining.isEmpty || current != read {
      messages = Self.stableSortedMessages(current + joining, reversed: reversed)
      updateRange()
    }

    // The edges the reload read are from before these changes, like its rows.
    if published.coverageChanged || published.touchesRows(outside: messagesByID) {
      refreshLoadedWindowMetadata()
    } else {
      let readIDs = Set(read.lazy.map(\.message.messageId))
      let newIDs = messages.lazy.map(\.message.messageId).filter { $0 > 0 && !readIDs.contains($0) }
      if !newIDs.isEmpty { refreshLoadedWindowMetadata(addedMessageIDs: Array(newIDs)) }
    }
    return !missing.contains { $0.message.messageId > 0 } && !published.disagrees(with: read)
  }

  /// Whether a message belongs in the window as it is, with none missing in between: inside it, or after
  /// its newest row when the window ends at the newest message. A send without a server ID always does.
  private func joinsWindow(_ messageID: Int64) -> Bool {
    guard messageID > 0 else { return true }
    if let oldestLoadedMessageId, messageID < oldestLoadedMessageId { return false }
    if let newestLoadedMessageId, messageID < newestLoadedMessageId { return true }
    return atBottom || historyCoverage.isAtCertifiedLiveEnd
  }

  /// The window a reload reads from the current position.
  private func reloadMode() -> PublisherReloadMode {
    // A scroll anchor cannot shrink a window that already reaches the cached
    // tail. Only a window with newer cached rows reloads around its anchor.
    if let historyAnchorID, !atBottom, hasNewerLocalMessages {
      .around(anchorID: historyAnchorID, limit: max(initialLimit, messages.count))
    } else if atBottom {
      latestReloadMode()
    } else if !historyCoverage.isAtCertifiedLiveEnd {
      .mergeLatest(limit: initialLimit)
    } else {
      .preserveRange(minDate: minDate, maxDate: maxDate, limit: messages.count)
    }
  }

  /// At the bottom, a reload keeps every sent row the window holds, an older page loaded there
  /// included, and adds rows committed since: it reads from the oldest loaded ID up. Up to a
  /// screenful of new rows keeps the whole window; more leave the latest rows. Unsent rows are
  /// read separately.
  private func latestReloadMode() -> PublisherReloadMode {
    var sentCount = 0
    var oldestSentID: Int64?
    for message in messages where message.message.messageId > 0 {
      sentCount += 1
      oldestSentID = min(oldestSentID ?? message.message.messageId, message.message.messageId)
    }
    guard let oldestSentID else { return .replaceLatest(limit: initialLimit) }
    return .keepLatest(fromMessageID: oldestSentID, limit: initialLimit, maximum: sentCount + initialLimit)
  }

  /// A window about to replace this one makes the reload's rows useless.
  private func cancelReload() {
    pendingReload?.task?.cancel()
    pendingReload = nil
  }

  /// A pin change is relevant when it names the loaded rows' chat, the parent
  /// anchor's chat, or this thread's chat before any row is loaded. A direct
  /// message with nothing loaded cannot be ruled out without a read, so it stays
  /// eligible until rows arrive; `apply` still checks each message's chat.
  private func pinChangeCanAffectThisChat(_ chatId: Int64) -> Bool {
    if messages.first?.chatId == chatId || threadAnchor?.chatId == chatId { return true }
    if case let .thread(threadChatId) = peer { return threadChatId == chatId }
    return messages.isEmpty
  }

  private nonisolated static func publisherReloadSnapshot(
    database: AppDatabase,
    peer: Peer,
    chatId: Int64?,
    currentUserId: Int64?,
    reversed: Bool,
    existingMessages: [FullMessage],
    mode: PublisherReloadMode
  ) async throws -> PublisherReloadSnapshot {
    try await database.reader.read { db in
      try publisherReloadSnapshot(
        db, peer: peer, chatId: chatId, currentUserId: currentUserId, reversed: reversed,
        existingMessages: existingMessages, mode: mode
      )
    }
  }

  private nonisolated static func publisherReloadSnapshot(
    _ db: Database,
    peer: Peer,
    chatId: Int64?,
    currentUserId: Int64?,
    reversed: Bool,
    existingMessages: [FullMessage],
    mode: PublisherReloadMode
  ) throws -> PublisherReloadSnapshot {
    let visibleIDs = Set(existingMessages.map(\.id))
    var query = latestWindowQuery(peer: peer, chatId: chatId, currentUserId: currentUserId)
    switch mode {
      case let .around(anchorID, limit):
        var rows = try localWindowAroundCoordinate(db, peer: peer, chatId: chatId, messageID: anchorID, limit: limit) ??
          baseQuery(for: peer, chatId: chatId, currentUserId: currentUserId)
            .filter(visibleIDs.contains(Column("globalId")))
            .fetchAll(db)
        // A send shown in this window has no history coordinate yet, or
        // gained one after it was shown. Keep it by identity.
        let loadedIDs = Set(rows.map(\.id))
        let shownPendingIDs = existingMessages.filter { $0.message.messageId <= 0 }.map(\.id)
        rows += try baseQuery(for: peer, chatId: chatId, currentUserId: currentUserId)
          .filter(shownPendingIDs.contains(Column("globalId")))
          .fetchAll(db)
          .filter { !loadedIDs.contains($0.id) }
        let normalized = stableSortedMessages(rows, reversed: reversed)
        return try PublisherReloadSnapshot(
          messages: normalized,
          metadata: loadedWindowMetadata(db, peer: peer, messages: normalized)
        )
      case let .replaceLatest(limit), let .mergeLatest(limit):
        query = query.limit(limit)
      case let .keepLatest(fromMessageID, _, maximum):
        query = query.filter(Column("messageId") >= fromMessageID).limit(maximum)
      case let .preserveRange(minDate, maxDate, limit):
        query = query
          .filter(Column("date") >= minDate)
          .filter(Column("date") <= maxDate)
          .limit(limit)
    }

    var fetched = try query.fetchAll(db)
    if case let .keepLatest(_, limit, _) = mode, fetched.count < limit {
      // Newest first, the rows from the boundary up are the latest ones. Fewer than a
      // screenful (a short window, or older rows cached since) read the latest screenful.
      fetched = try latestWindowQuery(peer: peer, chatId: chatId, currentUserId: currentUserId)
        .limit(limit)
        .fetchAll(db)
    }
    switch mode {
      case .replaceLatest, .keepLatest, .mergeLatest:
        fetched += try baseQuery(for: peer, chatId: chatId, currentUserId: currentUserId)
          .filter(Column("messageId") <= 0)
          .order(Column("date").desc)
          .limit(60)
          .fetchAll(db)
      case .preserveRange:
        // Authoritative history can change a shown row's date before its
        // publication arrives. Re-read shown identities in this snapshot so
        // stale date bounds cannot drop a row that still exists.
        let fetchedIDs = Set(fetched.map(\.id))
        fetched += try baseQuery(for: peer, chatId: chatId, currentUserId: currentUserId)
          .filter(visibleIDs.contains(Column("globalId")))
          .fetchAll(db)
          .filter { !fetchedIDs.contains($0.id) }
      case .around: break
    }
    let normalized = stableSortedMessages(fetched, reversed: reversed)
    let messages = switch mode {
      case .replaceLatest, .keepLatest, .preserveRange, .around:
        normalized
      case .mergeLatest:
        // Reloads also carry history clears and other database-only removals.
        // Refresh the displayed rows in this same snapshot before merging so
        // retaining a live window cannot resurrect deleted or stale rows.
        try mergingLatestMessages(
          existing: baseQuery(for: peer, chatId: chatId, currentUserId: currentUserId)
            .filter(visibleIDs.contains(Column("globalId")))
            .fetchAll(db),
          latest: normalized, reversed: reversed
        )
    }
    return try PublisherReloadSnapshot(
      messages: messages,
      metadata: loadedWindowMetadata(db, peer: peer, messages: messages)
    )
  }

  private func reapplyingPendingAcknowledgements(to message: FullMessage) -> FullMessage {
    var message = message
    if let projection = publisher.pendingAcknowledgementProjection(
      chatId: message.chatId, messageId: message.message.messageId, userId: currentUserId
    ) {
      message.applyAcknowledgement(projection, currentUserId: currentUserId)
    }
    return message
  }

  private func reapplyingPendingAcknowledgements(to messages: [FullMessage]) -> [FullMessage] {
    messages.map(reapplyingPendingAcknowledgements(to:))
  }

  private func sort() {
    messages = reapplyingPendingAcknowledgements(to: stableSorted(messages))
  }

  private func sort(batch: [FullMessage]) -> [FullMessage] {
    stableSorted(batch)
  }

  struct AdditionalLoadRequest: Sendable {
    let direction: MessagesLoadDirection
    let limit: Int
    let cursorMessageId: Int64
    let prepend: Bool
  }

  struct LoadedWindowBounds: Sendable {
    let oldestDate: Date
    let oldestMessageId: Int64
    let newestDate: Date
    let newestMessageId: Int64
  }

  /// Value metadata prepared alongside a transcript window. App preloaders can
  /// install it without making the first render query the database.
  public struct LoadedWindowMetadata: Sendable, Equatable {
    public let oldestLoadedMessageId: Int64?
    public let newestLoadedMessageId: Int64?
    public let canLoadOlderFromLocal: Bool
    public let canLoadNewerFromLocal: Bool
    public let historyCoverage: MessageHistoryCoverageProjection
    private let holes: [MessageHistoryHole]
    private let olderCandidateMessageID: Int64?
    private let newerCandidateMessageID: Int64?

    /// Derives all pagination authority from the same immutable set of rows,
    /// persisted holes, and nearest local candidates. Callers cannot inject
    /// booleans that disagree with the coverage projection.
    public init(
      messages: [FullMessage],
      holes: [MessageHistoryHole],
      olderCandidateMessageID: Int64? = nil,
      newerCandidateMessageID: Int64? = nil
    ) {
      self.init(
        serverMessageIDs: MessageHistoryCoverageProjection.serverMessageIDs(in: messages), holes: holes,
        olderCandidateMessageID: olderCandidateMessageID, newerCandidateMessageID: newerCandidateMessageID
      )
    }

    private init(
      serverMessageIDs: ClosedRange<Int64>?,
      holes: [MessageHistoryHole],
      olderCandidateMessageID: Int64?,
      newerCandidateMessageID: Int64?
    ) {
      self.holes = holes
      self.olderCandidateMessageID = olderCandidateMessageID
      self.newerCandidateMessageID = newerCandidateMessageID
      let coverage = MessageHistoryCoverageProjection(
        serverMessageIDs: serverMessageIDs,
        holes: holes,
        olderCandidateMessageID: olderCandidateMessageID,
        newerCandidateMessageID: newerCandidateMessageID
      )

      oldestLoadedMessageId = serverMessageIDs?.lowerBound
      newestLoadedMessageId = serverMessageIDs?.upperBound
      canLoadOlderFromLocal = serverMessageIDs != nil
        && olderCandidateMessageID != nil
        && coverage.hasCertifiedOlderEdge
      canLoadNewerFromLocal = serverMessageIDs != nil
        && newerCandidateMessageID != nil
        && coverage.hasCertifiedNewerEdge
      historyCoverage = coverage
    }

    var hasNewerLocalMessages: Bool {
      newerCandidateMessageID != nil
    }

    /// The edges after a live change put rows with `addedMessageIDs` into the window this value
    /// describes, without reading the database. Nil when only a read can tell.
    ///
    /// The edges depend on the oldest and newest server IDs in the window, the saved holes and the
    /// nearest saved rows past each side. Live sends, confirmations and new messages change no hole
    /// (pages, invalidations and clears do, and publish a reload), and a message saved past the newest
    /// row is published as an add. So:
    /// - a row without a server ID (a send still waiting for one) changes nothing;
    /// - at the certified live end, IDs newer than the oldest row leave the older side as it was, and
    ///   nothing saved lies past the newest row.
    func addingLiveRows(withMessageIDs addedMessageIDs: [Int64], to messages: [FullMessage]) -> Self? {
      let added = Set(addedMessageIDs.lazy.filter { $0 > 0 })
      var previousOldest: Int64?
      var previousNewest: Int64?
      for index in messages.indices {
        let id = messages[index].message.messageId
        guard id > 0, !added.contains(id) else { continue }
        previousOldest = min(previousOldest ?? id, id)
        previousNewest = max(previousNewest ?? id, id)
      }
      // The window changed in some other way since this value was read.
      guard previousOldest == oldestLoadedMessageId, previousNewest == newestLoadedMessageId else { return nil }
      guard let lowestAdded = added.min(), let highestAdded = added.max() else { return self }
      guard historyCoverage.isAtCertifiedLiveEnd,
            let oldest = oldestLoadedMessageId, let newest = newestLoadedMessageId, lowestAdded > oldest
      else { return nil }
      return LoadedWindowMetadata(
        serverMessageIDs: oldest ... max(newest, highestAdded), holes: holes,
        olderCandidateMessageID: olderCandidateMessageID, newerCandidateMessageID: nil
      )
    }

    fileprivate func projecting(
      _ messages: [FullMessage], around anchorID: Int64?, retainingMessageIDs: Set<Int64> = []
    ) -> (messages: [FullMessage], metadata: LoadedWindowMetadata) {
      if messages.allSatisfy({ retainingMessageIDs.contains($0.id) }) { return (messages, self) }
      let component = historyCoverage.contiguousWindow(from: messages, around: anchorID)
      let componentIDs = Set(component.map(\.id))
      // Rows already on screen stay through paging, without certifying the
      // adjacency between them.
      let projected = messages.filter { componentIDs.contains($0.id) || retainingMessageIDs.contains($0.id) }
      guard projected.count != messages.count else { return (messages, self) }
      let positiveIDs = projected.lazy.map(\.message.messageId).filter { $0 > 0 }
      let lower = positiveIDs.min()
      let upper = positiveIDs.max()
      let droppedIDs = messages.lazy.map(\.message.messageId).filter { $0 > 0 }
      let older = lower.flatMap { bound in droppedIDs.filter { $0 < bound }.max() } ?? olderCandidateMessageID
      let newer = upper.flatMap { bound in droppedIDs.filter { $0 > bound }.min() } ?? newerCandidateMessageID
      return (projected, LoadedWindowMetadata(
        messages: projected, holes: holes,
        olderCandidateMessageID: older, newerCandidateMessageID: newer
      ))
    }
  }

  struct MessageSortKey: Hashable, Sendable {
    let date: Date
    let globalId: Int64
    let messageId: Int64
  }

  struct LoadedWindowMetadataRequest: Sendable {
    let generation: UInt64
    let fingerprint: [MessageSortKey]
  }

  nonisolated static func messageKey(for message: FullMessage) -> MessageSortKey {
    MessageSortKey(
      date: message.message.date,
      globalId: message.message.globalId ?? 0,
      messageId: Int64(message.message.messageId)
    )
  }

  /// The one order of a chat's timeline, used by live placement, reloads and the row builder.
  /// It is a total order: date, then at an equal date rows the server has numbered before rows it
  /// has not (a send still on its way is the newest thing at its instant), then the server ID
  /// between numbered rows and the local row ID (insertion order) between unnumbered ones.
  /// Comparing a numbered row with an unnumbered one by local row ID, as this once did, let three
  /// rows at one instant order in a cycle, and insertion by walking from one end then depended on
  /// arrival order.
  nonisolated static func compareMessages(_ lhs: FullMessage, _ rhs: FullMessage) -> ComparisonResult {
    let lhsKey = messageKey(for: lhs)
    let rhsKey = messageKey(for: rhs)

    if lhsKey.date != rhsKey.date {
      return lhsKey.date < rhsKey.date ? .orderedAscending : .orderedDescending
    }

    let lhsNumbered = lhsKey.messageId > 0
    let rhsNumbered = rhsKey.messageId > 0
    if lhsNumbered != rhsNumbered {
      return lhsNumbered ? .orderedAscending : .orderedDescending
    }

    if lhsNumbered, lhsKey.messageId != rhsKey.messageId {
      return lhsKey.messageId < rhsKey.messageId ? .orderedAscending : .orderedDescending
    }

    if lhsKey.globalId != rhsKey.globalId {
      return lhsKey.globalId < rhsKey.globalId ? .orderedAscending : .orderedDescending
    }

    if lhsKey.messageId != rhsKey.messageId {
      return lhsKey.messageId < rhsKey.messageId ? .orderedAscending : .orderedDescending
    }

    return .orderedSame
  }

  /// Sorts a chat timeline without letting local insertion order override persisted server order.
  public nonisolated static func stableSortedMessages(
    _ batch: [FullMessage],
    reversed: Bool
  ) -> [FullMessage] {
    guard batch.count > 1 else { return batch }

    return batch
      .enumerated()
      .sorted { lhs, rhs in
        let comparison = compareMessages(lhs.element, rhs.element)
        if comparison == .orderedSame {
          return lhs.offset < rhs.offset
        }
        return reversed ? comparison == .orderedDescending : comparison == .orderedAscending
      }
      .map(\.element)
  }

  /// Where `message` goes in `messages` (timeline order, oldest first unless `reversed`): right
  /// after the newest row that does not sort after it, so it lands on the newer side of rows it ties
  /// with. Walks from the newest end, so a live message costs O(1) and one that arrived late
  /// O(rows newer than it).
  nonisolated static func timelineInsertionIndex(
    for message: FullMessage, in messages: [FullMessage], reversed: Bool
  ) -> Int {
    func isNewer(_ row: FullMessage) -> Bool { compareMessages(row, message) == .orderedDescending }
    if reversed {
      var index = 0
      while index < messages.count, isNewer(messages[index]) { index += 1 }
      return index
    }
    var index = messages.count
    while index > 0, isNewer(messages[index - 1]) { index -= 1 }
    return index
  }

  /// `messages` with `additions` each inserted at its place in the timeline, and the indices
  /// they ended at, ascending. An id given twice is inserted once. Rows already there keep their
  /// relative order.
  nonisolated static func insertingInTimelineOrder(
    _ additions: [FullMessage], into messages: [FullMessage], reversed: Bool
  ) -> (messages: [FullMessage], inserted: [Int]) {
    var next = messages
    next.reserveCapacity(messages.count + additions.count)
    var insertedIDs = Set<Int64>()
    for message in additions where insertedIDs.insert(message.id).inserted {
      next.insert(message, at: timelineInsertionIndex(for: message, in: next, reversed: reversed))
    }
    let inserted = next.indices.filter { insertedIDs.contains(next[$0].id) }
    return (next, inserted)
  }

  /// `messages` with the row at `index` replaced by `message`, moved to its place in the
  /// timeline when its new date or ID puts it out of order with its neighbours, and its index
  /// after the change. A row still in order with its neighbours stays where it is.
  nonisolated static func replacingInTimelineOrder(
    at index: Int, with message: FullMessage, in messages: [FullMessage], reversed: Bool
  ) -> (messages: [FullMessage], index: Int) {
    var next = messages
    next[index] = message
    guard !isInTimelineOrder(next, at: index, reversed: reversed) else { return (next, index) }
    next.remove(at: index)
    let target = timelineInsertionIndex(for: message, in: next, reversed: reversed)
    next.insert(message, at: target)
    return (next, target)
  }

  /// Whether the row at `index` sorts at or after the row above it and at or before the one
  /// below (`compareMessages`).
  nonisolated static func isInTimelineOrder(_ messages: [FullMessage], at index: Int, reversed: Bool) -> Bool {
    let outOfOrder: ComparisonResult = reversed ? .orderedAscending : .orderedDescending
    if index > 0, compareMessages(messages[index - 1], messages[index]) == outOfOrder { return false }
    if index + 1 < messages.count, compareMessages(messages[index], messages[index + 1]) == outOfOrder {
      return false
    }
    return true
  }

  nonisolated static func isNewerMessage(_ lhs: FullMessage, than rhs: FullMessage) -> Bool {
    compareMessages(lhs, rhs) == .orderedDescending
  }

  private func stableSorted(_ batch: [FullMessage]) -> [FullMessage] {
    Self.stableSortedMessages(batch, reversed: reversed)
  }

  static func batchDedupedAtCursor(
    _ batch: [FullMessage],
    existingMessages: [FullMessage],
    cursor: Date
  ) -> [FullMessage] {
    let existingMessagesAtCursor = Set(
      existingMessages.filter { $0.message.date == cursor }.map(\.id)
    )
    return batch.filter { !existingMessagesAtCursor.contains($0.id) }
  }

  static func batchDeduped(
    _ batch: [FullMessage],
    existingByID: [Int64: FullMessage]
  ) -> [FullMessage] {
    batch.filter { existingByID[$0.id] == nil }
  }

  nonisolated static func mergingLatestMessages(
    existing: [FullMessage],
    latest: [FullMessage],
    reversed: Bool
  ) -> [FullMessage] {
    guard !latest.isEmpty else { return existing }

    var merged = existing
    var indicesByID = Dictionary(uniqueKeysWithValues: existing.enumerated().map { ($0.element.id, $0.offset) })
    for message in latest {
      if let index = indicesByID[message.id] {
        merged[index] = message
      } else {
        indicesByID[message.id] = merged.count
        merged.append(message)
      }
    }
    return stableSortedMessages(merged, reversed: reversed)
  }

  nonisolated static func loadedWindowBounds(for messages: [FullMessage]) -> LoadedWindowBounds? {
    guard let first = messages.first else { return nil }

    var oldest = first
    var newest = first

    for message in messages.dropFirst() {
      if message.message.messageId < oldest.message.messageId {
        oldest = message
      }
      if message.message.messageId > newest.message.messageId {
        newest = message
      }
    }

    return LoadedWindowBounds(
      oldestDate: oldest.message.date,
      oldestMessageId: oldest.message.messageId,
      newestDate: newest.message.date,
      newestMessageId: newest.message.messageId
    )
  }

  static func mergedMessages(
    existing: [FullMessage],
    additionalBatch: [FullMessage],
    prepend: Bool
  ) -> [FullMessage] {
    guard !additionalBatch.isEmpty else { return existing }
    return prepend ? (additionalBatch + existing) : (existing + additionalBatch)
  }

  static func dateRange(for messages: [FullMessage]) -> (minDate: Date, maxDate: Date) {
    var lowestDate = Date.distantFuture
    var highestDate = Date.distantPast

    for message in messages {
      let date = message.message.date
      if date < lowestDate {
        lowestDate = date
      }
      if date > highestDate {
        highestDate = date
      }
    }

    return (minDate: lowestDate, maxDate: highestDate)
  }

  /// Writes an edited row back in place. It keeps its identity, so `messagesByID` changes one
  /// entry instead of being rebuilt for the whole window.
  private func replaceRow(at index: Int, with message: FullMessage) {
    assert(messages[index].id == message.id)
    isChangingRowsInPlace = true
    messages[index] = message
    isChangingRowsInPlace = false
    messagesByID[message.id] = message
  }

  /// For a change of a few rows: `rows` differs from the window only by the rows named.
  private func changeRows(to rows: [FullMessage], setting changed: [FullMessage] = [], removing removed: [Int64] = []) {
    isChangingRowsInPlace = true
    messages = rows
    isChangingRowsInPlace = false
    for message in changed { messagesByID[message.id] = message }
    for id in removed { messagesByID[id] = nil }
    assert(messagesByID.count == messages.count)
  }

  // TODO: make it O(1) instead of O(n)
  private func updateRange() {
    let range = Self.dateRange(for: messages)
    minDate = range.minDate
    maxDate = range.maxDate
  }

  /// Live publications change rows the view already shows. They refresh the
  /// paging edges for those rows and never decide which rows stay loaded.
  ///
  /// `addedMessageIDs` names the server IDs the change put into the window (a new row, or a send gaining
  /// its ID). When the edges follow from them alone (`LoadedWindowMetadata.addingLiveRows`), nothing is
  /// read on the main thread.
  private func refreshLoadedWindowMetadata(addedMessageIDs: [Int64]? = nil) {
    loadedWindowMetadataGeneration &+= 1
    if let addedMessageIDs,
       let derived = windowMetadata?.addingLiveRows(withMessageIDs: addedMessageIDs, to: messages)
    {
      windowMetadata = derived
      return
    }
    liveMetadataDatabaseReads += 1
    let metadata: LoadedWindowMetadata
    do {
      metadata = try db.reader.read { db in
        try Self.loadedWindowMetadata(db, peer: peer, messages: messages)
      }
    } catch {
      Log.shared.error("Failed to update loaded window metadata", error: error)
      metadata = Self.unknownLoadedWindowMetadata(for: messages)
    }
    windowMetadata = metadata
  }

  /// Rows render as they scroll into view. Loading the users their reply-thread
  /// summaries name now lets those rows find them in memory.
  private func warmReplyThreadAuthors() {
    // The shared cache describes the shared database only.
    guard db === AppDatabase.shared else { return }
    let userIds = Set(messages.flatMap(\.message.replyThreadRecentReplierUserIds))
    ObjectCache.shared.warm(userIds.map(ObjectID.user))
  }

  /// Loads, pages and jumps admit cached rows through coverage. Rows named in
  /// `retainingMessageIDs` were already shown and stay.
  private func updateLoadedWindowMetadata(retainingMessageIDs: Set<Int64>) {
    warmReplyThreadAuthors()
    let request = beginLoadedWindowMetadataRequest()
    do {
      let metadata = try db.reader.read { db in
        try Self.loadedWindowMetadata(db, peer: peer, messages: messages)
      }
      _ = applyLoadedWindowMetadata(metadata, for: request, retainingMessageIDs: retainingMessageIDs)
    } catch {
      guard isCurrentLoadedWindowMetadataRequest(request) else { return }
      Log.shared.error("Failed to update loaded window metadata", error: error)
      _ = applyLoadedWindowMetadata(
        Self.unknownLoadedWindowMetadata(for: messages), for: request, retainingMessageIDs: retainingMessageIDs
      )
    }
  }

  private func updateLoadedWindowMetadataAsync(retainingMessageIDs: Set<Int64>? = nil) async {
    let request = beginLoadedWindowMetadataRequest()
    let messages = messages
    let retainedIDs = retainingMessageIDs ?? Set(messages.map(\.id))

    do {
      let metadata = try await Self.loadedWindowMetadata(
        db: db,
        peer: peer,
        messages: messages
      )
      guard !Task.isCancelled else { return }
      _ = applyLoadedWindowMetadata(metadata, for: request, retainingMessageIDs: retainedIDs)
    } catch is CancellationError {
      return
    } catch {
      guard !Task.isCancelled, isCurrentLoadedWindowMetadataRequest(request) else { return }
      Log.shared.error("Failed to update loaded window metadata", error: error)
      _ = applyLoadedWindowMetadata(
        Self.unknownLoadedWindowMetadata(for: messages), for: request, retainingMessageIDs: retainedIDs
      )
    }
  }

  func beginLoadedWindowMetadataRequest() -> LoadedWindowMetadataRequest {
    loadedWindowMetadataGeneration &+= 1
    return LoadedWindowMetadataRequest(
      generation: loadedWindowMetadataGeneration,
      fingerprint: Self.loadedWindowFingerprint(messages)
    )
  }

  func isCurrentLoadedWindowMetadataRequest(_ request: LoadedWindowMetadataRequest) -> Bool {
    request.generation == loadedWindowMetadataGeneration
      && request.fingerprint == Self.loadedWindowFingerprint(messages)
  }

  @discardableResult
  func applyLoadedWindowMetadata(
    _ metadata: LoadedWindowMetadata,
    for request: LoadedWindowMetadataRequest,
    retainingMessageIDs: Set<Int64> = []
  ) -> Bool {
    guard isCurrentLoadedWindowMetadataRequest(request) else { return false }
    let projection = metadata.projecting(messages, around: historyAnchorID, retainingMessageIDs: retainingMessageIDs)
    // Coverage filters the existing order. Re-sorting here would move an
    // optimistic insertion after the view has received its incremental index.
    messages = projection.messages
    updateRange()
    windowMetadata = projection.metadata
    return true
  }

  nonisolated static func loadedWindowFingerprint(_ messages: [FullMessage]) -> [MessageSortKey] {
    messages.map { messageKey(for: $0) }
  }

  nonisolated static func unknownLoadedWindowMetadata(
    for messages: [FullMessage]
  ) -> LoadedWindowMetadata {
    LoadedWindowMetadata(
      messages: messages,
      holes: [
        MessageHistoryHole(
          chatId: 0,
          lowerId: 1,
          upperId: MessageHistoryHole.positiveMessageIDMax
        ),
      ]
    )
  }

  /// Returns a local window centered on a numeric server coordinate. If the
  /// exact row was deleted, nearest neighbors are accepted only when persisted
  /// coverage proves the interval through that coordinate.
  public nonisolated static func localWindowAroundCoordinate(
    _ db: Database,
    peer: Peer,
    chatId: Int64? = nil,
    messageID: Int64,
    limit: Int
  ) throws -> [FullMessage]? {
    guard 1 ... MessageHistoryHole.positiveMessageIDMax ~= messageID else { return nil }

    let query = baseQuery(for: peer, chatId: chatId)
    let totalWindow = max(60, limit)
    let beforeLimit = max(20, totalWindow / 2)
    let exact = try query
      .filter(Column("messageId") == messageID)
      .fetchOne(db)
    let afterLimit = max(20, totalWindow - beforeLimit - (exact == nil ? 0 : 1))

    let older = try query
      .filter(Column("messageId") > 0 && Column("messageId") < messageID)
      .order(Column("messageId").desc)
      .limit(beforeLimit)
      .fetchAll(db)
    let newer = try query
      .filter(Column("messageId") > messageID)
      .order(Column("messageId").asc)
      .limit(afterLimit)
      .fetchAll(db)

    if exact == nil {
      guard let chatID = try historyChatID(for: peer, db: db) else { return nil }
      let lowerID = older.first?.message.messageId ?? messageID
      let upperID = newer.first?.message.messageId ?? MessageHistoryHole.positiveMessageIDMax
      let crossesUnknownHistory = try MessageHistoryCoverageStore.intersects(
        db,
        chatId: chatID,
        lowerId: min(lowerID, messageID),
        upperId: max(upperID, messageID)
      )
      guard !crossesUnknownHistory else { return nil }
    }

    var window = Array(older.reversed())
    if let exact {
      window.append(exact)
    }
    window.append(contentsOf: newer)
    return stableSortedMessages(window, reversed: false)
  }

  @discardableResult
  public func loadLocalWindowAroundMessage(messageId: Int64, publish: Bool = true) -> Bool {
    guard messageId > 0 else { return false }

    do {
      let aroundBatch = try db.reader.read { db in
        try Self.localWindowAroundCoordinate(
          db,
          peer: peer,
          chatId: chatId,
          messageID: messageId,
          limit: initialLimit
        )
      }

      guard var aroundBatch else {
        return false
      }

      aroundBatch = sort(batch: aroundBatch)
      // A reload queued before this jump (often by saving the target's history)
      // read the old window; finishing later, it would replace this one.
      cancelReload()
      // A latest or unread window still being read was asked for before this jump.
      windowRequestGeneration &+= 1
      windowEpoch &+= 1
      // A deferred history reload must preserve this window until scrolling
      // establishes that the user has returned to the live end of the chat.
      atBottom = false
      historyAnchorID = messageId
      messages = reapplyingPendingAcknowledgements(to: aroundBatch)
      updateRange()
      updateLoadedWindowMetadata(retainingMessageIDs: [])
      publishRows(.jump(.message(messageId)))

      return !messages.isEmpty
    } catch {
      Log.shared.error("Failed to load local around-target window", error: error)
      return false
    }
  }

  private enum LoadMode {
    case limit(Int)
  }

  private func buildAdditionalLoadRequest(direction: MessagesLoadDirection) -> AdditionalLoadRequest {
    if !atBottom, historyAnchorID == nil {
      historyAnchorID = newestLoadedMessageId
    }
    let cursorMessageId = direction == .older ? (oldestLoadedMessageId ?? 0) : (newestLoadedMessageId ?? 0)
    let limit = messages.count > 200 ? 200 : 100
    let prepend = direction == (reversed ? .newer : .older)
    return AdditionalLoadRequest(
      direction: direction,
      limit: limit,
      cursorMessageId: cursorMessageId,
      prepend: prepend
    )
  }

  private func buildBaseOrderedQuery() -> FullMessageQuery {
    Self.latestWindowQuery(peer: peer, chatId: chatId, currentUserId: currentUserId)
  }

  /// Saved messages newest first, the query behind opening a chat at its latest messages.
  nonisolated static func latestWindowQuery(
    peer: Peer,
    chatId: Int64?,
    currentUserId: Int64?
  ) -> FullMessageQuery {
    baseQuery(for: peer, chatId: chatId, currentUserId: currentUserId)
      .filter(Column("messageId") > 0)
      .order(Column("messageId").desc)
  }

  private func buildQueryForLoad(loadMode: LoadMode, previousCount: Int) -> FullMessageQuery {
    var query = buildBaseOrderedQuery()

    switch loadMode {
      case let .limit(limit):
        query = query.limit(limit)
    }

    return query
  }

  private func fetchMessages(loadMode: LoadMode, previousCount: Int) throws -> [FullMessage] {
    let label = loadModeLogLabel(loadMode)
    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesFetch",
      category: .messages,
      "mode=\(label) previous=\(previousCount)"
    )
    var fetchedCount = 0
    defer {
      let durationMs = PerformanceTrace.elapsedMilliseconds(since: startedAt)
      span.end(
        "mode=\(label) previous=\(previousCount) fetched=\(fetchedCount) duration_ms=\(durationMs)"
      )
      PerformanceTrace.slowBreadcrumb(
        "slow message fetch",
        category: "messages.db",
        durationMs: durationMs,
        thresholdMs: 200,
        data: [
          "mode": label,
          "previous": previousCount,
          "fetched": fetchedCount,
        ]
      )
    }

    let result = try db.reader.read { db in
      let confirmed = try buildQueryForLoad(loadMode: loadMode, previousCount: previousCount).fetchAll(db)
      let optimistic = try baseQuery()
        .filter(Column("messageId") <= 0)
        .order(Column("date").desc)
        .limit(initialLimit)
        .fetchAll(db)
      return confirmed + optimistic
    }
    fetchedCount = result.count
    return result
  }

  private func normalizedMessagesForDisplay(_ batch: [FullMessage]) -> [FullMessage] {
    Self.stableSortedMessages(batch, reversed: reversed)
  }

  private func fetchAdditionalMessages(request: AdditionalLoadRequest) throws -> [FullMessage] {
    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesFetchAdditional",
      category: .messages,
      "direction=\(request.direction.logLabel) limit=\(request.limit)"
    )
    var fetchedCount = 0
    defer {
      let durationMs = PerformanceTrace.elapsedMilliseconds(since: startedAt)
      span.end(
        "direction=\(request.direction.logLabel) limit=\(request.limit) fetched=\(fetchedCount) duration_ms=\(durationMs)"
      )
      PerformanceTrace.slowBreadcrumb(
        "slow additional message fetch",
        category: "messages.db",
        durationMs: durationMs,
        thresholdMs: 200,
        data: [
          "direction": request.direction.logLabel,
          "limit": request.limit,
          "fetched": fetchedCount,
        ]
      )
    }

    let result = try db.reader.read { db in
      try Self.buildAdditionalMessagesQuery(peer: peer, chatId: chatId, request: request, currentUserId: currentUserId)
        .fetchAll(db)
    }
    fetchedCount = result.count
    return result
  }

  private nonisolated static func fetchAdditionalMessages(
    db appDatabase: AppDatabase,
    peer: Peer,
    chatId: Int64?,
    request: AdditionalLoadRequest,
    currentUserId: Int64?
  ) async throws -> [FullMessage] {
    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesFetchAdditionalAsync",
      category: .messages,
      "direction=\(request.direction.logLabel) limit=\(request.limit)"
    )
    var fetchedCount = 0
    defer {
      span.end(
        "direction=\(request.direction.logLabel) limit=\(request.limit) fetched=\(fetchedCount) duration_ms=\(PerformanceTrace.elapsedMilliseconds(since: startedAt))"
      )
    }

    let result = try await appDatabase.reader.read { db in
      try buildAdditionalMessagesQuery(peer: peer, chatId: chatId, request: request, currentUserId: currentUserId)
        .fetchAll(db)
    }
    fetchedCount = result.count
    return result
  }

  private nonisolated static func buildAdditionalMessagesQuery(
    peer: Peer,
    chatId: Int64?,
    request: AdditionalLoadRequest,
    currentUserId: Int64?
  ) -> FullMessageQuery {
    let query = baseQuery(for: peer, chatId: chatId, currentUserId: currentUserId)

    switch request.direction {
      case .older:
        return query
          .filter(Column("messageId") > 0 && Column("messageId") < request.cursorMessageId)
          .order(Column("messageId").desc)
          .limit(request.limit)

      case .newer:
        return query
          .filter(Column("messageId") > request.cursorMessageId)
          .order(Column("messageId").asc)
          .limit(request.limit)
    }
  }

  private nonisolated static func loadedWindowMetadata(
    db appDatabase: AppDatabase,
    peer: Peer,
    messages: [FullMessage]
  ) async throws -> LoadedWindowMetadata {
    try await appDatabase.reader.read { db in
      try loadedWindowMetadata(db, peer: peer, messages: messages)
    }
  }

  /// Reads local candidates and persisted holes inside the caller's database
  /// snapshot, then derives the complete window metadata value.
  public nonisolated static func loadedWindowMetadata(
    _ db: Database,
    peer: Peer,
    messages: [FullMessage]
  ) throws -> LoadedWindowMetadata {
    let positiveMessages = messages.filter { $0.message.messageId > 0 }
    let bounds = loadedWindowBounds(for: positiveMessages)
    guard let chatID = try historyChatID(for: peer, db: db) else {
      return unknownLoadedWindowMetadata(for: messages)
    }

    let holes = try MessageHistoryCoverageStore.holes(db, chatId: chatID)
    guard let bounds else {
      let localCandidate = try Message.adjacentMessageId(db, chatId: chatID, peer: peer, .newer, of: 0)
      return LoadedWindowMetadata(
        messages: messages,
        holes: holes,
        olderCandidateMessageID: localCandidate,
        newerCandidateMessageID: localCandidate
      )
    }

    return try LoadedWindowMetadata(
      messages: messages,
      holes: holes,
      olderCandidateMessageID: Message.adjacentMessageId(
        db, chatId: chatID, peer: peer, .older, of: bounds.oldestMessageId
      ),
      newerCandidateMessageID: Message.adjacentMessageId(
        db, chatId: chatID, peer: peer, .newer, of: bounds.newestMessageId
      )
    )
  }

  private nonisolated static func historyChatID(for peer: Peer, db: Database) throws -> Int64? {
    switch peer {
      case let .thread(chatID): chatID
      case let .user(userID):
        try Chat
          .filter(Chat.Columns.peerUserId == userID)
          .fetchOne(db)?
          .id
    }
  }

  private func loadModeLogLabel(_ loadMode: LoadMode) -> String {
    switch loadMode {
      case let .limit(limit):
        "limit(\(limit))"
    }
  }

  private func loadMessages(_ loadMode: LoadMode) {
    let prevCount = messages.count
    let label = loadModeLogLabel(loadMode)
    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesLoad",
      category: .messages,
      "mode=\(label) previous=\(prevCount)"
    )
    defer {
      let durationMs = PerformanceTrace.elapsedMilliseconds(since: startedAt)
      span.end(
        "mode=\(label) previous=\(prevCount) after=\(messages.count) duration_ms=\(durationMs)"
      )
      PerformanceTrace.slowBreadcrumb(
        "slow message load",
        category: "messages.reload",
        durationMs: durationMs,
        thresholdMs: 250,
        data: [
          "mode": label,
          "previous": prevCount,
          "after": messages.count,
        ]
      )
    }
    log.trace("Loading messages mode=\(loadModeLogLabel(loadMode)) previousCount=\(prevCount)")

    do {
      let messagesBatch = try fetchMessages(loadMode: loadMode, previousCount: prevCount)

      //      log.trace("loaded messages: \(messagesBatch.count)")
      messages = reapplyingPendingAcknowledgements(
        to: normalizedMessagesForDisplay(messagesBatch)
      )

      // Uncomment if we want to sort in SQL based on anything other than date
      // sort()

      updateRange()
      updateLoadedWindowMetadata(retainingMessageIDs: [])

    } catch {
      Log.shared.error("Failed to get messages \(error)")
    }
  }

  private func loadAdditionalMessages(request: AdditionalLoadRequest, publish: Bool) {
    let peer = peer
    let retainedIDs = Set(messages.map(\.id))

    log
      .debug(
        "Loading additional messages for \(peer)"
      )

    do {
      var messagesBatch = try fetchAdditionalMessages(request: request)
      let rawCount = messagesBatch.count

      log.trace("loaded additional messages: \(rawCount)")

      messagesBatch = sort(batch: messagesBatch)
      messagesBatch = Self.batchDeduped(messagesBatch, existingByID: messagesByID)
      log.trace(
        "Batch dedupe direction=\(request.direction.logLabel) raw=\(rawCount) deduped=\(messagesBatch.count)"
      )

      // Only proceed if we have new messages to add
      if !messagesBatch.isEmpty {
        messages = reapplyingPendingAcknowledgements(
          to: Self.stableSortedMessages(
            Self.mergedMessages(existing: messages, additionalBatch: messagesBatch, prepend: request.prepend),
            reversed: reversed
          )
        )

        updateRange()
      }
      updateLoadedWindowMetadata(retainingMessageIDs: retainedIDs)
    } catch {
      Log.shared.error("Failed to get messages \(error)")
    }
  }

  private func loadAdditionalMessagesAsync(request: AdditionalLoadRequest, publish: Bool) async -> Bool {
    let peer = peer
    let epoch = windowEpoch
    let previousIDs = messages.map(\.id)
    let readID = UUID()
    publicationsDuringPages[readID] = PublicationsDuringRead()
    defer { publicationsDuringPages[readID] = nil }

    log
      .debug(
        "Loading additional messages for \(peer)"
      )

    do {
      var messagesBatch = try await Self.fetchAdditionalMessages(
        db: db, peer: peer, chatId: chatId, request: request, currentUserId: currentUserId
      )
      let rawCount = messagesBatch.count
      guard !Task.isCancelled, epoch == windowEpoch, pageStillAdjoins(request) else { return false }
      let published = publicationsDuringPages[readID] ?? PublicationsDuringRead()
      // A reload that overtook this page emptied the window: the page is from before the history was cleared.
      if published.reloadWasRequested, oldestLoadedMessageId == nil { return false }
      let isSettled = !published.reloadWasRequested && !published.disagrees(with: messagesBatch)
      messagesBatch = published.applying(to: messagesBatch, currentUserId: currentUserId)

      log.trace("loaded additional messages async: \(rawCount)")

      messagesBatch = sort(batch: messagesBatch)
      messagesBatch = Self.batchDeduped(messagesBatch, existingByID: messagesByID)
      log.trace(
        "Batch dedupe direction=\(request.direction.logLabel) raw=\(rawCount) deduped=\(messagesBatch.count)"
      )

      guard !messagesBatch.isEmpty else {
        await updateLoadedWindowMetadataAsync()
        return previousIDs != messages.map(\.id)
      }

      messages = reapplyingPendingAcknowledgements(
        to: Self.stableSortedMessages(
          Self.mergedMessages(existing: messages, additionalBatch: messagesBatch, prepend: request.prepend),
          reversed: reversed
        )
      )

      updateRange()
      // A reload still reading was sized for the rows before this page. One that already landed read
      // later than the page did, so the page may show what it corrected. And a message that arrived
      // while the page was read may belong inside it: the window left it to paging, which missed it.
      if pendingReload != nil || !isSettled || published.addedIDs.contains(where: { messagesByID[$0] == nil }) {
        startReload(animated: false)
      }
      await updateLoadedWindowMetadataAsync(retainingMessageIDs: Set(previousIDs))
      guard !Task.isCancelled else { return false }
      return previousIDs != messages.map(\.id)
    } catch {
      Log.shared.error("Failed to get messages \(error)")
      return false
    }
  }

  /// A reload that landed while a page was being read can move the edge the page was read
  /// from. The page still fits when the rows reach its cursor; past it, rows would be missing
  /// between the two.
  private func pageStillAdjoins(_ request: AdditionalLoadRequest) -> Bool {
    switch request.direction {
      case .older: (oldestLoadedMessageId ?? request.cursorMessageId) <= request.cursorMessageId
      case .newer: (newestLoadedMessageId ?? request.cursorMessageId) >= request.cursorMessageId
    }
  }

  private func baseQuery() -> FullMessageQuery {
    Self.baseQuery(for: peer, chatId: chatId, currentUserId: currentUserId)
  }

  private nonisolated static func baseQuery(
    for peer: Peer,
    chatId: Int64? = nil,
    currentUserId: Int64? = Auth.shared.getCurrentUserId()
  ) -> FullMessageQuery {
    var query = FullMessageQuery(currentUserId: currentUserId)

    // Peer columns are indexed by date, so filtering on them alone makes SQLite sort or scan
    // to order by message id. The chat's (chatId, messageId) index serves both directly. With the chat
    // known, the peer predicate stays as a check but is kept out of index selection (unary `+`):
    // otherwise SQLite picks the peer/date index and sorts, on the bare message query and, with the
    // planner stability guarantee, on an analyzed database.
    if let chatId = chatId ?? peer.asThreadId() {
      query = query.filter(Column("chatId") == chatId)
      switch peer {
        case let .thread(id):
          query = query.filter(sql: #"+"peerThreadId" = ?"#, arguments: [id])
        case let .user(id):
          query = query.filter(sql: #"+"peerUserId" = ?"#, arguments: [id])
      }
    } else {
      switch peer {
        case let .thread(id):
          query = query.filter(Column("peerThreadId") == id)
        case let .user(id):
          query = query.filter(Column("peerUserId") == id)
      }
    }
    return query
  }
}

private extension MessagesProgressiveViewModel.MessagesLoadDirection {
  var logLabel: String {
    switch self {
      case .older:
        "older"
      case .newer:
        "newer"
    }
  }
}

@MainActor
public final class MessagesPublisher {
  public static let shared = MessagesPublisher(database: .shared)

  private struct OptimisticAcknowledgementKey: Hashable {
    let chatId: Int64
    let messageId: Int64
    let userId: Int64
  }

  private struct PendingAcknowledgement {
    let requestId: UUID
    var projection: FullAcknowledgement
  }

  #if os(iOS)
  public struct ActiveChatToken: Sendable {
    fileprivate let id: UUID
    public let peer: Peer
  }
  #endif

  public struct MessageUpdate {
    public let message: FullMessage
    public let animated: Bool?
    let peer: Peer
  }

  public struct AcknowledgementChange {
    public let projections: [AcknowledgementProjection]
    public let animated: Bool?
    let peer: Peer
  }

  public struct MessageAdd {
    public let messages: [FullMessage]
    let peer: Peer
  }

  public struct MessageDelete {
    // messageID not globalID or stable
    public let messageIds: [Int64]
    let peer: Peer
  }

  public struct PinnedMessagesChange: Sendable {
    public let chatId: Int64
    public let messageIds: Set<Int64>
    /// nil replaces the complete pin set; true/false changes only the supplied IDs.
    public let pinned: Bool?

    @discardableResult
    func apply(to message: inout FullMessage) -> Bool {
      guard message.chatId == chatId else { return false }
      let nextPinned: Bool
      if let pinned {
        guard messageIds.contains(message.message.messageId) else { return false }
        nextPinned = pinned
      } else {
        nextPinned = messageIds.contains(message.message.messageId)
      }
      guard (message.message.pinned == true) != nextPinned else { return false }
      message.message.pinned = nextPinned
      return true
    }
  }

  public enum UpdateType {
    case add(MessageAdd)
    case update(MessageUpdate)
    case acknowledgements(AcknowledgementChange)
    case pinnedMessages(PinnedMessagesChange)
    case delete(MessageDelete)
    case reload(peer: Peer, animated: Bool?)
    /// Which stretches of the chat's history are known to be complete changed. Its messages did not.
    case historyCoverageChanged(peer: Peer)
  }

  private let db: AppDatabase
  let publisher = PassthroughSubject<UpdateType, Never>()
  private var acceptsUpdates = true
  private var activeDatabaseReads = 0
  private var databaseReadDrainWaiters: [CheckedContinuation<Void, Never>] = []
  private var nextAcknowledgementProjectionToken: Int64 = 1
  private var pendingAcknowledgements: [OptimisticAcknowledgementKey: PendingAcknowledgement] = [:]
  private var publicationCounts: [Peer: UInt64] = [:]
  // Pin changes name a chat, not a peer, so they count for every peer.
  private var pinPublicationCount: UInt64 = 0
  private var publicationCounter: AnyCancellable?

  init(database: AppDatabase) {
    db = database
    publicationCounter = publisher.sink { [weak self] update in
      guard let self else { return }
      switch update {
        case let .add(change): publicationCounts[change.peer, default: 0] &+= 1
        case let .update(change): publicationCounts[change.peer, default: 0] &+= 1
        case let .acknowledgements(change): publicationCounts[change.peer, default: 0] &+= 1
        case let .delete(change): publicationCounts[change.peer, default: 0] &+= 1
        case let .reload(peer, _): publicationCounts[peer, default: 0] &+= 1
        case let .historyCoverageChanged(peer): publicationCounts[peer, default: 0] &+= 1
        case .pinnedMessages: pinPublicationCount &+= 1
      }
    }
  }

  /// Changes whenever an update that can affect `peer`'s transcript is published. A view model
  /// built from a database read compares it with the value taken before that read: a difference
  /// means updates were published while nothing was subscribed to receive them.
  public func publicationRevision(for peer: Peer) -> UInt64 {
    publicationCounts[peer, default: 0] &+ pinPublicationCount
  }

  /// Process teardown closes admission synchronously before the shared SQLCipher owner drains.
  public func closeAdmissionForTermination() {
    acceptsUpdates = false
  }

  public func waitForAdmittedDatabaseReadsForTermination() async {
    guard activeDatabaseReads > 0 else { return }
    await withCheckedContinuation { continuation in
      databaseReadDrainWaiters.append(continuation)
    }
  }

  private func beginDatabaseRead(peer: Peer) -> Bool {
    guard shouldPublish(peer: peer) else { return false }
    activeDatabaseReads += 1
    return true
  }

  private func finishDatabaseRead() {
    precondition(activeDatabaseReads > 0)
    activeDatabaseReads -= 1
    guard !acceptsUpdates, activeDatabaseReads == 0 else { return }
    let waiters = databaseReadDrainWaiters
    databaseReadDrainWaiters.removeAll()
    for waiter in waiters {
      waiter.resume()
    }
  }

  #if os(iOS)
  private var activeChatTokens: [UUID: Peer] = [:]
  private var activePeerCounts: [Peer: Int] = [:]

  public func activateChat(peer: Peer) -> ActiveChatToken {
    let wasInactive = activePeerCounts[peer] == nil
    let token = ActiveChatToken(id: UUID(), peer: peer)

    activeChatTokens[token.id] = peer
    activePeerCounts[peer, default: 0] += 1

    if wasInactive {
      publisher.send(.reload(peer: peer, animated: false))
    }

    return token
  }

  public func deactivateChat(_ token: ActiveChatToken) {
    guard let peer = activeChatTokens.removeValue(forKey: token.id) else { return }

    let count = (activePeerCounts[peer] ?? 1) - 1
    if count > 0 {
      activePeerCounts[peer] = count
    } else {
      activePeerCounts.removeValue(forKey: peer)
    }
  }

  public func isChatActive(peer: Peer) -> Bool {
    activePeerCounts[peer] != nil
  }

  private func shouldPublish(peer: Peer) -> Bool {
    acceptsUpdates && isChatActive(peer: peer)
  }
  #else
  private func shouldPublish(peer _: Peer) -> Bool {
    acceptsUpdates
  }
  #endif

  /// Static methods to publish update
  func messageAdded(message: Message, peer: Peer) async {
//    Log.shared.debug("Message added: \(message)")
    guard beginDatabaseRead(peer: peer) else { return }
    defer { finishDatabaseRead() }

    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesPublisherFetchMessage",
      category: .messages,
      "event=add"
    )
    defer {
      let durationMs = PerformanceTrace.elapsedMilliseconds(since: startedAt)
      span.end("event=add duration_ms=\(durationMs)")
      PerformanceTrace.slowBreadcrumb(
        "slow publisher message fetch",
        category: "messages.publisher",
        durationMs: durationMs,
        thresholdMs: 150,
        data: [
          "event": "add",
        ]
      )
    }

    do {
      let fullMessage = try await db.reader.read { db in
        try FullMessageQuery()
          .filter(Column("messageId") == message.messageId)
          .filter(Column("chatId") == message.chatId)
          .fetchOne(db)
      }
      guard let fullMessage else {
        Log.shared.error("Failed to get full message")
        return
      }

      guard acceptsUpdates else { return }
      publisher.send(.add(MessageAdd(messages: [fullMessage], peer: peer)))
    } catch {
      Log.shared.error("Failed to get full message", error: error)
    }
  }

  /// Static methods to publish update
  func messageAddedSync(fullMessage: FullMessage, peer: Peer) {
    guard shouldPublish(peer: peer) else { return }

    publisher.send(.add(MessageAdd(messages: [fullMessage], peer: peer)))
  }

  /// Message IDs not Global IDs
  public func messagesDeleted(messageIds: [Int64], peer: Peer) {
    guard shouldPublish(peer: peer) else { return }

    publisher.send(.delete(MessageDelete(messageIds: messageIds, peer: peer)))
  }

  public func messageUpdated(message: Message, peer: Peer, animated: Bool?) async {
    //    Log.shared.debug("Message updated: \(message)")
    //    Log.shared.debug("Message updated: \(message.messageId)")
    guard beginDatabaseRead(peer: peer) else { return }
    defer { finishDatabaseRead() }

    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesPublisherFetchMessage",
      category: .messages,
      "event=update"
    )
    defer {
      let durationMs = PerformanceTrace.elapsedMilliseconds(since: startedAt)
      span.end("event=update duration_ms=\(durationMs)")
      PerformanceTrace.slowBreadcrumb(
        "slow publisher message fetch",
        category: "messages.publisher",
        durationMs: durationMs,
        thresholdMs: 150,
        data: [
          "event": "update",
        ]
      )
    }

    let fullMessage = try? await db.reader.read { db in
      let query = FullMessageQuery()
      let base =
        if let messageGlobalId = message.globalId {
          query
            .filter(id: messageGlobalId)
        } else {
          query
            .filter(Column("messageId") == message.messageId)
            .filter(Column("chatId") == message.chatId)
        }

      return try base.fetchOne(db)
    }

    guard let fullMessage else {
      Log.shared.error("Failed to get full message")
      return
    }
    guard acceptsUpdates else { return }
    publisher.send(.update(MessageUpdate(message: fullMessage, animated: animated, peer: peer)))
  }

  /// Pin publication patches loaded rows and anchors without hydrating messages.
  func pinnedMessagesChanged(_ change: PinnedMessagesChange) {
    guard acceptsUpdates else { return }
    publisher.send(.pinnedMessages(change))
  }

  /// Keep the latest local gesture visible across reloads, sibling updates and
  /// responses to earlier gestures. Only its own completion retires it.
  public func acknowledgementsChanged(
    _ cursors: [FullAcknowledgement],
    peer: Peer,
    animated: Bool?,
    confirming requestId: UUID? = nil
  ) {
    let projections = cursors.compactMap { cursor -> AcknowledgementProjection? in
      let row = cursor.acknowledgement
      let key = OptimisticAcknowledgementKey(chatId: row.chatId, messageId: row.maxId, userId: row.userId)
      if let pending = pendingAcknowledgements[key] {
        guard pending.requestId == requestId else { return nil }
        pendingAcknowledgements.removeValue(forKey: key)
      }
      return .replace(cursor)
    }
    guard !projections.isEmpty, shouldPublish(peer: peer) else { return }
    publisher.send(.acknowledgements(AcknowledgementChange(
      projections: projections, animated: animated, peer: peer
    )))
  }

  /// A second tap can reverse the exact optimistic state it saw. Reject a
  /// duplicate gesture from a stale view without blocking other messages.
  @discardableResult
  func beginOptimisticAcknowledgement(
    requestId: UUID,
    chatId: Int64,
    userId: Int64,
    maxId: Int64,
    cleared: Bool,
    replacingRevision: Int64 = 0,
    peer: Peer,
    animated: Bool?
  ) -> Bool {
    guard chatId > 0, userId > 0, maxId > 0 else { return false }
    let key = OptimisticAcknowledgementKey(chatId: chatId, messageId: maxId, userId: userId)
    if let pending = pendingAcknowledgements[key]?.projection.acknowledgement {
      guard pending.revision == replacingRevision, pending.cleared != cleared else { return false }
    }

    let token = nextAcknowledgementProjectionToken
    nextAcknowledgementProjectionToken = token == Int64.max ? 1 : token + 1
    let projection = FullAcknowledgement(acknowledgement: Acknowledgement(
      chatId: chatId,
      userId: userId,
      maxId: maxId,
      revision: -token,
      cleared: cleared
    ))
    pendingAcknowledgements[key] = PendingAcknowledgement(
      requestId: requestId,
      projection: projection
    )

    if shouldPublish(peer: peer) {
      publisher.send(.acknowledgements(AcknowledgementChange(
        projections: [.replace(projection)],
        animated: animated,
        peer: peer
      )))
    }
    return true
  }

  func enrichOptimisticAcknowledgement(
    requestId: UUID,
    chatId: Int64,
    messageId: Int64,
    userId: Int64,
    userInfo: UserInfo?,
    peer: Peer,
    animated: Bool?
  ) {
    guard let userInfo else { return }
    let key = OptimisticAcknowledgementKey(chatId: chatId, messageId: messageId, userId: userId)
    guard var pending = pendingAcknowledgements[key], pending.requestId == requestId else { return }
    pending.projection.userInfo = userInfo
    pendingAcknowledgements[key] = pending
    guard shouldPublish(peer: peer) else { return }
    publisher.send(.acknowledgements(AcknowledgementChange(
      projections: [.replace(pending.projection)],
      animated: animated,
      peer: peer
    )))
  }

  func hasOptimisticAcknowledgement(requestId: UUID, chatId: Int64, messageId: Int64, userId: Int64) -> Bool {
    let key = OptimisticAcknowledgementKey(chatId: chatId, messageId: messageId, userId: userId)
    return pendingAcknowledgements[key]?.requestId == requestId
  }

  func pendingAcknowledgementProjection(
    chatId: Int64, messageId: Int64, userId: Int64?
  ) -> AcknowledgementProjection? {
    guard let userId else { return nil }
    let key = OptimisticAcknowledgementKey(chatId: chatId, messageId: messageId, userId: userId)
    return pendingAcknowledgements[key].map { .replace($0.projection) }
  }

  /// Reverts one still-current optimistic projection without touching a newer
  /// authoritative cursor or querying message rows.
  func restoreOptimisticAcknowledgement(
    requestId: UUID,
    chatId: Int64,
    messageId: Int64,
    userId: Int64,
    previous: FullAcknowledgement?,
    peer: Peer,
    animated: Bool?
  ) {
    let key = OptimisticAcknowledgementKey(chatId: chatId, messageId: messageId, userId: userId)
    guard let pending = pendingAcknowledgements[key], pending.requestId == requestId else { return }
    pendingAcknowledgements.removeValue(forKey: key)
    guard shouldPublish(peer: peer) else { return }
    publisher.send(.acknowledgements(AcknowledgementChange(
      projections: [.restore(
        chatId: chatId,
        messageId: messageId,
        userId: userId,
        replacingRevision: pending.projection.acknowledgement.revision,
        previous: previous
      )],
      animated: animated,
      peer: peer
    )))
  }

  public func messageUpdatedSync(message: Message, peer: Peer, animated: Bool?) {
    guard shouldPublish(peer: peer) else { return }

    Log.shared.trace("Message updated: \(message)")
    //    Log.shared.debug("Message updated: \(message.messageId)")

    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesPublisherFetchMessageSync",
      category: .messages,
      "event=update"
    )
    defer {
      let durationMs = PerformanceTrace.elapsedMilliseconds(since: startedAt)
      span.end("event=update duration_ms=\(durationMs)")
      PerformanceTrace.slowBreadcrumb(
        "slow sync publisher message fetch",
        category: "messages.publisher",
        durationMs: durationMs,
        thresholdMs: 100,
        data: [
          "event": "update",
        ]
      )
    }

    let fullMessage = try? db.reader.read { db in
      let query = FullMessageQuery()
      let base =
        if let messageGlobalId = message.globalId {
          query
            .filter(id: messageGlobalId)
        } else {
          query
            .filter(Column("messageId") == message.messageId)
            .filter(Column("chatId") == message.chatId)
        }

      return try base.fetchOne(db)
    }

    guard let fullMessage else {
      Log.shared.error("Failed to get full message")
      return
    }
    publisher.send(.update(MessageUpdate(message: fullMessage, animated: animated, peer: peer)))
  }

  public func messagesReload(peer: Peer, animated: Bool?) {
    guard shouldPublish(peer: peer) else { return }

    PerformanceTrace.event(
      "MessagesPublisherReload",
      category: .messages,
      "animated=\(animated ?? false)"
    )
    publisher.send(.reload(peer: peer, animated: animated))
  }

  func historyCoverageChanged(peer: Peer) {
    guard shouldPublish(peer: peer) else { return }
    publisher.send(.historyCoverageChanged(peer: peer))
  }

  public func messageUpdatedWithId(messageId: Int64, chatId: Int64, peer: Peer, animated: Bool?) {
    guard shouldPublish(peer: peer) else { return }

    let startedAt = Date()
    let span = PerformanceTrace.begin(
      "MessagesPublisherFetchMessageSync",
      category: .messages,
      "event=updateById"
    )
    defer {
      let durationMs = PerformanceTrace.elapsedMilliseconds(since: startedAt)
      span.end("event=updateById duration_ms=\(durationMs)")
      PerformanceTrace.slowBreadcrumb(
        "slow sync publisher message fetch",
        category: "messages.publisher",
        durationMs: durationMs,
        thresholdMs: 100,
        data: [
          "event": "updateById",
        ]
      )
    }

    let fullMessage = try? db.reader.read { db in
      let query = FullMessageQuery()
      return try query
        .filter(Column("messageId") == messageId)
        .filter(Column("chatId") == chatId)
        .fetchOne(db)
    }

    guard let fullMessage else {
      Log.shared.error("Failed to get full message by messageId: \(messageId)")
      return
    }
    publisher.send(.update(MessageUpdate(message: fullMessage, animated: animated, peer: peer)))
  }
}

public extension MessagesProgressiveViewModel {
  func dispose() {
    threadAnchorFetchTask?.cancel()
    callback = nil
    cancellable.removeAll()
  }
}

private extension MessagesPublisher.UpdateType {
  var traceLabel: String {
    switch self {
      case .add:
        "add"
      case .update, .acknowledgements, .pinnedMessages:
        "update"
      case .delete:
        "delete"
      case .reload:
        "reload"
      case .historyCoverageChanged:
        "coverage"
    }
  }
}
