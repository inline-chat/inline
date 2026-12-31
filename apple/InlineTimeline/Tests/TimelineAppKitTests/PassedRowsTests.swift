#if os(macOS)
import AppKit
import Testing
@testable import TimelineAppKit
import TimelineCore

/// Rows still being passed by a running jump when a change without its own motion lands, on a list in a window that
/// is never shown (animated changes need a window; nothing takes focus).
@MainActor
@Suite("Passed rows")
struct PassedRowsTests {
  func makeList() -> (TimelineListView<Int>, NSWindow) {
    let list = TimelineListView<Int>(rows: TimelineRows(height: { _, _ in 50 }, make: { _, _ in NSView() }))
    list.reducesMotion = false
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 400, height: 600), styleMask: .borderless, backing: .buffered,
      defer: true
    )
    window.contentView = list
    list.frame = NSRect(x: 0, y: 0, width: 400, height: 600)
    list.layoutSubtreeIfNeeded()
    list.apply(TimelineTransaction(rows: Array(0 ..< 600), coverage: TimelineCoverage(), scroll: .latest))
    return (list, window)
  }

  /// The top of the highest row in the content, one leaving included.
  func highest(_ list: TimelineListView<Int>) -> CGFloat {
    (list.slots.values.map(\.y) + list.lingering.values.map(\.slot.y)).min() ?? .infinity
  }

  @Test("A page landing during \"go to latest\" keeps the rows the screen still shows", arguments: [5, 11, 20])
  func pageDuringJump(size: Int) async throws {
    let (list, window) = makeList()
    defer { window.contentView = nil }
    list.apply(TimelineTransaction(scroll: .to(560, .top(0)), timing: .none))
    let shown = list.diagnostics.scrollPosition
    list.apply(TimelineTransaction(scroll: .latest, timing: .standard))
    list.apply(TimelineTransaction(rows: Array(0 ..< 600 + size)))
    // The jump has only started, so the screen is still at the row it left.
    #expect(highest(list) <= shown + 0.5)
    // Over: the passed rows are gone.
    for _ in 0 ..< 50 where !list.lingering.isEmpty { try await Task.sleep(for: .milliseconds(100)) }
    #expect(list.lingering.isEmpty)
  }
}
#endif
