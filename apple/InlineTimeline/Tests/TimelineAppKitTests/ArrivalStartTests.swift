#if os(macOS)
import AppKit
import Testing
@testable import TimelineAppKit
import TimelineCore

/// A host-given start for an arriving row (a message sent from the composer starts on its text), on a list in a
/// window that is never shown (animated changes need a window; nothing takes focus).
@MainActor
@Suite("Arrival starts")
struct ArrivalStartTests {
  func makeList(rows count: Int = 20) -> (TimelineListView<Int>, NSWindow) {
    let list = TimelineListView<Int>(rows: TimelineRows(
      height: { id, _ in id == 1000 ? 30 : 50 },
      make: { _, _ in NSView() }
    ))
    list.reducesMotion = false
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 400, height: 600), styleMask: .borderless, backing: .buffered,
      defer: true
    )
    window.contentView = list
    list.frame = NSRect(x: 0, y: 0, width: 400, height: 600)
    list.layoutSubtreeIfNeeded()
    list.apply(TimelineTransaction(rows: Array(0 ..< count), coverage: TimelineCoverage(), scroll: .latest))
    return (list, window)
  }

  func tracks(_ layer: CALayer?, _ keyPath: String) -> [CABasicAnimation] {
    guard let layer else { return [] }
    return (layer.animationKeys() ?? []).compactMap { layer.animation(forKey: $0) as? CABasicAnimation }
      .filter { $0.keyPath == keyPath }
  }

  func start(_ layer: CALayer?, _ keyPath: String) -> CGFloat {
    tracks(layer, keyPath).reduce(0) { $0 + (($1.fromValue as? NSNumber).map { CGFloat($0.doubleValue) } ?? 0) }
  }

  @Test("The newest arriving row starts where the host says, without a fade")
  func hostStart() throws {
    let (list, window) = makeList()
    _ = window
    var asked: (id: Int, frame: CGRect)?
    list.apply(TimelineTransaction(
      rows: Array(0 ..< 20) + [1000, 20], coverage: TimelineCoverage(), timing: .standard,
      arrival: { id, _, frame in
        asked = (id, frame)
        return TimelineArrivalStart(offset: CGSize(width: -40, height: 25))
      }
    ))
    let asked_ = try #require(asked)
    #expect(asked_.id == 20)
    #expect(asked_.frame == list.frame(for: 20))
    let newest = try #require(list.slots[20]?.view.layer)
    let joined = try #require(list.slots[1000]?.view.layer)
    #expect(newest.animation(forKey: "timeline.fade") == nil)
    #expect(joined.animation(forKey: "timeline.fade") != nil)
    #expect(abs(start(newest, "position.x") - -40) < 0.01)
    #expect(tracks(joined, "position.x").isEmpty)
    // On screen the newest starts 25 pt below its place (the content's own track cancels the scroll's), the row
    // arriving with it joined above it.
    let content = start(list.content.layer, "bounds.origin.y")
    #expect(abs(start(newest, "position.y") - content - 25) < 0.01)
    #expect(abs(start(joined, "position.y") - start(newest, "position.y")) < 0.01)
  }

  @Test("A sideways timing times only the horizontal part")
  func sidewaysTiming() throws {
    let (list, window) = makeList()
    _ = window
    let sideways = TimelineTiming.curve(duration: 0.2, c1x: 0, c1y: 0, c2x: 0.2, c2y: 1)
    list.apply(TimelineTransaction(
      rows: Array(0 ..< 21), coverage: TimelineCoverage(), timing: .standard,
      arrival: { _, _, _ in TimelineArrivalStart(offset: CGSize(width: 30, height: 10), sideways: sideways) }
    ))
    let newest = try #require(list.slots[20]?.view.layer)
    let x = try #require(tracks(newest, "position.x").first)
    #expect(abs(x.duration - 0.2) < 0.001)
    #expect(!(x is CASpringAnimation))
    #expect(tracks(newest, "position.y").allSatisfy { $0 is CASpringAnimation })
  }

  @Test("Without a host start, arrivals rise and fade as before")
  func defaultRise() throws {
    let (list, window) = makeList()
    _ = window
    list.apply(TimelineTransaction(rows: Array(0 ..< 21), coverage: TimelineCoverage(), timing: .standard))
    let newest = try #require(list.slots[20]?.view.layer)
    #expect(newest.animation(forKey: "timeline.fade") != nil)
    let content = start(list.content.layer, "bounds.origin.y")
    // From under the rows as they were (the scroll's 50 pt) plus the rise.
    #expect(abs(start(newest, "position.y") - content - 50 - 50 * TimelineListView<Int>.insertionRise) < 0.01)
  }

  @Test("A host that gives no start keeps the rise")
  func declinedStart() throws {
    let (list, window) = makeList()
    _ = window
    list.apply(TimelineTransaction(
      rows: Array(0 ..< 21), coverage: TimelineCoverage(), timing: .standard, arrival: { _, _, _ in nil }
    ))
    let newest = try #require(list.slots[20]?.view.layer)
    #expect(newest.animation(forKey: "timeline.fade") != nil)
    let content = start(list.content.layer, "bounds.origin.y")
    // From under the rows as they were (the scroll's 50 pt) plus the rise.
    #expect(abs(start(newest, "position.y") - content - 50 - 50 * TimelineListView<Int>.insertionRise) < 0.01)
  }
}
#endif
