#if os(macOS)
import AppKit
import Testing
@testable import TimelineAppKit
import TimelineCore

/// A change that doesn't name every row it changed: the host's `isCurrent` finds the others.
@MainActor
@Suite("Stale rows")
struct StaleRowTests {
  private final class Host {
    /// Each row's current content, and what its view last drew.
    var content: [Int: Int] = [:]
    var drawn: [Int: Int] = [:]
    var updated: [Int] = []
  }

  private func makeList(checks: Bool) -> (TimelineListView<Int>, Host) {
    let host = Host()
    let list = TimelineListView<Int>(rows: TimelineRows(
      height: { _, _ in 50 },
      make: { id, _ in
        host.drawn[id] = host.content[id, default: 0]
        return NSView()
      },
      update: { id, _, _, _ in
        host.drawn[id] = host.content[id, default: 0]
        host.updated.append(id)
      },
      isCurrent: checks ? { id, _ in host.drawn[id] == host.content[id, default: 0] } : nil
    ))
    list.frame = NSRect(x: 0, y: 0, width: 400, height: 600)
    list.layoutSubtreeIfNeeded()
    list.apply(TimelineTransaction(rows: Array(0 ..< 20), coverage: TimelineCoverage(), scroll: .latest))
    return (list, host)
  }

  @Test("A placed row with old content is redrawn, though its height is the same and nothing named it")
  func redrawsStaleRow() {
    let (list, host) = makeList(checks: true)
    host.content[18] = 1
    list.apply(TimelineTransaction(rows: Array(0 ..< 20), coverage: TimelineCoverage()))
    #expect(host.updated == [18])
    #expect(host.drawn[18] == 1)
  }

  @Test("Rows that are current, or named already, are not drawn twice")
  func leavesCurrentRows() {
    let (list, host) = makeList(checks: true)
    list.apply(TimelineTransaction(rows: Array(0 ..< 20), coverage: TimelineCoverage()))
    #expect(host.updated.isEmpty)
    host.content[18] = 1
    list.apply(TimelineTransaction(rows: Array(0 ..< 20), coverage: TimelineCoverage(), changed: [18]))
    #expect(host.updated == [18])
  }

  @Test("Without the check, only named rows are redrawn")
  func trustsTheHostWithoutIt() {
    let (list, host) = makeList(checks: false)
    host.content[18] = 1
    list.apply(TimelineTransaction(rows: Array(0 ..< 20), coverage: TimelineCoverage()))
    #expect(host.updated.isEmpty)
  }
}
#endif
