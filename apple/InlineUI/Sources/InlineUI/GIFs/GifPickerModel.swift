import Combine
import Foundation
import InlineKit
import InlineProtocol

/// A GIF someone can pick.
public enum PickableGif: Hashable, Identifiable, Sendable {
  /// The user's own, or from the Inline library.
  case inline(Gif)
  case klipy(KlipyGif)

  public enum ID: Hashable, Sendable { case inline(Int64), klipy(Int64) }

  public var id: ID {
    switch self {
    case let .inline(gif): .inline(gif.id)
    case let .klipy(gif): .klipy(gif.id)
    }
  }

  public var title: String {
    switch self {
    case let .inline(gif): gif.title
    case let .klipy(gif): gif.video.title
    }
  }

  /// What a message sends: one of these two.
  public var stored: Gif? { if case let .inline(gif) = self { gif } else { nil } }
  public var remoteVideo: RemoteVideo? { if case let .klipy(gif) = self { gif.video } else { nil } }

  /// For VoiceOver.
  public var spokenName: String { title.isEmpty ? String(localized: "GIF") : String(localized: "GIF, \(title)") }

  /// Inline's are the same with other addresses: those are signed anew each time, and nothing is loaded by them.
  private struct Facts: Hashable {
    var id: ID
    var title: String
    var keywords: [String] = []
    var width: Int32
    var height: Int32
    var klipy: KlipyGif?
  }

  private var facts: Facts {
    switch self {
    case let .inline(gif):
      Facts(id: id, title: gif.title, keywords: gif.keywords, width: gif.video.w, height: gif.video.h)
    case let .klipy(gif): Facts(id: id, title: gif.video.title, width: gif.video.w, height: gif.video.h, klipy: gif)
    }
  }

  public static func == (one: Self, other: Self) -> Bool { one.facts == other.facts }
  public func hash(into hasher: inout Hasher) { hasher.combine(id) }

  /// Its width over its height.
  public var shape: CGFloat {
    let size: (Int32, Int32) = switch self {
    case let .inline(gif): (gif.video.w, gif.video.h)
    case let .klipy(gif): (gif.video.w, gif.video.h)
    }
    return size.0 > 0 && size.1 > 0 ? CGFloat(size.0) / CGFloat(size.1) : 1
  }
}

public struct GifPickerSection: Equatable, Sendable {
  public enum Kind: Sendable { case saved, library, klipy }
  /// What the button in its header does.
  public enum More: Sendable {
    case showAll, showLess

    public var title: String {
      switch self {
      case .showAll: String(localized: "Show All")
      case .showLess: String(localized: "Show Less")
      }
    }
  }

  public var kind: Kind
  public var gifs: [PickableGif]
  public var more: More?

  public var title: String {
    switch kind {
    case .saved: String(localized: "My GIFs")
    case .library: String(localized: "Inline GIFs")
    case .klipy: "KLIPY"
    }
  }
}

public extension [GifPickerSection] {
  /// The GIFs these have at the end of the last section, when `before` has all the others.
  func gifs(addedTo before: Self) -> [IndexPath]? {
    guard let last, let shorter = before.last, count == before.count, dropLast() == before.dropLast(),
          last.kind == shorter.kind, last.more == shorter.more,
          last.gifs.count > shorter.gifs.count, last.gifs.starts(with: shorter.gifs)
    else { return nil }
    return (shorter.gifs.count ..< last.gifs.count).map { IndexPath(item: $0, section: count - 1) }
  }
}

/// What a GIF picker shows: the user's own GIFs, Inline's and, unless they turned it off, KLIPY's.
///
/// The last section goes on as it is scrolled. The ones before it show their first rows, and all of
/// themselves when asked.
@MainActor
public final class GifPickerModel: ObservableObject {
  public enum KlipyAccess: Sendable {
    /// Inline doesn't offer it.
    case unavailable
    case off, on
  }

  @Published public private(set) var sections: [GifPickerSection] = []
  /// The words `sections` are for. They are behind `query` until its results come.
  @Published public private(set) var shownWords = ""
  @Published public private(set) var isLoading = false
  @Published public private(set) var klipy = KlipyAccess.unavailable
  /// Why there is nothing from KLIPY.
  @Published public private(set) var klipyFailure: Klipy.Failure?
  @Published private var libraryFailed = false

  /// What GIFs are searched by. Empty shows everything there is to browse.
  public var query: String {
    get { words }
    set {
      let next = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
      guard next != words else { return }
      words = next
      expanded = nil
      load(after: next.isEmpty ? .zero : .milliseconds(250))
    }
  }

  /// KLIPY asks for these exact words where its GIFs are searched.
  public var searchPrompt: String { klipy == .on ? "Search KLIPY" : String(localized: "Search GIFs") }

  /// Something to say about KLIPY, after the GIFs.
  public enum Note: Equatable, Sendable { case offersKlipy, klipyFailed(String) }

  public var note: Note? {
    if klipy == .off { return .offersKlipy }
    // With nothing else to show, `emptyText` says it.
    return sections.isEmpty ? nil : klipyFailure.map { .klipyFailed($0.explanation) }
  }

  /// Why there are no GIFs.
  public var emptyText: String {
    if let klipyFailure { return klipyFailure.explanation }
    if libraryFailed { return String(localized: "Couldn’t load GIFs. Check your connection.") }
    return words.isEmpty ? String(localized: "GIFs you send or save show up here.") : String(localized: "No GIFs found")
  }

  /// Whether asking again may bring GIFs.
  public var canTryAgain: Bool { klipyFailure != nil || libraryFailed }

  static let shortCount = 12

  /// Results stay up until the ones for the next words arrive.
  private struct Found<Value> {
    var query: String
    var value: Value
  }

  private let store: GifStore
  private let makeKlipy: (String) -> Klipy
  private let defaults: UserDefaults
  private var words = ""
  private var library: Found<SearchGifsResult>?
  /// The store's first page, as `library` was begun from it.
  private var firstPage = SearchGifsResult()
  private var klipyPages: Found<(gifs: [KlipyGif], next: Int?)>?
  private var expanded: GifPickerSection.Kind?
  /// The order "My GIFs" was opened in. Sending one moves it only the next time.
  private var openedOrder: [Int64: Int] = [:]
  private var loading: Task<Void, Never>?
  private var loadingMore: Task<Void, Never>?
  private var observers: [AnyCancellable] = []

  /// What was popular on KLIPY when it was last asked, so opening the picker again shows it at once.
  private static var popular: (pages: (gifs: [KlipyGif], next: Int?), date: Date)?

  public convenience init() { self.init(store: .shared, defaults: .standard, makeKlipy: { Klipy(key: $0) }) }

  init(store: GifStore, defaults: UserDefaults, makeKlipy: @escaping (String) -> Klipy) {
    self.store = store
    self.defaults = defaults
    self.makeKlipy = makeKlipy
    showPopular()
    store.$saved.combineLatest(store.$library, store.$config).sink { [weak self] _ in
      // Published before the store has the values.
      DispatchQueue.main.async { MainActor.assumeIsolated { self?.storeChanged() } }
    }.store(in: &observers)
    NotificationCenter.default.publisher(for: KlipyPreferences.didChange).receive(on: DispatchQueue.main)
      .sink { [weak self] _ in MainActor.assumeIsolated { self?.storeChanged() } }
      .store(in: &observers)
    storeChanged()
    store.refresh()
  }

  isolated deinit {
    loading?.cancel()
    loadingMore?.cancel()
  }

  private var access: KlipyAccess {
    guard store.config.hasKlipyAppKey else { return .unavailable }
    return KlipyPreferences.isOn(userDefaults: defaults) ? .on : .off
  }

  private func storeChanged() {
    if store.library != firstPage {
      firstPage = store.library
      // The pages after it begin somewhere else now. They are asked for again as the end comes near.
      if library?.query == "" { library = nil }
      if words.isEmpty {
        loadingMore?.cancel()
        loadingMore = nil
      }
    }
    let before = klipy
    if klipy != access {
      klipy = access
      if klipyFailure != nil {
        klipyFailure = nil
        klipyPages = nil
      }
    }
    if openedOrder.isEmpty {
      openedOrder = Dictionary(store.saved.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
    rebuild()
    if klipy == .on, before != .on, klipyPages?.query != words { load(after: .zero) }
  }

  // MARK: What the picker does

  /// Lets this device search KLIPY and load GIFs from it.
  public func turnOnKlipy() {
    KlipyPreferences.setOn(true, userDefaults: defaults)
    storeChanged()
  }

  public func toggleAll(of kind: GifPickerSection.Kind) {
    expanded = expanded == kind ? nil : kind
    rebuild()
  }

  public func tryAgain() {
    if klipyFailure != nil { klipyPages = nil }
    if libraryFailed { library = nil }
    load(after: .zero)
  }

  /// Called as the end comes near.
  public func loadMore() {
    guard loading == nil, loadingMore == nil, let last = sections.last?.kind else { return }
    let words = words
    switch last {
    case .saved: break
    case .library:
      guard let page = shownLibrary, page.hasNextCursor else { return }
      loadingMore = Task {
        let next = try? await store.search(words, cursor: page.nextCursor)
        guard !Task.isCancelled else { return }
        loadingMore = nil
        // The store may have a new first page that `storeChanged` hasn't heard of yet.
        guard let next, var all = shownLibrary, all == page else { return }
        let known = Set(all.gifs.map(\.id))
        all.gifs += next.gifs.filter { !known.contains($0.id) }
        if next.hasNextCursor { all.nextCursor = next.nextCursor } else { all.clearNextCursor() }
        library = Found(query: words, value: all)
        rebuild()
      }
    case .klipy:
      guard let pages = klipyPages?.value, let page = pages.next else { return }
      let api = makeKlipy(store.config.klipyAppKey)
      loadingMore = Task {
        let next = try? await api.gifs(words, page: page)
        guard !Task.isCancelled else { return }
        loadingMore = nil
        guard let next else { return }
        let known = Set(pages.gifs.map(\.id))
        // A page with nothing new is the end, whatever it says.
        let new = next.gifs.filter { !known.contains($0.id) }
        keep((pages.gifs + new, next.hasMore && !new.isEmpty ? page + 1 : nil), for: words)
        rebuild()
      }
    }
  }

  /// Tells KLIPY which of its GIFs was sent. It isn't told by whom, or where to.
  public func noteSent(_ gif: PickableGif) {
    guard case let .klipy(gif) = gif, klipy == .on else { return }
    let api = makeKlipy(store.config.klipyAppKey)
    Task { [shownWords] in await api.noteSent(gif.slug, query: shownWords) }
  }

  // MARK: Loading

  private var shownLibrary: SearchGifsResult? { library?.query == words ? library?.value : words.isEmpty ? store.library : nil }

  private func load(after delay: Duration) {
    loading?.cancel()
    loadingMore?.cancel()
    loadingMore = nil
    klipyFailure = nil
    libraryFailed = false
    if words.isEmpty { showPopular() }
    let words = words
    let api = klipy == .on ? makeKlipy(store.config.klipyAppKey) : nil
    let asksKlipy = api != nil && klipyPages?.query != words
    // Inline's own first page is already here, and kept up to date by the store.
    let asksLibrary = !words.isEmpty && library?.query != words
    rebuild()
    guard asksKlipy || asksLibrary else {
      loading = nil
      isLoading = false
      return
    }
    isLoading = true
    loading = Task {
      if delay > .zero { try? await Task.sleep(for: delay) }
      guard !Task.isCancelled else { return }
      async let fromKlipy: Void = loadKlipy(words, asksKlipy ? api : nil)
      async let fromInline: Void = loadLibrary(asksLibrary ? words : nil)
      _ = await (fromKlipy, fromInline)
      guard !Task.isCancelled else { return }
      loading = nil
      isLoading = false
    }
  }

  private func loadKlipy(_ words: String, _ api: Klipy?) async {
    guard let api else { return }
    do throws(Klipy.Failure) {
      let page = try await api.gifs(words, page: 1)
      guard !Task.isCancelled else { return }
      keep((page.gifs, page.hasMore ? 2 : nil), for: words)
    } catch {
      guard !Task.isCancelled else { return }
      klipyFailure = error
      klipyPages = Found(query: words, value: ([], nil))
    }
    rebuild()
  }

  private func loadLibrary(_ words: String?) async {
    guard let words else { return }
    let page = try? await store.search(words)
    guard !Task.isCancelled else { return }
    libraryFailed = page == nil
    library = Found(query: words, value: page ?? SearchGifsResult())
    rebuild()
  }

  private func showPopular() {
    guard klipyPages?.query != "", let popular = Self.popular, popular.date.timeIntervalSinceNow > -600 else { return }
    klipyPages = Found(query: "", value: popular.pages)
  }

  private func keep(_ pages: (gifs: [KlipyGif], next: Int?), for words: String) {
    klipyPages = Found(query: words, value: pages)
    if words.isEmpty { Self.popular = (pages, Date()) }
  }

  private func rebuild() {
    let isSearching = !words.isEmpty
    // Nothing for these words yet: the last results stay rather than flash away.
    if isSearching, library?.query != words, klipy != .on || klipyPages?.query != words { return }
    var all: [GifPickerSection] = []
    if !isSearching, !store.saved.isEmpty {
      let ordered = store.saved.enumerated().sorted {
        (openedOrder[$0.element.id] ?? -1, $0.offset) < (openedOrder[$1.element.id] ?? -1, $1.offset)
      }
      all.append(.init(kind: .saved, gifs: ordered.map { .inline($0.element) }))
    }
    if let found = shownLibrary, !found.gifs.isEmpty {
      all.append(.init(kind: .library, gifs: found.gifs.map { .inline($0) }))
    }
    if klipy == .on, let pages = klipyPages, pages.query == words, !pages.value.gifs.isEmpty {
      all.append(.init(kind: .klipy, gifs: pages.value.gifs.map { .klipy($0) }))
    }

    if let expanded, var only = all.first(where: { $0.kind == expanded }) {
      only.more = .showLess
      all = [only]
    } else {
      expanded = nil
      for index in all.indices.dropLast() where all[index].gifs.count > Self.shortCount {
        all[index].gifs = Array(all[index].gifs.prefix(Self.shortCount))
        all[index].more = .showAll
      }
    }
    if all != sections { sections = all }
    if shownWords != words { shownWords = words }
  }
}

private extension Klipy.Failure {
  var explanation: String {
    switch self {
    case .offline: String(localized: "Couldn’t reach KLIPY. Check your connection.")
    case .busy: String(localized: "KLIPY is busy. Try again in a moment.")
    case .unavailable: String(localized: "KLIPY isn’t available right now.")
    }
  }
}
