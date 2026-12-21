#if os(macOS)
import AppKit
@testable import InlineMacUI
import Testing

@MainActor
@Suite struct MinimalSendStatusTests {
  private func makeView() -> MinimalSendStatusView {
    let side = MinimalSendStatusView.side
    let view = MinimalSendStatusView(frame: NSRect(x: 0, y: 0, width: side, height: side))
    view.layout()
    return view
  }

  @Test func showsTheClockThenTheCheckThenNothing() {
    let view = makeView()
    #expect(view.isHidden)

    view.setState(.sending)
    #expect(!view.isHidden)
    #expect(view.glyph.layer.sublayers?.count == 1)
    #expect(view.glyph.layer.path == nil)

    view.setState(.confirming)
    #expect(view.glyph.layer.path != nil)
    #expect(view.glyph.layer.animation(forKey: "fade") != nil)

    view.setState(.hidden)
    #expect(view.isHidden)
    #expect(view.glyph.layer.isHidden)
    #expect(view.glyph.layer.animationKeys() == nil)
  }

  @Test func aRowReusedMidCheckStartsItsOwnClockClean() {
    let view = makeView()
    view.setState(.sending)
    view.setState(.confirming)
    view.setState(.sending)
    #expect(!view.glyph.layer.isHidden)
    #expect(view.glyph.layer.sublayers?.count == 1)
    #expect(view.glyph.layer.path == nil)
    #expect(view.glyph.layer.animationKeys() == nil)
  }

  /// The status can sit over the corner of a photo or file; clicks there must reach it.
  @Test func letsClicksThroughToTheContentBeneath() {
    let view = makeView()
    view.setState(.sending)
    #expect(view.hitTest(NSPoint(x: MinimalSendStatusView.side / 2, y: MinimalSendStatusView.side / 2)) == nil)
  }

  @Test func hoverHidesWithoutLosingTheState() {
    let view = makeView()
    view.setState(.sending)
    view.isSuppressed = true
    #expect(view.isHidden)
    view.setState(.confirming)
    #expect(view.isHidden)
    view.isSuppressed = false
    #expect(!view.isHidden)
    #expect(view.state == .confirming)
  }

  @Test func updatingTheSamePendingRowDoesNotRestartItsClock() throws {
    let view = makeView()
    view.setState(.sending)
    let clock = try #require(view.glyph.layer.sublayers?.first)
    view.setState(.sending)
    #expect(view.glyph.layer.sublayers?.first === clock)
    #expect(view.glyph.layer.opacity < 1)
  }
}
#endif
