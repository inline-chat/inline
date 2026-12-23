import Foundation
import GRDB
import InlineConfig
import InlineProtocol
import RealtimeV2
import Sentry
import Testing

@testable import Auth
@testable import InlineKit

/// A GIF whose video has its ID plus 100.
private nonisolated func makeGif(_ id: Int64) -> Gif {
  .with {
    $0.id = id
    $0.video = .with {
      $0.id = id + 100
      $0.w = 320
      $0.h = 240
      $0.duration = 2
      $0.isAnimated = true
    }
  }
}

private nonisolated func makeRemoteVideo() -> RemoteVideo {
  .with {
    $0.url = "https://static.klipy.com/cat.mp4"
    $0.w = 480
    $0.h = 360
    $0.isAnimated = true
    $0.stillURL = "https://static.klipy.com/cat.jpg"
    $0.pageURL = "https://klipy.com/gifs/cat"
    $0.provider = "klipy"
    $0.providerID = "cat"
  }
}

private nonisolated func until(_ condition: @Sendable () -> Bool) async throws {
  for _ in 0 ..< 400 {
    if condition() { return }
    try await Task.sleep(for: .milliseconds(10))
  }
  Issue.record("It never happened")
}

// MARK: - Store

@Suite("GIF store")
@MainActor
struct GifStoreTests {
  fileprivate static func auth(_ userID: Int64 = 42) -> AuthHandle {
    let initial = AuthSnapshot(status: .authenticated(AuthCredentials(userId: userID, token: "\(userID):token")), didHydrate: true)
    let cache = AuthSnapshotCache(initial: initial)
    return AuthHandle(cache: cache, store: AuthStore(
      cache: cache, mocked: true, namespace: UUID().uuidString, readSnapshot: { @Sendable _, _, _ in initial }
    ))
  }

  private func settled(_ store: GifStore, _ condition: (GifStore) -> Bool) async throws {
    for _ in 0 ..< 400 {
      if condition(store) { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("The store never got there: \(store.saved.map(\.id))")
  }

  @Test func theListIsFetchedThenKeptOnTheDevice() async throws {
    let database = AppDatabase.empty()
    let server = GifServer()
    await server.set { state in
      state.saved = .with { $0.hash = 7; $0.gifs = [makeGif(2), makeGif(1)] }
      state.library = .with { $0.gifs = [makeGif(3)] }
      state.config.klipyAppKey = "abc"
    }
    let store = GifStore(database: database, auth: Self.auth(), realtime: { server })
    store.refresh()
    try await settled(store) { $0.saved.count == 2 && $0.library.gifs.count == 1 }
    #expect(store.saved.map(\.id) == [2, 1])
    #expect(store.config.klipyAppKey == "abc")
    #expect(store.saved(videoID: 101)?.id == 1)
    #expect(store.saved(videoID: 103) == nil)
    #expect(store.saved(videoID: nil) == nil)

    // The rows are written behind the store's back.
    for _ in 0 ..< 400 {
      let rows = try await database.reader.read { db in try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM gifList") }
      if rows == 2 { break }
      try await Task.sleep(for: .milliseconds(10))
    }

    // The next launch shows both lists without the server, then names the list it has.
    await server.set { $0.requests = []; $0.isOffline = true }
    let next = GifStore(database: database, auth: Self.auth(), realtime: { server })
    next.refresh()
    try await settled(next) { $0.saved.count == 2 }
    #expect(next.saved == store.saved)
    #expect(next.library == store.library)
    await server.set { $0.isOffline = false }
    next.refresh()
    try await settled(next) { $0.config.klipyAppKey == "abc" }
    #expect(next.saved == store.saved)
    #expect(await server.state.requests.contains("saved 7"))
  }

  @Test func changesShowAtOnceAndARefusedOneIsTakenBack() async throws {
    let server = GifServer()
    await server.set { state in
      state.saved = .with { $0.hash = 1; $0.gifs = [makeGif(2), makeGif(1)] }
      state.known = [makeGif(3), makeGif(4)]
      state.isHeld = true
    }
    let store = GifStore(database: .empty(), auth: Self.auth(), realtime: { server })
    store.refresh()
    try await settled(store) { $0.saved.count == 2 }

    let add = Task { try await store.add(makeGif(3)) }
    try await settled(store) { $0.saved.map(\.id) == [3, 2, 1] }
    let remove = Task { try await store.remove(2) }
    try await settled(store) { $0.saved.map(\.id) == [3, 1] }
    await server.set { $0.isHeld = false }
    try await add.value
    try await remove.value
    #expect(store.saved.map(\.id) == [3, 1])
    #expect(await server.state.saved.gifs.map(\.id) == [3, 1])

    await server.set { $0.isHeld = true; $0.refusesChanges = true }
    let refused = Task { try await store.add(makeGif(4)) }
    try await settled(store) { $0.saved.map(\.id) == [4, 3, 1] }
    await server.set { $0.isHeld = false }
    await #expect(throws: (any Error).self) { try await refused.value }
    #expect(store.saved.map(\.id) == [3, 1])
  }

  @Test func aSentGifGoesToTheTopOfAtMost200() async throws {
    let server = GifServer()
    await server.set { state in
      state.saved = .with { list in
        list.hash = 1
        list.gifs = (Int64(1) ... 200).map { makeGif($0) }
      }
    }
    let store = GifStore(database: .empty(), auth: Self.auth(), realtime: { server })
    store.refresh()
    try await settled(store) { $0.saved.count == 200 }

    store.noteSent(makeGif(200))
    #expect(store.saved.count == 200)
    #expect(store.saved.prefix(2).map(\.id) == [200, 1])
    store.noteSent(makeGif(999))
    #expect(store.saved.count == GifStore.maximumSaved)
    #expect(store.saved.prefix(3).map(\.id) == [999, 200, 1])
    #expect(store.saved.last?.id == 198)
  }

  @Test func logoutEmptiesIt() async throws {
    let server = GifServer()
    await server.set { state in
      state.saved = .with { $0.hash = 1; $0.gifs = [makeGif(1)] }
      state.library = .with { $0.gifs = [makeGif(3)] }
      state.config.klipyAppKey = "abc"
    }
    let store = GifStore(database: .empty(), auth: Self.auth(), realtime: { server })
    store.refresh()
    try await settled(store) { $0.saved.count == 1 && $0.library.gifs.count == 1 }
    store.reset()
    #expect(store.saved.isEmpty)
    #expect(store.library == SearchGifsResult())
    #expect(store.config == GetGifSearchConfigResult())
  }
}

/// A server with one user's GIFs.
private actor GifServer: InlineRPCRealtime {
  struct State {
    var saved = SavedGifs()
    var library = SearchGifsResult()
    var config = GetGifSearchConfigResult()
    /// GIFs that can be added.
    var known: [Gif] = []
    var requests: [String] = []
    var isOffline = false
    /// Changes wait while this is set.
    var isHeld = false
    var refusesChanges = false
  }

  private(set) var state = State()

  func set(_ change: @Sendable (inout State) -> Void) { change(&state) }

  func callRpcDirect(
    method _: InlineProtocol.Method, input: RpcCall.OneOf_Input?, timeout _: Duration?, accountToken _: AuthAccountMutationToken?
  ) async throws -> InlineProtocol.RpcResult.OneOf_Result? {
    if state.isOffline { throw URLError(.notConnectedToInternet) }
    switch input {
    case let .getSavedGifs(input)?:
      state.requests.append("saved \(input.hash)")
      return .getSavedGifs(.with { if input.hash != state.saved.hash { $0.saved = state.saved } })
    case .searchGifs?:
      return .searchGifs(state.library)
    case .getGifSearchConfig?:
      return .getGifSearchConfig(state.config)
    case let .updateSavedGifs(input)?:
      while state.isHeld { try await Task.sleep(for: .milliseconds(5)) }
      if state.refusesChanges { throw URLError(.badServerResponse) }
      switch input.change {
      case let .addGif(id)?:
        let gif = (state.saved.gifs + state.known).first { $0.id == id }
        state.saved.gifs.removeAll { $0.id == id }
        if let gif { state.saved.gifs.insert(gif, at: 0) }
      case let .remove(id)?:
        state.saved.gifs.removeAll { $0.id == id }
      default:
        return nil
      }
      state.saved.hash += 1
      return .updateSavedGifs(.with { $0.saved = state.saved })
    default:
      return nil
    }
  }

  func applyUpdatesAndWait(_: [InlineProtocol.Update], accountToken _: AuthAccountMutationToken) async throws {}
}

// MARK: - Switched off

@Suite("GIFs switched off")
struct GifsOffTests {
  @Test func klipyWaitsForTheFlagOrTheUser() throws {
    let name = "test.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: name))
    defer { UserDefaults.standard.removePersistentDomain(forName: name) }
    #expect(!ExperimentalFeatureFlags.gifsEnabled(in: defaults))
    #expect(!KlipyPreferences.isOn(userDefaults: defaults))
    #expect(!KlipyPreferences.isOffered(userDefaults: defaults))

    // "Always Load" on a GIF someone sent. Settings then offer the way back.
    KlipyPreferences.setOn(true, userDefaults: defaults)
    #expect(KlipyPreferences.isOn(userDefaults: defaults))
    KlipyPreferences.setOn(false, userDefaults: defaults)
    #expect(!KlipyPreferences.isOn(userDefaults: defaults))
    #expect(KlipyPreferences.isOffered(userDefaults: defaults))

    defaults.removeObject(forKey: KlipyPreferences.isOnKey)
    defaults.set(true, forKey: ExperimentalFeatureFlags.gifsKey)
    #expect(KlipyPreferences.isOn(userDefaults: defaults))
    #expect(KlipyPreferences.isOffered(userDefaults: defaults))
  }

  @MainActor @Test func nothingIsAskedOfTheServer() async throws {
    let server = GifServer()
    let store = GifStore(database: .empty(), auth: GifStoreTests.auth(), isOn: { false }, realtime: { server })
    store.refresh()
    try await Task.sleep(for: .milliseconds(200))
    #expect(await server.state.requests.isEmpty)
  }
}

// MARK: - Crash reports

@Suite struct KlipyReportTests {
  @Test func crashReportsHoldNothingAboutKlipy() throws {
    let options = Options()
    Analytics.leaveOutKlipy(options)
    let search = "https://api.klipy.com/api/v1/key/gifs/search"

    for (address, isKept) in [
      (search, false), ("https://static.klipy.com/a.mp4", false), ("https://klipy.com/gifs/a", false),
      ("https://api.inline.chat/v1/getMe", true), ("https://notklipy.com/a", true),
    ] {
      let crumb = Breadcrumb(level: .info, category: "http")
      crumb.data = ["url": address]
      #expect((options.beforeBreadcrumb?(crumb) != nil) == isKept, "\(address)")
      let event = Event(level: .error)
      event.request = SentryRequest()
      event.request?.url = address
      #expect((options.beforeSend?(event) != nil) == isKept, "\(address)")
    }
    #expect(options.beforeBreadcrumb?(Breadcrumb(level: .info, category: "app")) != nil)
    #expect(options.beforeSend?(Event(level: .error)) != nil)
    #expect(options.tracePropagationTargets as? [String] == [InlineConfig.integrationsServerURL])
  }

  @Test func otherReportsKeepWhatWasSetBefore() {
    let options = Options()
    options.beforeSend = { event in
      event.tags = ["hang": "yes"]
      return event.level == .debug ? nil : event
    }
    Analytics.leaveOutKlipy(options)

    #expect(options.beforeSend?(Event(level: .error))?.tags == ["hang": "yes"])
    #expect(options.beforeSend?(Event(level: .debug)) == nil)
    let event = Event(level: .error)
    event.request = SentryRequest()
    event.request?.url = "https://api.klipy.com/api/v1/key/gifs/search"
    #expect(options.beforeSend?(event) == nil)
  }
}

// MARK: - Other sites

/// Answers for one site per host, and for KLIPY's API one per key, so tests can run side by side.
private final class SiteStub: URLProtocol, @unchecked Sendable {
  struct Site: Sendable {
    var status = 200
    var headers = ["Content-Type": "video/mp4"]
    var body = Data("video".utf8)
    var redirect: URL?
    var error: URLError?
    var delay: TimeInterval = 0
    /// Never answers.
    var isHeld = false
    var requests: [URL] = []
    var stopped = 0
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var sites: [String: Site] = [:]

  static func install(_ name: String, _ site: Site) { lock.withLock { sites[name] = site } }
  static func update(_ name: String, _ change: (inout Site) -> Void) { lock.withLock { change(&sites[name]!) } }
  static func site(_ name: String) -> Site { lock.withLock { sites[name]! } }

  static func session() -> URLSession {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [SiteStub.self]
    configuration.timeoutIntervalForRequest = 10
    return URLSession(configuration: configuration)
  }

  private static func name(_ url: URL) -> String {
    // /api/v1/<key>/gifs/...
    url.host() == "api.klipy.com" ? url.pathComponents[3] : url.host() ?? ""
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let url = request.url!
    let site = Self.lock.withLock { () -> Site? in
      Self.sites[Self.name(url)]?.requests.append(url)
      return Self.sites[Self.name(url)]
    }
    guard let site else {
      client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
      return
    }
    if site.isHeld { return }
    if site.delay > 0 {
      DispatchQueue.global().asyncAfter(deadline: .now() + site.delay) { self.answer(url, site) }
    } else {
      answer(url, site)
    }
  }

  override func stopLoading() {
    guard let url = request.url else { return }
    Self.lock.withLock { () -> Void in Self.sites[Self.name(url)]?.stopped += 1 }
  }

  private func answer(_ url: URL, _ site: Site) {
    if let error = site.error {
      client?.urlProtocol(self, didFailWithError: error)
      return
    }
    let response = HTTPURLResponse(url: url, statusCode: site.status, httpVersion: "HTTP/1.1", headerFields: site.headers)!
    if let redirect = site.redirect {
      client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: redirect), redirectResponse: response)
    }
    // Also after a redirect: this is what a session that doesn't follow it gets.
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: site.body)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@Suite("KLIPY")
struct KlipyTests {
  private static let page = """
  {"result": true, "data": {"current_page": 2, "per_page": 24, "has_next": true, "data": [
    {"id": 9007199254740993, "slug": "happy-cat", "title": "Happy cat", "type": "gif", "file": {
      "hd": {"mp4": {"url": "https://static.klipy.com/hd.mp4", "width": 960, "height": 720, "size": 900000}},
      "md": {"mp4": {"url": "https://static.klipy.com/md.mp4", "width": 480, "height": 360, "size": 90000},
             "jpg": {"url": "https://static.klipy.com/md.jpg", "width": 480, "height": 360, "size": 9000}},
      "sm": {"mp4": {"url": "https://static.klipy.com/sm.mp4", "width": 220, "height": 165, "size": 9000},
             "jpg": {"url": "https://static.klipy.com/sm.jpg", "width": 220, "height": 165, "size": 900}}
    }},
    {"type": "ad", "content": "<iframe></iframe>", "width": 320, "height": 50},
    {"id": 2, "slug": "no-video", "title": "", "type": "gif", "file": {
      "md": {"gif": {"url": "https://static.klipy.com/2.gif", "width": 480, "height": 360, "size": 90000}}
    }},
    {"id": 3, "slug": "no-size", "title": "", "type": "gif", "file": {
      "md": {"mp4": {"url": "https://static.klipy.com/3.mp4", "width": 0, "height": 0, "size": 0}}
    }},
    {"id": 4, "slug": "only-hd", "title": null, "type": "gif", "file": {
      "hd": {"mp4": {"url": "https://static.klipy.com/4.mp4", "width": 960, "height": 720, "size": 900000}}
    }}
  ]}}
  """

  private func parameters(_ url: URL) -> [String: String] {
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    return Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
  }

  @Test func aPageKeepsOnlyTheGifsThatCanBeShown() async throws {
    let key = "page-key"
    SiteStub.install(key, .init(headers: ["Content-Type": "application/json"], body: Data(Self.page.utf8)))
    let klipy = Klipy(key: key, session: SiteStub.session())
    let page = try await klipy.gifs("happy cat & dog", page: 2)

    #expect(page.hasMore)
    #expect(page.gifs.map(\.id) == [9_007_199_254_740_993, 4])
    let gif = try #require(page.gifs.first)
    #expect(gif.slug == "happy-cat")
    #expect(gif.preview == "https://static.klipy.com/sm.mp4")
    let video: RemoteVideo = .with {
      $0.url = "https://static.klipy.com/md.mp4"
      $0.w = 480
      $0.h = 360
      $0.isAnimated = true
      $0.stillURL = "https://static.klipy.com/sm.jpg"
      $0.pageURL = "https://klipy.com/gifs/happy-cat"
      $0.title = "Happy cat"
      $0.provider = "klipy"
      $0.providerID = "happy-cat"
    }
    #expect(gif.video == video)
    #expect(page.gifs.last?.video.url == "https://static.klipy.com/4.mp4")
    #expect(page.gifs.last?.video.hasTitle == false)

    _ = try await klipy.gifs("", page: 1)
    let requests = SiteStub.site(key).requests
    try #require(requests.count == 2)
    #expect(requests[0].path == "/api/v1/page-key/gifs/search")
    #expect(parameters(requests[0]) == [
      "q": "happy cat & dog", "page": "2", "per_page": "24", "content_filter": "high", "format_filter": "mp4,jpg",
    ])
    #expect(requests[1].path == "/api/v1/page-key/gifs/trending")
    #expect(parameters(requests[1]) == [
      "page": "1", "per_page": "24", "content_filter": "high", "format_filter": "mp4,jpg",
    ])
  }

  @Test func failuresSayWhatHappenedWithoutTheKey() async {
    let cases: [(String, SiteStub.Site, Klipy.Failure)] = [
      ("secret-busy", .init(status: 429), .busy),
      ("secret-missing", .init(status: 404), .unavailable),
      ("secret-refused", .init(body: Data(#"{"result": false}"#.utf8)), .unavailable),
      ("secret-offline", .init(error: URLError(.notConnectedToInternet)), .offline),
    ]
    for (key, site, expected) in cases {
      SiteStub.install(key, site)
      do {
        _ = try await Klipy(key: key, session: SiteStub.session()).gifs("cats", page: 1)
        Issue.record("\(expected) was not thrown")
      } catch {
        #expect(error == expected)
        #expect(!String(describing: error).contains(key))
      }
    }
  }
}

@Suite("Remote media files")
struct RemoteMediaFilesTests {
  private func makeFolder() throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  private func makeLoader(_ folder: URL) -> RemoteMediaFiles.Loader {
    RemoteMediaFiles.Loader(session: SiteStub.session()) { folder }
  }

  @Test func namesKeepTheEndingPlayersGoBy() {
    #expect(RemoteMediaFiles.name("https://a.test/cat.mp4").hasSuffix(".mp4"))
    #expect(RemoteMediaFiles.name("https://a.test/CAT.JPG?size=1").hasSuffix(".jpg"))
    #expect(!RemoteMediaFiles.name("https://a.test/cat.html").contains("."))
    #expect(RemoteMediaFiles.name("https://a.test/cat.mp4") != RemoteMediaFiles.name("https://b.test/cat.mp4"))
  }

  @Test func askersAtTheSameTimeShareOneFetch() async throws {
    let folder = try makeFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let host = "shared.gifs.test"
    let address = "https://\(host)/cat.mp4"
    SiteStub.install(host, .init(delay: 0.2))
    let loader = makeLoader(folder)

    let files = try await withThrowingTaskGroup(of: URL.self) { group in
      for _ in 0 ..< 5 {
        group.addTask { try await loader.file(address) }
      }
      var files: [URL] = []
      for try await file in group { files.append(file) }
      return files
    }
    let expected = folder.appendingPathComponent(RemoteMediaFiles.name(address))
    #expect(files == Array(repeating: expected, count: 5))
    #expect(try Data(contentsOf: expected) == Data("video".utf8))
    // Later ones find the file.
    #expect(try await loader.file(address) == expected)
    #expect(SiteStub.site(host).requests.count == 1)
  }

  @Test func aFileThatIsShownIsTrimmedLast() throws {
    let folder = try makeFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let old = Date(timeIntervalSince1970: 1_000_000)
    let files = try ["shown", "forgotten"].enumerated().map { index, name in
      let file = folder.appendingPathComponent(name)
      try Data(count: 100).write(to: file)
      try FileManager.default.setAttributes([.modificationDate: old.addingTimeInterval(Double(index))], ofItemAtPath: file.path)
      return file
    }
    #expect(files[0].usedCacheFile == files[0])
    #expect(folder.appendingPathComponent("missing").usedCacheFile == nil)
    StickerFiles.trim(folder, to: 150)
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["shown"])
  }

  @Test func aFileIsFetchedAgainAfterADay() async throws {
    let folder = try makeFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let host = "daily.gifs.test"
    let address = "https://\(host)/cat.mp4"
    SiteStub.install(host, .init())
    let loader = makeLoader(folder)
    func age(_ file: URL, by time: TimeInterval) throws {
      let past = Date(timeIntervalSinceNow: -time)
      try FileManager.default.setAttributes([.creationDate: past, .modificationDate: past], ofItemAtPath: file.path)
    }

    let file = try await loader.file(address)
    try age(file, by: RemoteMediaFiles.maximumAge - 60)
    // Showing it doesn't make it newer.
    for _ in 0 ..< 2 { _ = try await loader.file(address) }
    #expect(SiteStub.site(host).requests.count == 1)
    try age(file, by: RemoteMediaFiles.maximumAge + 60)
    #expect(file.usedCacheFile != nil)
    #expect(RemoteMediaFiles.isExpired(file))
    #expect(try await loader.file(address) == file)
    #expect(SiteStub.site(host).requests.count == 2)
    // The new copy counts from now.
    #expect(!RemoteMediaFiles.isExpired(file))

    RemoteMediaFiles.trim(folder)
    #expect(FileManager.default.fileExists(atPath: file.path))
    try age(file, by: RemoteMediaFiles.maximumAge + 60)
    RemoteMediaFiles.trim(folder)
    #expect(!FileManager.default.fileExists(atPath: file.path))
  }

  @Test func onlyAModestPictureOrVideoOverHTTPSIsKept() async throws {
    let folder = try makeFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let loader = makeLoader(folder)
    let tooMany = RemoteMediaFiles.maximumFileBytes + 1

    SiteStub.install("plain.gifs.test", .init())
    SiteStub.install("page.gifs.test", .init(headers: ["Content-Type": "text/html"]))
    SiteStub.install("gone.gifs.test", .init(status: 404))
    SiteStub.install("declared.gifs.test", .init(headers: ["Content-Type": "video/mp4", "Content-Length": "\(tooMany)"]))
    SiteStub.install("endless.gifs.test", .init(body: Data(count: tooMany)))

    await #expect(throws: RemoteMediaFiles.Failure.address) { try await loader.file("http://plain.gifs.test/a.mp4") }
    #expect(SiteStub.site("plain.gifs.test").requests.isEmpty)
    await #expect(throws: RemoteMediaFiles.Failure.content) { try await loader.file("https://page.gifs.test/a.mp4") }
    await #expect(throws: RemoteMediaFiles.Failure.status(404)) { try await loader.file("https://gone.gifs.test/a.mp4") }
    await #expect(throws: RemoteMediaFiles.Failure.content) { try await loader.file("https://declared.gifs.test/a.mp4") }
    await #expect(throws: RemoteMediaFiles.Failure.content) { try await loader.file("https://endless.gifs.test/a.mp4") }
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
  }

  @Test func aRedirectToAnotherSiteIsNotFollowed() async throws {
    let folder = try makeFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let address = "https://moved.gifs.test/cat.mp4"
    SiteStub.install("moved.gifs.test", .init(status: 302, redirect: URL(string: "https://elsewhere.gifs.test/cat.mp4")))
    SiteStub.install("elsewhere.gifs.test", .init())

    // A plain session does go there.
    _ = try await SiteStub.session().data(from: URL(string: address)!)
    #expect(SiteStub.site("elsewhere.gifs.test").requests.count == 1)

    let loader = makeLoader(folder)
    await #expect(throws: (any Error).self) { try await loader.file(address) }
    #expect(SiteStub.site("moved.gifs.test").requests.count == 2)
    #expect(SiteStub.site("elsewhere.gifs.test").requests.count == 1)
  }

  @Test func theLastAskerToLeaveStopsTheFetch() async throws {
    let folder = try makeFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let host = "left.gifs.test"
    let address = "https://\(host)/cat.mp4"
    SiteStub.install(host, .init(isHeld: true))
    let loader = makeLoader(folder)

    let asker = Task { try await loader.file(address) }
    try await until { SiteStub.site(host).requests.count == 1 }
    asker.cancel()
    await #expect(throws: (any Error).self) { try await asker.value }
    try await until { SiteStub.site(host).stopped == 1 }

    SiteStub.update(host) { $0.isHeld = false }
    let file = try await loader.file(address)
    #expect(try Data(contentsOf: file) == Data("video".utf8))
    #expect(SiteStub.site(host).requests.count == 2)
  }
}

// MARK: - Messages

@Suite("GIF messages")
@MainActor
struct GifMessageTests {
  private typealias Send = SendReconciliationOrderingTests

  private nonisolated static func received(_ id: Int64, _ text: String) -> InlineProtocol.Message {
    .with {
      $0.id = id
      $0.chatID = Send.chatId
      $0.fromID = Send.me
      $0.date = 1_790_000_000
      $0.peerID = .with { $0.chat = .with { $0.chatID = Send.chatId } }
      $0.message = text
    }
  }

  private nonisolated static func stored(_ db: Database, _ id: Int64) throws -> InlineKit.Message {
    try #require(try InlineKit.Message.fetchOne(db, key: ["messageId": id, "chatId": Send.chatId]))
  }

  @Test func aRemoteVideosLinkIsNotItsText() throws {
    let remote = makeRemoteVideo()
    var linked = Self.received(5, remote.link)
    linked.remoteVideo = remote
    linked.entities = .with {
      $0.entities = [.with { $0.type = .url; $0.length = Int64(remote.link.utf16.count) }]
    }
    var captioned = Self.received(6, "look 👀 at this\n\(remote.link)")
    captioned.remoteVideo = remote
    captioned.entities = .with {
      $0.entities = [
        .with { $0.type = .bold; $0.length = 4 },
        .with { $0.type = .url; $0.offset = 16; $0.length = Int64(remote.link.utf16.count) },
      ]
    }
    #expect(remote.link == "https://klipy.com/gifs/cat")
    // Only the server's own line break goes.
    var spaced = captioned
    spaced.message = "look\r\n\n\(remote.link)"
    #expect(spaced.ownText == "look\r\n")
    spaced.message = "look\r\n\(remote.link)"
    #expect(spaced.ownText == "look\r")
    #expect(linked.stringRepresentationWithEmoji == "🎞️ GIF")
    #expect(linked.stringRepresentationPlain == "GIF")
    #expect(MessageNotificationPreview.body(for: linked) == "🎞️ GIF")
    #expect(captioned.stringRepresentationPlain == "look 👀 at this")
    #expect(MessageNotificationPreview.body(for: captioned) == "🎞️ look 👀 at this")

    let queue = try Send.makeDatabase()
    try queue.write { db in
      try Send.seed(db)
      _ = try InlineKit.Message.save(db, protocolMessage: linked)
      let shown = try Self.stored(db, 5)
      #expect(shown.remoteVideo == remote)
      #expect(shown.text == nil)
      #expect(shown.entities == nil)
      #expect(shown.stringRepresentationWithEmoji == "🎞️ GIF")
      #expect(shown.stringRepresentationPlain == "GIF")
      let payload: Data? = try shown.contentPayload?.serializedData()
      let preview = ChatListDatabaseQuery.messagePreview(.init(
        messageID: 5, text: shown.text, isSticker: shown.isSticker, fileID: nil, photoID: nil, videoID: nil,
        documentID: nil, documentFileName: nil, contentPayloadData: payload
      ))
      #expect(preview == "GIF")

      _ = try InlineKit.Message.save(db, protocolMessage: captioned)
      let withText = try Self.stored(db, 6)
      #expect(withText.remoteVideo == remote)
      #expect(withText.text == "look 👀 at this")
      #expect(withText.entities?.entities.map(\.type) == [.bold])
      #expect(withText.hasLink != true)
      #expect(withText.stringRepresentationWithEmoji == "look 👀 at this")

      // The server drops the video: what is left is a message with a link.
      var dropped = linked
      dropped.clearRemoteVideo()
      _ = try InlineKit.Message.save(db, protocolMessage: dropped)
      let later = try Self.stored(db, 5)
      #expect(later.remoteVideo == nil)
      #expect(later.text == remote.link)
      #expect(later.entities == linked.entities)
    }
  }

  /// The app's own words for one change only once GIFs are on. Notifications always said "GIF".
  @Test func aStoredGifStaysAVideoUntilGifsAreOn() {
    var message = Self.received(5, "")
    message.clearMessage()
    message.media.video.video = makeGif(9).video
    #expect(message.stringRepresentationWithEmoji == "🎥 Video")
    #expect(message.stringRepresentationPlain == "Video")
    #expect(MessageNotificationPreview.body(for: message) == "🎞️ GIF")
    let preview = ChatListDatabaseQuery.messagePreview(.init(
      messageID: 5, text: nil, isSticker: false, fileID: nil, photoID: nil, videoID: 9,
      documentID: nil, documentFileName: nil, contentPayloadData: nil, videoIsAnimated: true
    ))
    #expect(preview == "Video")

    #expect(MessagePreviewText.storedVideo(isAnimated: true, gifsEnabled: true) == "🎞️ GIF")
    #expect(MessagePreviewText.storedVideo(isAnimated: true, includesEmoji: false, gifsEnabled: true) == "GIF")
    #expect(MessagePreviewText.storedVideo(isAnimated: false, gifsEnabled: true) == "🎥 Video")
  }

  // MARK: Sending

  private func sentInput(_ transaction: SendMessageTransaction) throws -> SendMessageInput {
    let restored = try JSONDecoder().decode(SendMessageTransaction.self, from: JSONEncoder().encode(transaction))
    guard case let .sendMessage(input)? = restored.input(from: restored.context) else {
      throw InlineRPCClientError.unexpectedResponse
    }
    #expect(input.randomID == transaction.context.randomId)
    return input
  }

  @Test func aGifIsSentByItsIDAndARemoteVideoWithoutItsSiteAndPage() throws {
    let gif = try sentInput(.init(text: nil, peerId: .thread(id: 7), chatId: 7, gif: makeGif(9)))
    #expect(gif.media.gif.gifID == 9)
    #expect(!gif.hasMessage)

    var video = makeRemoteVideo()
    video.title = "Cat"
    let remote = try sentInput(.init(text: nil, peerId: .thread(id: 7), chatId: 7, remoteVideo: video))
    #expect(remote.media.remoteVideo == .with {
      $0.url = video.url
      $0.w = video.w
      $0.h = video.h
      $0.isAnimated = true
      $0.stillURL = video.stillURL
      $0.title = "Cat"
      $0.providerID = video.providerID
    })
    #expect(!remote.hasMessage)
  }

  @Test func anUnsentGifIsSentAgainByItsIDUntilTheServerHasIt() throws {
    let gif = makeGif(9)
    let context = SendMessageTransaction(text: nil, peerId: .thread(id: Send.chatId), chatId: Send.chatId, gif: gif).context
    let queue = try Send.makeDatabase()

    // As `SendMessageTransaction.optimistic()` writes it.
    let unsent = try queue.write { db -> FullMessage? in
      try Send.seed(db)
      try gif.saveVideo(db)
      var message = InlineKit.Message(
        messageId: -Send.randomId, randomId: Send.randomId, fromId: Send.me, date: Date(timeIntervalSince1970: 100),
        text: nil, peerUserId: nil, peerThreadId: Send.chatId, chatId: Send.chatId, out: true, status: .sending,
        videoId: gif.video.id, contentPayload: context.contentPayload
      )
      try message.save(db)
      return try FullMessageQuery(currentUserId: Send.me).filter(Column("messageId") == -Send.randomId).fetchOne(db)
    }
    let row = try #require(unsent)
    #expect(row.videoInfo?.video.videoId == gif.video.id)
    #expect(row.message.unsentGifID == 9)
    let media = try #require(PendingSendRecovery.recoverableMedia(for: row))
    #expect(media.isEmpty)
    let again = try #require(TransactionSendMessage(recovering: row.message, mediaItems: media))
    #expect(again.gifId == 9)
    #expect(again.attachments.isEmpty)
    #expect(again.randomId == Send.randomId)
    let restored = try JSONDecoder().decode(TransactionSendMessage.self, from: JSONEncoder().encode(again))
    #expect(restored.gifId == 9)

    try queue.write { db in
      try Send.ack(db)
      var copy = Self.received(Send.serverId, "")
      copy.clearMessage()
      copy.out = true
      copy.media.video.video = gif.video
      _ = try InlineKit.Message.save(db, protocolMessage: copy)
      let sent = try Self.stored(db, Send.serverId)
      #expect(sent.unsentGifID == nil)
      #expect(sent.videoId == gif.video.id)
      #expect(sent.status == .sent)
    }
  }

  @Test func sendingAGifKeepsTheAddressesOtherMessagesLoadBy() throws {
    // As it comes with a message, and then from the user's GIFs.
    var received = makeGif(9).video
    received.cdnURL = "https://cdn.test/9.mp4"
    received.photo = .with {
      $0.id = 209
      $0.sizes = [.with { $0.type = "f"; $0.w = 32; $0.h = 24; $0.cdnURL = "https://cdn.test/9.jpg" }]
    }
    var gif = makeGif(9)
    gif.video.photo = received.photo
    gif.video.photo.sizes[0].clearCdnURL()

    let queue = try Send.makeDatabase()
    try queue.write { db in
      try Send.seed(db)
      var message = Self.received(5, "")
      message.clearMessage()
      message.media.video.video = received
      _ = try InlineKit.Message.save(db, protocolMessage: message)
      try gif.saveVideo(db)
      let video = try #require(try InlineKit.Video.filter(InlineKit.Video.Columns.videoId == gif.video.id).fetchOne(db))
      #expect(video.cdnUrl == "https://cdn.test/9.mp4")
      #expect(try InlineKit.PhotoSize.fetchAll(db).map(\.cdnUrl) == ["https://cdn.test/9.jpg"])
    }
  }

  // MARK: Kinds from after this app

  @Test func aPageWithUnknownKindsIsKept() throws {
    var message = Self.received(5, "from a newer app")
    message.media = .init()
    message.attachments = .with { $0.attachments = [.with { $0.id = 3 }] }
    #expect(message.hasMedia)
    try HistoryPageReducer.validateMessages([message], chatId: Send.chatId, peer: .thread(id: Send.chatId))

    let queue = try Send.makeDatabase()
    try queue.write { db in
      try Send.seed(db)
      try HistoryPageReducer.save([message], db: db)
      #expect(try Self.stored(db, 5).text == "from a newer app")
    }

    // A known kind without its ID still costs the page.
    message.media.photo = .init()
    #expect(throws: HistoryPageAdmissionError.self) {
      try HistoryPageReducer.validateMessages([message], chatId: Send.chatId, peer: .thread(id: Send.chatId))
    }
  }
}
