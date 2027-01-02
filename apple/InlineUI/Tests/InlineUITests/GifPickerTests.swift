import Foundation
import InlineProtocol
import Synchronization
import Testing

#if os(macOS)
import AppKit
#else
import UIKit
#endif

@testable import Auth
@testable import InlineKit
@testable import InlineUI

@Suite("GIF grid")
struct GifGridTests {
  private static let metrics = GifGrid.Metrics(rowHeight: 100, spacing: 4, inset: 10, headerHeight: 28)
  /// The 0.2 and the 6 are clamped to 0.5 and 2.5.
  private static let pattern: [CGFloat] = [1, 1.78, 0.56, 1.33, 0.2, 2.4, 0.75, 1, 6, 1.5, 0.5, 1.78]
  private static let shapes = (0 ..< 40).map { pattern[$0 % pattern.count] }

  private func rows(_ frames: [CGRect]) -> [[CGRect]] {
    frames.reduce(into: []) { rows, frame in
      if rows.last?.last?.minY == frame.minY { rows[rows.count - 1].append(frame) } else { rows.append([frame]) }
    }
  }

  @Test(arguments: [360, 420, 600] as [CGFloat])
  func rowsFillTheWidthNearTheWantedHeight(width: CGFloat) throws {
    let grid = GifGrid([Self.shapes], width: width, metrics: Self.metrics)
    #expect(grid.items[0].count == Self.shapes.count)
    let full = rows(grid.items[0]).dropLast()
    #expect(full.count > 5)
    for row in full {
      let first = try #require(row.first), last = try #require(row.last)
      #expect(abs(first.minX - 10) < 0.01)
      #expect(abs(last.maxX - (width - 10)) < 0.01)
      #expect((60 ... 140).contains(first.height))
      #expect(row.allSatisfy { $0.height == first.height })
    }
  }

  @Test func extremeShapesAreClamped() {
    let grid = GifGrid([[0.01, 100]], width: 600, metrics: Self.metrics)
    #expect(grid.items[0].map { ($0.width / $0.height * 100).rounded() } == [50, 250])
  }

  @Test func nothingOverlaps() {
    let grid = GifGrid([Self.shapes, Array(Self.shapes.prefix(5)), [1]], width: 420, metrics: Self.metrics)
    let all: [CGRect] = grid.headers + grid.items.flatMap { $0 } + [grid.footer]
    for (index, frame) in all.enumerated() {
      #expect(!all[(index + 1)...].contains { $0.intersects(frame) })
    }
    #expect(all.allSatisfy { $0.maxY <= grid.size.height && $0.maxX <= grid.size.width })
  }

  @Test func aShortLastRowIsNotStretched() {
    let grid = GifGrid([[1]], width: 420, metrics: Self.metrics)
    #expect(grid.items == [[CGRect(x: 10, y: 28, width: 125, height: 125)]])
  }

  @Test func addingGifsLeavesTheRowsBeforeTheLastWhereTheyAre() {
    let whole = GifGrid([Self.shapes], width: 420, metrics: Self.metrics).items[0]
    for count in 1 ..< Self.shapes.count {
      let part = rows(GifGrid([Array(Self.shapes.prefix(count))], width: 420, metrics: Self.metrics).items[0])
      let settled = Array(part.dropLast().joined())
      #expect(settled == Array(whole.prefix(settled.count)))
    }
  }

  @Test func arrowKeysMoveAcrossRowsAndSections() {
    // Three squares fill a row; the last row of each section has wider ones, two and then one.
    let grid = GifGrid([[1, 1, 1, 1, 1], [1, 1, 1, 1]], width: 328, metrics: Self.metrics)
    #expect(grid.items.map { rows($0).map(\.count) } == [[3, 2], [3, 1]])
    func neighbor(_ section: Int, _ item: Int, _ direction: GifGrid.Direction) -> [Int]? {
      grid.neighbor(of: IndexPath(item: item, section: section), direction).map { [$0.section, $0.item] }
    }
    #expect(neighbor(0, 0, .right) == [0, 1])
    #expect(neighbor(0, 2, .right) == [0, 3])
    #expect(neighbor(0, 3, .left) == [0, 2])
    #expect(neighbor(0, 4, .right) == [1, 0])
    #expect(neighbor(1, 0, .left) == [0, 4])

    #expect(neighbor(0, 0, .down) == [0, 3])
    #expect(neighbor(0, 2, .down) == [0, 4])
    #expect(neighbor(0, 4, .down) == [1, 1])
    #expect(neighbor(1, 0, .up) == [0, 3])
    #expect(neighbor(1, 1, .up) == [0, 4])
    #expect(neighbor(1, 3, .up) == [1, 0])

    #expect(neighbor(0, 0, .left) == nil)
    #expect(neighbor(0, 1, .up) == nil)
    #expect(neighbor(1, 3, .right) == nil)
    #expect(neighbor(1, 3, .down) == nil)
    #expect(neighbor(1, 9, .left) == nil)
  }

  @Test func nothingToShowTakesNoRoom() {
    let none = GifGrid([], width: 420, metrics: Self.metrics)
    #expect(none.items.isEmpty && none.headers.isEmpty)
    #expect(none.size == CGSize(width: 420, height: 0))
    #expect(none.neighbor(of: IndexPath(item: 0, section: 0), .down) == nil)
    let empty = GifGrid([[]], width: 420, metrics: Self.metrics)
    #expect(empty.items == [[]])
    #expect(empty.headers.count == 1)
  }
}

/// The model keeps KLIPY's popular GIFs for the whole process, so which test asks for them first is left
/// to chance. Every test gets the same ones, on one page, and none counts the requests for them.
@Suite("Remote video in a message")
@MainActor
struct RemoteVideoViewTests {
  @Test func oneWhoseFileWasRemovedLoadsAgain() async throws {
    // Nothing answers there, so loading fails until the file is back.
    let remote = RemoteVideo.with { $0.url = "https://127.0.0.1:1/\(UUID()).mp4"; $0.provider = "elsewhere" }
    let file = try RemoteMediaFiles.folder().appendingPathComponent(RemoteMediaFiles.name(remote.url))
    try Data("video".utf8).write(to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    let view = RemoteVideoView(frame: .zero)
    view.show(remote)
    #expect(view.state == .shown(file))
    view.load()
    #expect(view.state == .shown(file))

    try FileManager.default.removeItem(at: file)
    view.load()
    #expect(view.state == .loading)
    try await settled(view, .failed)

    try Data("video".utf8).write(to: file)
    Api.realtime.stateObject.connectionStatePublisher.send(.connected)
    try await settled(view, .shown(file))
  }

  private func settled(_ view: RemoteVideoView, _ state: RemoteVideoView.State) async throws {
    let deadline = ContinuousClock.now + .seconds(20)
    while view.state != state, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
    #expect(view.state == state)
  }
}

@Suite("GIF picker")
@MainActor
final class GifPickerModelTests {
  private let suiteName: String
  private let defaults: UserDefaults
  private let server = GifServer()
  /// Tells this test's requests to KLIPY from those of tests running beside it.
  private let key = UUID().uuidString

  init() throws {
    let name = "test.\(UUID().uuidString)"
    suiteName = name
    defaults = try #require(UserDefaults(suiteName: name))
    defaults.set(true, forKey: ExperimentalFeatureFlags.gifsKey)
  }

  deinit { UserDefaults.standard.removePersistentDomain(forName: suiteName) }

  private static func auth() -> AuthHandle {
    let initial = AuthSnapshot(status: .authenticated(AuthCredentials(userId: 42, token: "42:token")), didHydrate: true)
    let cache = AuthSnapshotCache(initial: initial)
    return AuthHandle(cache: cache, store: AuthStore(
      cache: cache, mocked: true, namespace: UUID().uuidString, readSnapshot: { @Sendable _, _, _ in initial }
    ))
  }

  /// A store that has what the server gives.
  private func makeStore(
    saved: [Int64] = [1, 2], library: SearchGifsResult = page([11, 12]), offersKlipy: Bool = true
  ) async throws -> GifStore {
    let key = key
    await server.set { state in
      state.saved = .with { $0.hash = 1; $0.gifs = saved.map(gif) }
      state.pages["@0"] = library
      if offersKlipy { state.config.klipyAppKey = key }
    }
    let server = server
    let store = GifStore(database: .empty(), auth: Self.auth(), realtime: { server })
    store.refresh()
    for _ in 0 ..< 400 where store.library.gifs.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
    try #require(store.library == library && store.saved.map(\.id) == saved)
    return store
  }

  private func picker(_ store: GifStore) -> GifPickerModel {
    GifPickerModel(store: store, defaults: defaults, makeKlipy: { Klipy(key: $0, session: KlipyStub.session) })
  }

  private func turnOffKlipy() { KlipyPreferences.setOn(false, userDefaults: defaults) }

  /// The user's own count from 1, Inline's from 11 and KLIPY's from 21.
  private func ids(_ model: GifPickerModel) -> [[Int64]] {
    model.sections.map { section in
      section.gifs.map { gif in
        switch gif.id {
        case let .inline(id), let .klipy(id): id
        }
      }
    }
  }

  private func settled(_ model: GifPickerModel, _ condition: () -> Bool) async throws {
    for _ in 0 ..< 400 {
      if !model.isLoading, condition() { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("The picker never got there: \(ids(model))")
  }

  // MARK: KLIPY's switch

  @Test func klipyIsOnFromTheStart() async throws {
    let model = try await picker(makeStore())
    #expect(model.klipy == .on)
    #expect(model.note == nil)
    #expect(model.searchPrompt == "Search KLIPY")
    try await settled(model) { model.sections.map(\.kind) == [.saved, .library, .klipy] }
    #expect(ids(model).last == KlipyStub.popular)
  }

  @Test func klipyIsAskedForNothingWhileItIsOff() async throws {
    turnOffKlipy()
    await server.set { $0.pages["cat@0"] = page([12]) }
    let store = try await makeStore()
    let model = picker(store)
    #expect(model.klipy == .off)
    #expect(model.searchPrompt != "Search KLIPY")
    #expect(model.sections.map(\.kind) == [.saved, .library])
    #expect(ids(model) == [[1, 2], [11, 12]])
    model.query = "cat"
    try await settled(model) { ids(model) == [[12]] }
    model.loadMore()
    model.query = ""
    try await Task.sleep(for: .milliseconds(50))
    #expect(KlipyStub.requests(key).isEmpty)
    // It stays off the next time.
    #expect(picker(store).klipy == .off)

    model.turnOnKlipy()
    #expect(model.klipy == .on)
    #expect(model.searchPrompt == "Search KLIPY")
    try await settled(model) { model.sections.map(\.kind) == [.saved, .library, .klipy] }
    #expect(ids(model).last == KlipyStub.popular)
    #expect(picker(store).klipy == .on)
  }

  @Test func klipyIsUnavailableWithoutAKey() async throws {
    await server.set { $0.pages["cat@0"] = page([12]) }
    let model = try await picker(makeStore(offersKlipy: false))
    #expect(model.klipy == .unavailable)
    #expect(model.searchPrompt != "Search KLIPY")
    #expect(model.sections.map(\.kind) == [.saved, .library])
    model.query = "cat"
    try await settled(model) { ids(model) == [[12]] }
    #expect(KlipyStub.requests(key).isEmpty)
  }

  // MARK: Browsing

  @Test func sectionsBeforeTheLastAreCutUntilAskedFor() async throws {
    let model = try await picker(makeStore(saved: Array(1 ... 15), library: page(Array(101 ... 113))))
    try await settled(model) { model.sections.count == 3 }
    let browsing = model.sections
    #expect(browsing.map(\.gifs.count) == [12, 12, KlipyStub.popular.count])
    let more: [GifPickerSection.More?] = [.showAll, .showAll, nil]
    #expect(browsing.map(\.more) == more)

    model.toggleAll(of: .saved)
    #expect(ids(model) == [Array(1 ... 15)])
    #expect(model.sections.first?.more == .showLess)
    model.toggleAll(of: .saved)
    #expect(model.sections == browsing)
  }

  @Test func sendingAGifLeavesItWhereItIs() async throws {
    turnOffKlipy()
    let store = try await makeStore(saved: [1, 2, 3])
    let model = picker(store)
    store.noteSent(gif(3))
    // One that wasn't there has no place to keep. It also shows that the picker has heard of both.
    store.noteSent(gif(9))
    try await settled(model) { model.sections.first?.gifs.count == 4 }
    #expect(ids(model).first == [9, 1, 2, 3])
    #expect(ids(picker(store)).first == [9, 3, 1, 2])
  }

  @Test func newlySignedAddressesChangeNothing() async throws {
    turnOffKlipy()
    let store = try await makeStore()
    let model = picker(store)
    let before = model.sections
    var isRebuilt = false
    let watching = model.$sections.dropFirst().sink { _ in isRebuilt = true }
    await server.set { state in
      state.saved.hash = 2
      for index in state.saved.gifs.indices { state.saved.gifs[index].video.cdnURL = "https://example.com/new" }
    }
    store.refresh()
    try await settled(model) { store.saved.first?.video.hasCdnURL == true }
    try await Task.sleep(for: .milliseconds(50))
    #expect(!isRebuilt)
    #expect(model.sections == before)
    watching.cancel()

    // Other words are a change: staff edit them from the picker.
    var edited = gif(1)
    edited.keywords = ["wave"]
    #expect(PickableGif.inline(gif(1)) != .inline(edited))
  }

  @Test func onlyMoreAtTheEndIsAnAddition() {
    func sections(_ library: [Int64], more: GifPickerSection.More? = nil) -> [GifPickerSection] {
      [.init(kind: .saved, gifs: [.inline(gif(1))]), .init(kind: .library, gifs: library.map { .inline(gif($0)) }, more: more)]
    }
    let before = sections([11, 12])
    #expect(sections([11, 12, 13, 14]).gifs(addedTo: before) == [IndexPath(item: 2, section: 1), IndexPath(item: 3, section: 1)])
    #expect(before.gifs(addedTo: before) == nil)
    #expect(sections([11]).gifs(addedTo: before) == nil)
    #expect(sections([13, 11, 12]).gifs(addedTo: before) == nil)
    #expect(sections([11, 12, 13], more: .showAll).gifs(addedTo: before) == nil)
    #expect(Array(sections([11, 12, 13]).dropFirst()).gifs(addedTo: before) == nil)
    #expect(before.gifs(addedTo: []) == nil)
  }

  // MARK: Searching

  @Test func searchingAsksBothAndHidesTheUsersOwn() async throws {
    await server.set { $0.pages["cat@0"] = page([12]) }
    KlipyStub.set(key) { $0.pages["cat@1"] = .init(ids: [21, 22]) }
    let model = try await picker(makeStore())
    model.query = " cat "
    try await settled(model) { ids(model) == [[12], [21, 22]] }
    #expect(model.sections.map(\.kind) == [.library, .klipy])
    #expect(await server.state.searches.filter { $0 != "@0" } == ["cat@0"])
    #expect(KlipyStub.requests(key).filter { $0 != "@1" } == ["cat@1"])
  }

  @Test func resultsStayUntilTheNextOnesCome() async throws {
    turnOffKlipy()
    await server.set {
      $0.pages["cat@0"] = page([12])
      $0.pages["dog@0"] = page([13])
    }
    let model = try await picker(makeStore())
    model.query = "cat"
    try await settled(model) { ids(model) == [[12]] }

    await server.set { $0.isHeld = true }
    model.query = "dog"
    for _ in 0 ..< 400 {
      if await server.state.searches.contains("dog@0") { break }
      try await Task.sleep(for: .milliseconds(10))
    }
    #expect(await server.state.searches.contains("dog@0"))
    #expect(model.isLoading)
    #expect(ids(model) == [[12]])
    // Return must not send one of these for "dog".
    #expect(model.shownWords == "cat")
    await server.set { $0.isHeld = false }
    try await settled(model) { ids(model) == [[13]] }
    #expect(model.shownWords == "dog")

    // What there is to browse is already here.
    model.query = ""
    #expect(model.shownWords.isEmpty)
    #expect(ids(model) == [[1, 2], [11, 12]])
    #expect(!model.isLoading)
  }

  @Test func inlinesResultsShowWhenKlipyFails() async throws {
    await server.set { $0.pages["cat@0"] = page([12]) }
    KlipyStub.set(key) { $0.status = 429 }
    let model = try await picker(makeStore())
    model.query = "cat"
    try await settled(model) { model.klipyFailure != nil }
    #expect(model.klipyFailure == .busy)
    #expect(ids(model) == [[12]])
  }

  @Test func tryingAgainAsksKlipyAgain() async throws {
    await server.set { $0.pages["cat@0"] = page([12]) }
    KlipyStub.set(key) {
      $0.status = 429
      $0.pages["cat@1"] = .init(ids: [21])
    }
    let model = try await picker(makeStore())
    model.query = "cat"
    try await settled(model) { model.klipyFailure != nil }

    KlipyStub.set(key) { $0.status = 200 }
    model.tryAgain()
    try await settled(model) { ids(model) == [[12], [21]] }
    #expect(model.klipyFailure == nil)
  }

  @Test func aFailedInlineSearchIsNotNoResults() async throws {
    turnOffKlipy()
    await server.set {
      $0.pages["cat@0"] = page([12])
      $0.isDown = true
    }
    let model = try await picker(makeStore())
    model.query = "cat"
    try await settled(model) { model.canTryAgain }
    #expect(model.sections.isEmpty)

    await server.set { $0.isDown = false }
    model.tryAgain()
    try await settled(model) { ids(model) == [[12]] }
    #expect(!model.canTryAgain)
  }

  @Test func klipyIsOfferedAndItsFailuresAreSaid() async throws {
    turnOffKlipy()
    let model = try await picker(makeStore())
    #expect(model.note == .offersKlipy)
    model.turnOnKlipy()
    try await settled(model) { model.sections.count == 3 }
    #expect(model.note == nil)
    await server.set { $0.pages["cat@0"] = page([12]) }
    KlipyStub.set(key) { $0.status = 429 }
    model.query = "cat"
    try await settled(model) { ids(model) == [[12]] && model.klipyFailure != nil }
    #expect(model.note != nil)
    // With nothing else to show, it stands in place of the GIFs.
    model.query = "nothing"
    try await settled(model) { model.sections.isEmpty && model.klipyFailure != nil }
    #expect(model.note == nil)
    #expect(model.canTryAgain)

    // Turning it off and on again asks again.
    turnOffKlipy()
    try await settled(model) { model.klipy == .off }
    #expect(model.klipyFailure == nil)
    KlipyStub.set(key) {
      $0.status = 200
      $0.pages["nothing@1"] = .init(ids: [31])
    }
    model.turnOnKlipy()
    try await settled(model) { ids(model) == [[31]] }
  }

  // MARK: More of the last section

  @Test func klipyGoesOnToItsEnd() async throws {
    // Inline has more too, but its section isn't the last.
    await server.set { $0.pages["cat@0"] = page([12], next: "1") }
    KlipyStub.set(key) {
      $0.pages["cat@1"] = .init(ids: [21, 22], hasNext: true)
      $0.pages["cat@2"] = .init(ids: [22, 23])
    }
    let model = try await picker(makeStore())
    model.query = "cat"
    try await settled(model) { ids(model) == [[12], [21, 22]] }
    model.loadMore()
    try await settled(model) { ids(model) == [[12], [21, 22, 23]] }
    model.loadMore()
    try await Task.sleep(for: .milliseconds(50))
    #expect(KlipyStub.requests(key).filter { $0 != "@1" } == ["cat@1", "cat@2"])
    #expect(await !server.state.searches.contains("cat@1"))
  }

  @Test func theLibraryGoesOnToItsEnd() async throws {
    turnOffKlipy()
    await server.set { $0.pages["@2"] = page([12, 13]) }
    let model = try await picker(makeStore(saved: [1], library: page([11, 12], next: "2")))
    model.loadMore()
    try await settled(model) { ids(model) == [[1], [11, 12, 13]] }
    model.loadMore()
    try await Task.sleep(for: .milliseconds(50))
    #expect(await server.state.searches.filter { $0 != "@0" } == ["@2"])
  }

  @Test func aNewFirstPageStartsTheLibraryOver() async throws {
    turnOffKlipy()
    let store = try await makeStore(saved: [1], library: page([11, 12], next: "2"))
    await server.set { $0.pages["@2"] = page([13]); $0.held = ["@2"] }
    let model = try await picker(store)
    model.loadMore()
    // One is published meanwhile, so 12 is on the second page now.
    await server.set { $0.pages["@0"] = page([10, 11], next: "1"); $0.pages["@1"] = page([12, 13]) }
    store.refresh()
    try await settled(model) { ids(model) == [[1], [10, 11]] }
    model.loadMore()
    try await settled(model) { ids(model) == [[1], [10, 11, 12, 13]] }
    // The page after the old one comes too late.
    await server.set { $0.held = [] }
    try await Task.sleep(for: .milliseconds(50))
    #expect(ids(model) == [[1], [10, 11, 12, 13]])

    // One is taken out, with more than the first page up.
    await server.set { $0.pages["@0"] = page([11, 12], next: "2") }
    store.refresh()
    try await settled(model) { ids(model) == [[1], [11, 12]] }
  }
}

private func gif(_ id: Int64) -> Gif {
  .with {
    $0.id = id
    $0.video = .with {
      $0.id = id + 1000
      $0.w = 200
      $0.h = 100
    }
  }
}

private func page(_ ids: [Int64], next: String? = nil) -> SearchGifsResult {
  .with {
    $0.gifs = ids.map(gif)
    if let next { $0.nextCursor = next }
  }
}

/// A server with one user's GIFs and the Inline library.
private actor GifServer: InlineRPCRealtime {
  struct State {
    var saved = SavedGifs()
    var config = GetGifSearchConfigResult()
    /// By `words@cursor`, with 0 for the first page.
    var pages: [String: SearchGifsResult] = [:]
    var searches: [String] = []
    var isHeld = false
    /// The searches that wait, by `words@cursor`.
    var held: Set<String> = []
    var isDown = false
  }

  private(set) var state = State()

  func set(_ change: @Sendable (inout State) -> Void) { change(&state) }

  func callRpcDirect(
    method _: InlineProtocol.Method, input: RpcCall.OneOf_Input?, timeout _: Duration?, accountToken _: AuthAccountMutationToken?
  ) async throws -> InlineProtocol.RpcResult.OneOf_Result? {
    switch input {
    case let .getSavedGifs(input)?:
      return .getSavedGifs(.with { if input.hash != state.saved.hash { $0.saved = state.saved } })
    case .getGifSearchConfig?:
      return .getGifSearchConfig(state.config)
    case let .searchGifs(input)?:
      let name = "\(input.query)@\(input.hasCursor ? input.cursor : "0")"
      state.searches.append(name)
      while state.isHeld || state.held.contains(name) { try await Task.sleep(for: .milliseconds(5)) }
      if state.isDown, !input.query.isEmpty { throw URLError(.notConnectedToInternet) }
      return .searchGifs(state.pages[name] ?? .init())
    default:
      return nil
    }
  }

  func applyUpdatesAndWait(_: [InlineProtocol.Update], accountToken _: AuthAccountMutationToken) async throws {}
}

/// KLIPY, with its own answers for each key.
private final class KlipyStub: URLProtocol, @unchecked Sendable {
  struct Page {
    var ids: [Int64]
    var hasNext = false
  }

  struct State {
    var status = 200
    /// By `words@page`.
    var pages = ["@1": Page(ids: KlipyStub.popular)]
    var requests: [String] = []
  }

  static let popular: [Int64] = Array(901 ... 914)

  static let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [KlipyStub.self]
    return URLSession(configuration: configuration)
  }()

  private static let states = Mutex<[String: State]>([:])

  static func set(_ key: String, _ change: @Sendable (inout State) -> Void) {
    states.withLock { change(&$0[key, default: State()]) }
  }

  static func requests(_ key: String) -> [String] { states.withLock { $0[key]?.requests ?? [] } }

  override static func canInit(with _: URLRequest) -> Bool { true }
  override static func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    // https://api.klipy.com/api/v1/<key>/gifs/search?page=1&q=cat
    guard let url = request.url, url.pathComponents.count > 3 else { return }
    let key = url.pathComponents[3]
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func value(_ name: String) -> String { query.first { $0.name == name }?.value ?? "" }
    let name = "\(value("q"))@\(value("page"))"
    let (status, page) = Self.states.withLock { states in
      states[key, default: State()].requests.append(name)
      let state = states[key, default: State()]
      return (state.status, state.pages[name] ?? Page(ids: []))
    }
    guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil) else { return }
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Self.body(page))
    client?.urlProtocolDidFinishLoading(self)
  }

  private static func body(_ page: Page) -> Data {
    let gifs = page.ids.map { id in
      """
      {"id": \(id), "slug": "gif-\(id)", "title": "GIF \(id)", "type": "gif", "file": {"md": {"mp4": \
      {"url": "https://static.klipy.com/\(id).mp4", "width": 200, "height": 100}}}}
      """
    }
    return Data(#"{"result": true, "data": {"data": [\#(gifs.joined(separator: ","))], "has_next": \#(page.hasNext)}}"#.utf8)
  }
}
