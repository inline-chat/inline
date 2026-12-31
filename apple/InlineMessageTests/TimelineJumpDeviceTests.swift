import Testing
import TimelineCore
import TimelineUIKit
import UIKit

/// Rows still being passed by a running jump when a change without its own motion lands (a page or a catch-up during
/// "go to latest"): the screen never shows a strip without rows.
@MainActor
@Suite("Timeline jumps", .serialized)
struct TimelineJumpDeviceTests {
  final class Row: UIView {}

  final class FrameWatch: NSObject {
    private var link: CADisplayLink?
    private let each: () -> Void

    init(_ each: @escaping () -> Void) {
      self.each = each
      super.init()
      link = CADisplayLink(target: self, selector: #selector(tick))
      link?.add(to: .main, forMode: .common)
    }

    @objc private func tick() { each() }
    func stop() { link?.invalidate() }
  }

  /// From far away the list slides a picture of the old rows out above the new ones: where its lower edge is on
  /// screen now, 0 without one.
  private static func pictureBottom(in list: UIView) -> CGFloat {
    let pictures = list.subviews.filter { $0.bounds == list.bounds && $0.frame.minY != 0 }
    return max(0, pictures.map { ($0.layer.presentation() ?? $0.layer).frame.maxY }.max() ?? 0)
  }

  @Test("A page landing during \"go to latest\" leaves no empty strip", arguments: [5, 11, 20])
  func pageDuringJump(size: Int) async throws {
    let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let controller = UIViewController()
    window.rootViewController = controller
    window.isHidden = false
    defer { window.isHidden = true }
    let list = TimelineListView<Int>(rows: TimelineRows(height: { _, _ in 50 }, make: { _, _ in Row() }))
    list.frame = controller.view.bounds
    controller.view.addSubview(list)
    list.apply(TimelineTransaction(rows: Array(0 ..< 600), coverage: TimelineCoverage(), scroll: .latest))
    try await Task.sleep(for: .milliseconds(150))

    for distance in [15, 25, 40] {
      let newest = 600 + size
      list.apply(TimelineTransaction(rows: Array(0 ..< 600), scroll: .to(599 - distance, .top(120)), timing: .none))
      try await Task.sleep(for: .milliseconds(80))
      var strips: [CGFloat] = []
      let watch = FrameWatch {
        let shown = list.diagnostics
        strips.append(shown.placedTop - shown.presentedScrollPosition - Self.pictureBottom(in: list))
      }
      list.apply(TimelineTransaction(scroll: .latest, timing: .standard))
      try await Task.sleep(for: .milliseconds(20))
      list.apply(TimelineTransaction(rows: Array(0 ..< newest)))
      try await Task.sleep(for: .milliseconds(650))
      watch.stop()
      #expect(strips.count > 10, "too few frames to tell")
      #expect((strips.max() ?? 0) <= 0.5, "\(size) rows from \(distance) away: \(strips.max() ?? 0) pt without rows")
    }
  }
}
