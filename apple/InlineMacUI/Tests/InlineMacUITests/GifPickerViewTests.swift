import AppKit
import InlineProtocol
import Testing

@testable import Auth
@testable import InlineKit
@testable import InlineMacUI
@testable import InlineUI

@Suite("GIF picker view")
@MainActor
struct GifPickerViewTests {
  private let server = LibraryServer()

  /// A picker in a window that is never on screen, over a library that searches its server.
  @MainActor
  private final class Picker {
    let model: GifPickerModel
    let view: GifPickerView
    let window: NSWindow
    var sent: [PickableGif.ID] = []

    init(_ model: GifPickerModel) {
      self.model = model
      view = GifPickerView(model: model)
      window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 380, height: 420), styleMask: .borderless, backing: .buffered, defer: true)
      window.contentView = view
      window.layoutIfNeeded()
      view.onSelect = { [weak self] in self?.sent.append($0.id) }
    }

    func type(_ words: String) throws {
      let field = try #require(view.subviews.compactMap { $0 as? NSSearchField }.first)
      field.stringValue = words
      view.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
    }

    func press(_ command: Selector) { _ = view.control(NSControl(), textView: NSTextView(), doCommandBy: command) }

    var collection: NSCollectionView? {
      view.subviews.compactMap { ($0 as? NSScrollView)?.documentView as? NSCollectionView }.first
    }

    /// Waits for the model, and one more turn for the view that follows it.
    func settled(_ condition: () -> Bool) async throws {
      for _ in 0 ..< 400 {
        if condition() {
          try await Task.sleep(for: .milliseconds(30))
          window.layoutIfNeeded()
          return
        }
        try await Task.sleep(for: .milliseconds(10))
      }
      Issue.record("The picker never got there: \(model.sections.map(\.gifs.count))")
    }
  }

  private func makePicker() throws -> Picker {
    let initial = AuthSnapshot(status: .authenticated(AuthCredentials(userId: 42, token: "42:token")), didHydrate: true)
    let cache = AuthSnapshotCache(initial: initial)
    let auth = AuthHandle(cache: cache, store: AuthStore(
      cache: cache, mocked: true, namespace: UUID().uuidString, readSnapshot: { @Sendable _, _, _ in initial }
    ))
    let server = server
    let store = GifStore(database: .empty(), auth: auth, realtime: { server })
    let defaults = try #require(UserDefaults(suiteName: "test.\(UUID().uuidString)"))
    return Picker(GifPickerModel(store: store, defaults: defaults, makeKlipy: { Klipy(key: $0) }))
  }

  @Test func theMarkedGifStaysMarkedAsMoreCome() async throws {
    let picker = try makePicker()
    try picker.type("cat")
    try await picker.settled { picker.model.shownWords == "cat" }
    #expect(picker.collection?.numberOfItems(inSection: 0) == 30)

    picker.press(#selector(NSResponder.moveDown(_:)))
    picker.press(#selector(NSResponder.insertNewline(_:)))
    let marked = try #require(picker.sent.first)
    #expect(marked != .inline(100))
    for _ in 0 ..< 40 { picker.press(#selector(NSResponder.moveDown(_:))) }
    picker.press(#selector(NSResponder.insertNewline(_:)))
    let far = try #require(picker.sent.last)
    #expect(far != marked)

    // Coming near the end asks for the next page, which goes after the ones there.
    try await picker.settled { picker.model.sections.first?.gifs.count == 60 }
    #expect(picker.collection?.numberOfItems(inSection: 0) == 60)
    #expect(try #require(picker.collection).visibleRect.minY > 0)
    picker.press(#selector(NSResponder.insertNewline(_:)))
    #expect(picker.sent.last == far)
  }

  @Test func returnWaitsForTheGifsOfTheWordsTyped() async throws {
    let picker = try makePicker()
    try picker.type("cat")
    try await picker.settled { picker.model.shownWords == "cat" }

    await server.hold(true)
    try picker.type("dog")
    picker.press(#selector(NSResponder.insertNewline(_:)))
    #expect(picker.sent.isEmpty)
    await server.hold(false)
    try await picker.settled { picker.model.shownWords == "dog" }
    picker.press(#selector(NSResponder.insertNewline(_:)))
    #expect(picker.sent == [.inline(500)])

    // Nothing is marked among the GIFs to browse, so Return has nothing to send.
    try picker.type("")
    try await picker.settled { picker.model.shownWords.isEmpty }
    #expect(picker.collection?.numberOfItems(inSection: 0) == 2)
    picker.press(#selector(NSResponder.insertNewline(_:)))
    #expect(picker.sent == [.inline(500)])
  }
}

/// Finds 60 GIFs for "cat", in two pages, and one for "dog", which is also one of the two to browse.
private actor LibraryServer: InlineRPCRealtime {
  private var isHeld = false

  func hold(_ isHeld: Bool) { self.isHeld = isHeld }

  private static func gifs(_ ids: Range<Int64>) -> [Gif] {
    ids.map { id in
      .with {
        $0.id = id
        $0.title = "GIF \(id)"
        $0.video = .with { $0.id = id; $0.w = 200; $0.h = 150 }
      }
    }
  }

  func callRpcDirect(
    method _: InlineProtocol.Method, input: RpcCall.OneOf_Input?, timeout _: Duration?, accountToken _: AuthAccountMutationToken?
  ) async throws -> InlineProtocol.RpcResult.OneOf_Result? {
    switch input {
    case .getSavedGifs?: return .getSavedGifs(.init())
    case .getGifSearchConfig?: return .getGifSearchConfig(.init())
    case let .searchGifs(input)?:
      while isHeld { try await Task.sleep(for: .milliseconds(5)) }
      return .searchGifs(.with {
        switch (input.query, input.cursor) {
        case ("cat", ""):
          $0.gifs = Self.gifs(100 ..< 130)
          $0.nextCursor = "30"
        case ("cat", _): $0.gifs = Self.gifs(130 ..< 160)
        case ("dog", _): $0.gifs = Self.gifs(500 ..< 501)
        case ("", ""): $0.gifs = Self.gifs(499 ..< 501)
        default: break
        }
      })
    default: return nil
    }
  }

  func applyUpdatesAndWait(_: [InlineProtocol.Update], accountToken _: AuthAccountMutationToken) async throws {}
}
