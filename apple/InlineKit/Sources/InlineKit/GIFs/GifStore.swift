import Auth
import Combine
import Foundation
import GRDB
import InlineProtocol
import Logger
import RealtimeV2

/// The user's own GIFs, the ones Inline publishes, and what search may use. Kept in memory and on this
/// device, and in step with the server.
@MainActor
public final class GifStore: ObservableObject {
  public static let shared = GifStore(
    database: .shared, auth: Auth.shared.handle, isOn: { ExperimentalFeatureFlags.gifsEnabled }, realtime: { Api.realtime }
  )

  /// What the user saved or sent, last used first.
  @Published public private(set) var saved: [Gif] = []
  /// The first page of the Inline library, last published first.
  @Published public private(set) var library = SearchGifsResult()
  @Published public private(set) var config = GetGifSearchConfigResult()

  public static let maximumSaved = 200

  private let log = Log.scoped("GIFs")
  private let database: AppDatabase
  private let auth: AuthHandle
  /// Nothing is asked of the server while GIFs are off.
  private let isOn: () -> Bool
  private let realtime: @Sendable () -> any InlineRPCRealtime

  /// The GIFs saved from other sites, by address.
  private var copies: [String: Int64] = [:]
  /// The ones being saved, by address, so choosing one twice doesn't make two.
  private var saving: [String: Task<Void, any Error>] = [:]

  /// The list as the server last gave it, to go back to when a change fails.
  private var confirmed = SavedGifs()
  /// Changes are sent one after another, in the order they were made.
  private var lastChange: Task<SavedGifs, any Error>?
  /// Bumped at logout, so nothing begun for one account lands in the next.
  private var generation = 0
  /// Bumped by every change made here, so an answer older than the last one is not shown.
  private var changes = 0
  /// Changes the server hasn't answered.
  private var unanswered = 0
  private var isLoaded = false
  private var refreshing: Task<Void, Never>?
  private var needsRefresh = false

  init(
    database: AppDatabase, auth: AuthHandle, isOn: @escaping () -> Bool = { true },
    realtime: @escaping @Sendable () -> any InlineRPCRealtime
  ) {
    self.database = database
    self.auth = auth
    self.isOn = isOn
    self.realtime = realtime
  }

  /// Whether a message's GIF is one of the user's. The same GIF has the same video everywhere.
  public func saved(videoID: Int64?) -> Gif? {
    videoID.flatMap { id in saved.first { $0.video.id == id } }
  }

  // MARK: Keeping in step

  /// Shows what is stored on this device, then asks the server what changed.
  public func start() {
    refresh()
    Task {
      await GifFiles.trim()
      await RemoteMediaFiles.trim()
    }
  }

  /// Asks the server what changed. Calls made while it is asking are answered by one more.
  public func refresh() {
    #if DEBUG
    if GifDebugFixture.isRequested {
      saved = Array(GifDebugFixture.gifs.dropFirst().prefix(7))
      library = GifDebugFixture.search("")
      config = GifDebugFixture.config
      return
    }
    #endif
    guard isOn(), auth.userId() != nil else { return }
    needsRefresh = true
    guard refreshing == nil else { return }
    let started = generation
    refreshing = Task {
      await loadStored()
      while needsRefresh, started == generation {
        needsRefresh = false
        do { try await fetch() } catch { log.debug("GIFs not refreshed: \(error)") }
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
    confirmed = SavedGifs()
    lastChange?.cancel()
    lastChange = nil
    saved = []
    copies = [:]
    saving.values.forEach { $0.cancel() }
    saving = [:]
    library = SearchGifsResult()
    config = GetGifSearchConfigResult()
    Task.detached {
      GifFiles.removeAll()
      RemoteMediaFiles.removeAll()
    }
  }

  private func fetch() async throws {
    let account = try auth.beginAccountMutation()
    let before = changes
    let hash = confirmed.hash
    async let settings = call(.getGifSearchConfig, .getGifSearchConfig(.init()), account) {
      if case let .getGifSearchConfig(result) = $0 { result } else { nil }
    }
    async let firstPage = search("")
    let result = try await call(.getSavedGifs, .getSavedGifs(.with { if hash != 0 { $0.hash = hash } }), account) {
      if case let .getSavedGifs(result) = $0 { result } else { nil }
    }
    if result.hasSaved {
      if unanswered > 0 {
        // The change answers with a newer list itself.
        confirmed = result.saved
      } else if before == changes {
        apply(result.saved)
      } else {
        needsRefresh = true
      }
    }
    let (config, library) = try await (settings, firstPage)
    try auth.validateAccountMutation(account)
    if config != self.config { self.config = config }
    if library != self.library {
      self.library = library
      store(try? library.serializedData(), as: .library)
    }
  }

  private func apply(_ list: SavedGifs) {
    confirmed = list
    if saved != list.gifs { saved = list.gifs }
    store(try? list.serializedData(), as: .saved)
  }

  // MARK: Changes

  public func add(_ gif: Gif) async throws {
    try await change(.addGif(gif.id)) { Self.move(gif, toTopOf: &$0) }
  }

  /// Saves the GIF in a message.
  public func add(from message: Message) async throws {
    try await change(.addMessage(.with {
      $0.chatID = message.chatId
      $0.messageID = message.messageId
    })) { [saved] list in
      // One the user has goes to the top at once; a new one shows when the server has made it a GIF.
      if let known = saved.first(where: { $0.video.id == message.videoId }) { Self.move(known, toTopOf: &list) }
    }
  }

  /// Saves a GIF from another site: this device gets the file and uploads it, as if the user had picked it from
  /// their files.
  public func add(from remote: RemoteVideo) async throws {
    guard saved(from: remote) == nil else { return }
    if let running = saving[remote.url] { return try await running.value }
    let started = generation
    let task = Task { try await copy(remote) }
    saving[remote.url] = task
    defer { if started == generation { saving[remote.url] = nil } }
    try await task.value
  }

  private func copy(_ remote: RemoteVideo) async throws {
    let account = try auth.beginAccountMutation()
    let file = try await RemoteMediaFiles.file(remote.url)
    let video = try await FileCache.saveVideo(url: file, isAnimated: true)
    try auth.validateAccountMutation(account)
    let localID = try await FileUploader.shared.uploadVideo(videoInfo: video)
    guard let id = try await FileUploader.shared.waitForUpload(videoLocalId: localID)?.videoId else {
      throw FileUploadError.failedToUpload
    }
    try auth.validateAccountMutation(account)
    let list = try await change(.addUpload(.with {
      $0.videoID = id
      $0.copiedFrom = remote.input
    })) { _ in }
    // This copy, or the one the user already had, which then went to the top.
    copies[remote.url] = list.gifs.first?.id
  }

  /// The user's own copy of a GIF from another site, made since the app opened.
  public func saved(from remote: RemoteVideo) -> Gif? {
    copies[remote.url].flatMap { id in saved.first { $0.id == id } }
  }

  public func remove(_ gifID: Int64) async throws {
    try await change(.remove(gifID)) { $0.removeAll { $0.id == gifID } }
  }

  /// The server notes a sent GIF itself; this shows it without waiting.
  func noteSent(_ gif: Gif) {
    guard saved.first?.id != gif.id else { return }
    Self.move(gif, toTopOf: &saved)
  }

  private static func move(_ gif: Gif, toTopOf list: inout [Gif]) {
    list.removeAll { $0.id == gif.id }
    list.insert(gif, at: 0)
    if list.count > maximumSaved { list.removeLast() }
  }

  /// Shows a change at once and then what the server made of it, which it returns. When the last one made fails,
  /// the server's list comes back.
  @discardableResult
  private func change(
    _ change: UpdateSavedGifsInput.OneOf_Change, _ edit: (inout [Gif]) -> Void
  ) async throws -> SavedGifs {
    let account = try auth.beginAccountMutation()
    changes += 1
    let mine = changes
    var next = saved
    edit(&next)
    if next != saved { saved = next }
    let before = lastChange
    let sending = Task {
      _ = await before?.result
      return try await call(.updateSavedGifs, .updateSavedGifs(.with { $0.change = change }), account) {
        if case let .updateSavedGifs(result) = $0 { result.saved } else { nil }
      }
    }
    lastChange = sending
    unanswered += 1
    defer { unanswered -= 1 }
    do {
      let list = try await sending.value
      // An answer to an earlier change doesn't have the later ones yet.
      if mine == changes { apply(list) } else { confirmed = list }
      return list
    } catch {
      if (try? auth.validateAccountMutation(account)) != nil {
        if mine == changes { apply(confirmed) }
        confirmed.hash = 0
        refresh()
      }
      throw error
    }
  }

  // MARK: The Inline library

  /// GIFs Inline publishes, by words in their titles and keywords. All of them for an empty query. `cursor` is the
  /// `nextCursor` of the page before.
  public func search(_ query: String, cursor: String? = nil) async throws -> SearchGifsResult {
    #if DEBUG
    if GifDebugFixture.isRequested { return GifDebugFixture.search(query) }
    #endif
    return try await call(.searchGifs, .searchGifs(.with {
      $0.query = query
      if let cursor { $0.cursor = cursor }
    }), auth.beginAccountMutation()) {
      if case let .searchGifs(result) = $0 { result } else { nil }
    }
  }

  /// Publishes a GIF to everyone, or changes its words. For Inline's own team.
  public func publish(_ gif: LibraryGif) async throws { try await updateLibrary(.put(gif)) }

  public func unpublish(_ gifID: Int64) async throws { try await updateLibrary(.remove(gifID)) }

  private func updateLibrary(_ change: UpdateGifLibraryInput.OneOf_Change) async throws {
    _ = try await call(.updateGifLibrary, .updateGifLibrary(.with { $0.change = change }), auth.beginAccountMutation()) {
      if case let .updateGifLibrary(result) = $0 { result } else { nil }
    }
    refresh()
  }

  private func call<Value>(
    _ method: InlineProtocol.Method, _ input: RpcCall.OneOf_Input, _ account: AuthAccountMutationToken,
    _ value: (RpcResult.OneOf_Result) -> Value?
  ) async throws -> Value {
    let result = try await realtime().callRpcDirect(method: method, input: input, timeout: .seconds(15), accountToken: account)
    try auth.validateAccountMutation(account)
    guard let result, let value = value(result) else { throw InlineRPCClientError.unexpectedResponse }
    return value
  }

  // MARK: Storage

  /// The rows of `gifList`.
  enum StoredList: Int { case saved = 1, library = 2 }

  private func loadStored() async {
    guard !isLoaded else { return }
    let started = generation
    let stored = try? await database.reader.read { db in
      func payload(_ list: StoredList) throws -> Data? {
        try Data.fetchOne(db, sql: "SELECT payload FROM gifList WHERE id = ?", arguments: [list.rawValue])
      }
      return try (
        saved: payload(.saved).flatMap { try? SavedGifs(serializedBytes: $0) },
        library: payload(.library).flatMap { try? SearchGifsResult(serializedBytes: $0) }
      )
    }
    guard started == generation, !isLoaded else { return }
    isLoaded = true
    if let list = stored?.saved {
      confirmed = list
      if saved.isEmpty { saved = list.gifs }
    }
    if let library = stored?.library { self.library = library }
  }

  /// Queued in the order it is called, and dropped once the account has changed.
  private func store(_ payload: Data?, as list: StoredList) {
    guard let account = try? auth.beginAccountMutation(), let payload else { return }
    database.dbWriter.asyncWrite { [auth] db in
      try auth.validateAccountMutation(account)
      try db.execute(
        sql: "INSERT OR REPLACE INTO gifList (id, payload) VALUES (?, ?)", arguments: [list.rawValue, payload]
      )
    } completion: { [log] _, result in
      if case let .failure(error) = result { log.error("GIFs not stored", error: error) }
    }
  }
}
