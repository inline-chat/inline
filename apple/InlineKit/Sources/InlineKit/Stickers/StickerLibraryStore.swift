import Auth
import Combine
import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

/// The user's stickers: the packs they added, their favorites and what they used last.
public struct StickerShelf: Equatable, Sendable {
  /// In the user's order.
  public var packs: [InlineProtocol.StickerPack] = []
  public var favorites: [InlineProtocol.Sticker] = []
  public var recents: [InlineProtocol.Sticker] = []
  /// Each pack's stickers, in order, by pack ID. A pack is missing until they were fetched.
  public var stickers: [Int64: [InlineProtocol.Sticker]] = [:]

  public init() {}

  public func isFavorite(_ stickerID: Int64) -> Bool { favorites.contains { $0.id == stickerID } }
  public func hasPack(_ packID: Int64) -> Bool { packs.contains { $0.id == packID } }

  /// Everything the user can pick, in the order it is offered, each sticker once.
  public var all: [InlineProtocol.Sticker] {
    var seen = Set<Int64>()
    return (favorites + recents + packs.flatMap { stickers[$0.id] ?? [] }).filter { seen.insert($0.id).inserted }
  }

  /// Stickers that stand for an emoji, whatever its skin tone.
  public func stickers(for emoji: String) -> [InlineProtocol.Sticker] {
    let wanted = Self.plain(emoji)
    return wanted.isEmpty ? [] : all.filter { $0.emojis.contains { Self.plain($0) == wanted } }
  }

  /// Stickers found by a word: in their keywords, their pack's title, or as one of `emojis`, the
  /// emoji the word stands for.
  public func search(_ text: String, emojis: [String]) -> [InlineProtocol.Sticker] {
    let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return [] }
    let wanted = Set((emojis + [query]).map(Self.plain))
    let titled = Set(packs.filter { $0.title.localizedStandardContains(query) }.map(\.id))
    // Every sticker's own keywords come with its pack, so look there first.
    var keywords: [Int64: [String]] = [:]
    for sticker in stickers.values.joined() where !sticker.keywords.isEmpty { keywords[sticker.id] = sticker.keywords }
    return all.filter { sticker in
      sticker.emojis.contains { wanted.contains(Self.plain($0)) }
        || (keywords[sticker.id] ?? sticker.keywords).contains {
          $0.range(of: query, options: [.anchored, .caseInsensitive, .diacriticInsensitive]) != nil
        }
        || titled.contains(sticker.packID)
    }
  }

  /// An emoji without its skin tone and presentation, as packs from different places write them
  /// differently.
  static func plain(_ emoji: String) -> String {
    String(String.UnicodeScalarView(emoji.unicodeScalars.filter {
      $0.value != 0xFE0F && !(0x1F3FB ... 0x1F3FF).contains($0.value)
    }))
  }

  public static let maximumRecents = 40
}

/// Keeps the user's stickers in memory and on this device, and in step with the server.
@MainActor
public final class StickerLibraryStore: ObservableObject {
  public static let shared = StickerLibraryStore(
    database: .shared, auth: Auth.shared.handle, realtime: { Api.realtime },
    isEnabled: { ExperimentalFeatureFlags.stickersEnabled }
  )

  @Published public private(set) var shelf = StickerShelf()

  private let log = Log.scoped("Stickers")
  private let database: AppDatabase
  private let auth: AuthHandle
  private let realtime: @Sendable () -> any InlineRPCRealtime
  private let isEnabled: @Sendable () -> Bool

  /// The hash of the library the server last sent. Zero asks for all of it.
  private var hash: Int64 = 0
  /// The version each pack's stickers were fetched at.
  private var versions: [Int64: Int32] = [:]
  /// The library as the server last gave it, to go back to when a change fails.
  private var confirmed = InlineProtocol.StickerLibrary()
  /// Changes are sent one after another, in the order they were made.
  private var lastChange: Task<UpdateStickerLibraryResult, any Error>?
  /// Bumped at logout, so nothing begun for one account lands in the next.
  private var generation = 0
  /// Bumped by every change made here, so an answer that is older than the last one is not shown.
  private var changes = 0
  private var isLoaded = false
  private var refreshing: Task<Void, Never>?
  private var needsRefresh = false

  init(
    database: AppDatabase, auth: AuthHandle, realtime: @escaping @Sendable () -> any InlineRPCRealtime,
    isEnabled: @escaping @Sendable () -> Bool = { true }
  ) {
    self.database = database
    self.auth = auth
    self.realtime = realtime
    self.isEnabled = isEnabled
  }

  // MARK: Keeping in step

  /// Shows what is stored on this device, then asks the server what changed.
  public func start() {
    refresh()
    Task { await StickerFiles.trim() }
  }

  /// Asks the server what changed. Calls made while it is asking are answered by one more.
  public func refresh() {
    guard isEnabled(), auth.userId() != nil else { return }
    needsRefresh = true
    guard refreshing == nil else { return }
    let started = generation
    refreshing = Task {
      await loadStored()
      while needsRefresh, started == generation {
        needsRefresh = false
        do { try await fetch() } catch { log.debug("Sticker library not refreshed: \(error)") }
      }
      if started == generation { refreshing = nil }
    }
  }

  /// At logout: the rows go with the rest of the database.
  public func reset() {
    generation += 1
    refreshing?.cancel()
    refreshing = nil
    needsRefresh = false
    isLoaded = false
    hash = 0
    versions = [:]
    confirmed = InlineProtocol.StickerLibrary()
    lastChange?.cancel()
    lastChange = nil
    shelf = StickerShelf()
    Task.detached { StickerFiles.removeAll() }
  }

  private func fetch() async throws {
    let account = try auth.beginAccountMutation()
    // Asked for sooner, the library could come without a change that is already shown here.
    while let pending = lastChange {
      _ = await pending.result
      if pending == lastChange { break }
    }
    let before = changes
    let result = try await call(.getStickerLibrary, .getStickerLibrary(.with { if hash != 0 { $0.hash = hash } }), account) {
      if case let .getStickerLibrary(result) = $0 { result } else { nil }
    }
    if result.hasLibrary {
      // A change made meanwhile answers with a newer library itself.
      if before == changes { apply(result.library) } else { needsRefresh = true }
    }
    try await fetchContents(account)
  }

  /// Fetches the stickers of packs that are new here or have changed.
  private func fetchContents(_ account: AuthAccountMutationToken) async throws {
    let wanted = shelf.packs.filter { versions[$0.id] != $0.version }.map(\.id)
    for start in stride(from: 0, to: wanted.count, by: 4) {
      let packs = await withTaskGroup(of: GetStickerPackResult?.self) { group in
        for id in wanted[start ..< min(start + 4, wanted.count)] {
          group.addTask { try? await self.load(.packID(id), account) }
        }
        var packs: [GetStickerPackResult] = []
        for await pack in group { if let pack { packs.append(pack) } }
        return packs
      }
      try auth.validateAccountMutation(account)
      for result in packs {
        shelf.stickers[result.pack.id] = result.stickers
        versions[result.pack.id] = result.pack.version
      }
      store(packs)
    }
  }

  private func apply(_ library: InlineProtocol.StickerLibrary) {
    hash = library.hash
    confirmed = library
    var next = shelf
    next.packs = library.packs
    next.favorites = library.favorites
    next.recents = library.recents
    let kept = Set(library.packs.map(\.id))
    next.stickers = next.stickers.filter { kept.contains($0.key) }
    versions = versions.filter { kept.contains($0.key) }
    if next != shelf { shelf = next }
    store(library)
  }

  // MARK: Changes

  public func add(_ pack: InlineProtocol.StickerPack) async throws {
    try await change(.addPack(pack.id)) { shelf in
      shelf.packs.removeAll { $0.id == pack.id }
      var added = pack
      added.added = true
      shelf.packs.insert(added, at: 0)
    }
  }

  public func remove(packID: Int64) async throws {
    try await change(.removePack(packID)) { shelf in
      shelf.packs.removeAll { $0.id == packID }
    }
  }

  public func order(_ packIDs: [Int64]) async throws {
    try await change(.orderPacks(.with { $0.packIds = packIDs })) { shelf in
      let place = Dictionary(packIDs.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
      shelf.packs = shelf.packs.enumerated().sorted {
        (place[$0.element.id] ?? packIDs.count, $0.offset) < (place[$1.element.id] ?? packIDs.count, $1.offset)
      }.map(\.element)
    }
  }

  public func setFavorite(_ sticker: InlineProtocol.Sticker, _ isFavorite: Bool) async throws {
    try await change(isFavorite ? .addFavorite(sticker.id) : .removeFavorite(sticker.id)) { shelf in
      shelf.favorites.removeAll { $0.id == sticker.id }
      if isFavorite { shelf.favorites.insert(sticker, at: 0) }
    }
  }

  public func removeRecent(_ stickerID: Int64) async throws {
    try await change(.removeRecent(stickerID)) { shelf in shelf.recents.removeAll { $0.id == stickerID } }
  }

  public func clearRecents() async throws {
    try await change(.clearRecents_p(.init())) { $0.recents = [] }
  }

  /// The server notes a sent sticker itself; this shows it without waiting.
  func noteSent(_ sticker: InlineProtocol.Sticker) {
    guard shelf.recents.first?.id != sticker.id else { return }
    shelf.recents.removeAll { $0.id == sticker.id }
    shelf.recents.insert(sticker, at: 0)
    if shelf.recents.count > StickerShelf.maximumRecents { shelf.recents.removeLast() }
  }

  /// Shows a change at once and then what the server made of it. When the last one made fails, the
  /// server's library comes back.
  private func change(_ change: UpdateStickerLibraryInput.OneOf_Change, _ edit: (inout StickerShelf) -> Void) async throws {
    let account = try auth.beginAccountMutation()
    changes += 1
    let mine = changes
    var next = shelf
    edit(&next)
    shelf = next
    let before = lastChange
    let sending = Task {
      _ = await before?.result
      return try await call(.updateStickerLibrary, .updateStickerLibrary(.with { $0.change = change }), account) {
        if case let .updateStickerLibrary(result) = $0 { result } else { nil }
      }
    }
    lastChange = sending
    do {
      let result = try await sending.value
      // An answer to an earlier change doesn't have the later ones yet.
      if mine == changes { apply(result.library) } else { confirmed = result.library }
      try? await fetchContents(account)
    } catch {
      if (try? auth.validateAccountMutation(account)) != nil {
        if mine == changes { apply(confirmed) }
        refreshAll()
      }
      throw error
    }
  }

  private func refreshAll() {
    hash = 0
    refresh()
  }

  // MARK: Packs

  /// A pack and its stickers, whether or not it is in the library.
  public func pack(_ pack: GetStickerPackInput.OneOf_Pack) async throws -> GetStickerPackResult {
    let account = try auth.beginAccountMutation()
    return try await load(pack, account)
  }

  private func load(
    _ pack: GetStickerPackInput.OneOf_Pack, _ account: AuthAccountMutationToken
  ) async throws -> GetStickerPackResult {
    try await call(.getStickerPack, .getStickerPack(.with { $0.pack = pack }), account) {
      if case let .getStickerPack(result) = $0 { result } else { nil }
    }
  }

  /// Copies a Telegram pack into Inline and adds it. Its stickers arrive as they are ready.
  public func importPack(url: String) async throws -> InlineProtocol.StickerPack {
    let account = try auth.beginAccountMutation()
    let result = try await call(.importStickerPack, .importStickerPack(.with {
      $0.url = url
      $0.rightsConfirmed = true
    }), account, timeout: .seconds(45)) {
      if case let .importStickerPack(result) = $0 { result } else { nil }
    }
    refresh()
    return result.pack
  }

  /// Makes a pack, or replaces the contents of one the user made.
  public func save(_ input: SaveStickerPackInput) async throws -> InlineProtocol.StickerPack {
    let account = try auth.beginAccountMutation()
    let result = try await call(.saveStickerPack, .saveStickerPack(input), account, timeout: .seconds(45)) {
      if case let .saveStickerPack(result) = $0 { result } else { nil }
    }
    refresh()
    return result.pack
  }

  /// Deletes a pack the user made, for everyone.
  public func delete(packID: Int64) async throws {
    let account = try auth.beginAccountMutation()
    _ = try await call(.deleteStickerPack, .deleteStickerPack(.with { $0.packID = packID }), account) {
      if case let .deleteStickerPack(result) = $0 { result } else { nil }
    }
    refresh()
  }

  public func report(packID: Int64, reason: String) async throws {
    let account = try auth.beginAccountMutation()
    _ = try await call(.reportStickerPack, .reportStickerPack(.with {
      $0.packID = packID
      $0.reason = reason
    }), account) {
      if case let .reportStickerPack(result) = $0 { result } else { nil }
    }
  }

  private func call<Value>(
    _ method: InlineProtocol.Method, _ input: RpcCall.OneOf_Input, _ account: AuthAccountMutationToken,
    timeout: Duration = .seconds(15), _ value: (RpcResult.OneOf_Result) -> Value?
  ) async throws -> Value {
    let result = try await realtime().callRpcDirect(method: method, input: input, timeout: timeout, accountToken: account)
    try auth.validateAccountMutation(account)
    guard let result, let value = value(result) else { throw InlineRPCClientError.unexpectedResponse }
    return value
  }

  // MARK: Storage

  private struct Stored: Sendable {
    var library: InlineProtocol.StickerLibrary?
    var packs: [GetStickerPackResult] = []
  }

  private func loadStored() async {
    guard !isLoaded else { return }
    let started = generation
    let stored = try? await database.reader.read { db in
      try Stored(
        library: Data.fetchOne(db, sql: "SELECT payload FROM stickerLibrary").flatMap { try? .init(serializedBytes: $0) },
        packs: Data.fetchAll(db, sql: "SELECT payload FROM stickerPack").compactMap { try? .init(serializedBytes: $0) }
      )
    }
    guard started == generation, !isLoaded else { return }
    isLoaded = true
    guard let stored, let library = stored.library else { return }
    hash = library.hash
    confirmed = library
    var next = StickerShelf()
    next.packs = library.packs
    next.favorites = library.favorites
    next.recents = library.recents
    for result in stored.packs {
      next.stickers[result.pack.id] = result.stickers
      versions[result.pack.id] = result.pack.version
    }
    shelf = next
  }

  private func store(_ library: InlineProtocol.StickerLibrary) {
    write { db in
      try db.execute(
        sql: "INSERT OR REPLACE INTO stickerLibrary (id, payload) VALUES (1, ?)", arguments: [library.serializedData()]
      )
      let kept = library.packs.map { String($0.id) }.joined(separator: ",")
      try db.execute(sql: "DELETE FROM stickerPack WHERE id NOT IN (\(kept))")
    }
  }

  private func store(_ packs: [GetStickerPackResult]) {
    guard !packs.isEmpty else { return }
    write { db in
      for result in packs {
        try db.execute(
          sql: "INSERT OR REPLACE INTO stickerPack (id, payload) VALUES (?, ?)",
          arguments: [result.pack.id, result.serializedData()]
        )
      }
    }
  }

  /// Queued in the order it is called, and dropped once the account has changed.
  private func write(_ body: @escaping @Sendable (Database) throws -> Void) {
    guard let account = try? auth.beginAccountMutation() else { return }
    database.dbWriter.asyncWrite { [auth] db in
      try auth.validateAccountMutation(account)
      try body(db)
    } completion: { [log] _, result in
      if case let .failure(error) = result { log.error("Sticker library not stored", error: error) }
    }
  }
}
