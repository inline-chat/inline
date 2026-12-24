#if os(macOS)
import AppKit
import Testing
@testable import TimelineAppKit
import TimelineCore

/// A chat opened at its unread line keeps the line where it opened until something scrolls.
@MainActor
@Suite("Held place")
struct HeldPlaceTests {
  final class Heights {
    var changed: [Int: CGFloat] = [:]
  }

  /// 60 rows of 50 pt in a 600 pt view, opened with row 20 at 8 pt below the top.
  func makeList(rows count: Int = 60, holds: Bool = true) -> (TimelineListView<Int>, Heights) {
    let heights = Heights()
    let list = TimelineListView<Int>(rows: TimelineRows(
      height: { id, _ in heights.changed[id] ?? 50 },
      make: { _, _ in NSView() }
    ))
    list.frame = NSRect(x: 0, y: 0, width: 400, height: 600)
    list.layoutSubtreeIfNeeded()
    list.apply(TimelineTransaction(
      rows: Array(0 ..< count), coverage: TimelineCoverage(), scroll: .to(20, .top(8)), bottomInset: 50, holds: holds
    ))
    return (list, heights)
  }

  func top(_ list: TimelineListView<Int>, _ row: Int = 20) -> CGFloat? {
    list.frame(for: row).map { $0.minY - list.timelineLayout.viewport.usableTop }
  }

  @Test("Without a hold, the composer growing moves the row")
  func movesWithoutHold() {
    let (list, _) = makeList(holds: false)
    list.setInsets(bottom: 78)
    #expect(top(list) == -20)
  }

  @Test("Insets, the view's size and a growing row leave the held row in place")
  func holdsThroughChanges() {
    let (list, heights) = makeList()
    list.setInsets(bottom: 78)
    #expect(top(list) == 8)
    list.setInsets(top: 66)
    #expect(top(list) == 8)
    list.frame = NSRect(x: 0, y: 0, width: 380, height: 540)
    list.layoutSubtreeIfNeeded()
    #expect(top(list) == 8)
    heights.changed[22] = 300
    list.apply(TimelineTransaction(rows: Array(0 ..< 60), changed: [22]))
    #expect(top(list) == 8)
  }

  @Test("A scroll lets go: the lowest row being read is kept again")
  func scrollReleases() throws {
    let (list, _) = makeList()
    list.scrollPageDown(nil)
    let before = try #require(top(list, 30))
    list.setInsets(bottom: 78)
    #expect(top(list, 30) == before - 28)
  }

  @Test("A jump and a release let go")
  func jumpReleases() {
    let (list, _) = makeList()
    list.apply(TimelineTransaction(scroll: .to(30, .top(0))))
    list.setInsets(bottom: 78)
    #expect(top(list, 30) == -28)
    let (other, _) = makeList()
    other.releaseHeldPlace()
    other.setInsets(bottom: 78)
    #expect(top(other) == -20)
  }

  @Test("With the newest row on screen, an arrival is followed")
  func followsArrivalsAtTheEnd() {
    // Four rows after the held one: too few to bring it to the top, so the list rests on the newest.
    let (list, _) = makeList(rows: 25)
    #expect(list.timelineLayout.isAtBottom)
    list.setInsets(bottom: 78)
    #expect(list.timelineLayout.isAtBottom)
    for count in 26 ... 40 { list.apply(TimelineTransaction(rows: Array(0 ..< count))) }
    #expect(list.timelineLayout.isAtBottom)
    list.setInsets(bottom: 50)
    #expect(list.timelineLayout.isAtBottom)
  }

  /// 30 rows, the held one tenth from the end: 500 pt in the 550 pt above the composer.
  @Test("Resting on the newest row, a taller composer or a smaller view keeps it whole",
        arguments: [CGFloat(50), 120], [CGSize(width: 400, height: 600), CGSize(width: 380, height: 540)])
  func newestStaysWhole(inset: CGFloat, size: CGSize) {
    let (list, heights) = makeList(rows: 30)
    #expect(list.timelineLayout.isAtBottom)
    list.frame = NSRect(origin: .zero, size: size)
    list.layoutSubtreeIfNeeded()
    list.setInsets(bottom: inset)
    #expect(list.timelineLayout.isAtBottom)
    // A streaming answer is still followed.
    heights.changed[29] = 200
    list.apply(TimelineTransaction(rows: Array(0 ..< 30), changed: [29]))
    #expect(list.timelineLayout.isAtBottom)
  }

  @Test("An older page above changes nothing, and removing the held row lets go")
  func olderPageAndRemoval() {
    let (list, _) = makeList()
    list.apply(TimelineTransaction(rows: Array(-20 ..< 60)))
    list.setInsets(top: 66, bottom: 78)
    #expect(top(list) == 8)
    list.apply(TimelineTransaction(rows: Array(-20 ..< 60).filter { $0 != 20 }))
    #expect(list.heldPlace == nil)
  }

  @Test("A hold asked for before the first layout is kept after it")
  func beforeFirstLayout() {
    let list = TimelineListView<Int>(rows: TimelineRows(height: { _, _ in 50 }, make: { _, _ in NSView() }))
    list.apply(TimelineTransaction(
      rows: Array(0 ..< 60), coverage: TimelineCoverage(), scroll: .to(20, .top(8)), bottomInset: 50, holds: true
    ))
    list.frame = NSRect(x: 0, y: 0, width: 400, height: 600)
    list.layoutSubtreeIfNeeded()
    list.setInsets(top: 66, bottom: 78)
    #expect(top(list) == 8)
  }
}
#endif
