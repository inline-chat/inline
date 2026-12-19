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

  @Test func showsTheClockThenTheCheckThenNothing() async throws {
    let view = makeView()
    #expect(view.isHidden)

    view.setState(.sending)
    #expect(!view.isHidden)
    #expect(view.clock.isShown)
    #expect(view.checkHolder.isHidden)

    view.setState(.confirming)
    #expect(!view.clock.isShown)
    #expect(!view.checkHolder.isHidden)
    #expect(view.checkHolder.animation(forKey: "fade") != nil)

    view.setState(.hidden)
    #expect(view.isHidden)
    #expect(view.clock.isHidden)
    #expect(view.checkHolder.animation(forKey: "fade") == nil)
  }

  @Test func aRowReusedMidCheckStartsItsOwnClockClean() {
    let view = makeView()
    view.setState(.sending)
    view.setState(.confirming)
    view.setState(.sending)
    #expect(view.clock.isShown)
    #expect(!view.clock.isHidden)
    #expect(view.checkHolder.isHidden)
    #expect(view.check.animation(forKey: "draw") == nil)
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

  /// The alpha belongs to the whole clock: translucent strokes would darken where the hands meet.
  @Test func strokesAreOpaque() {
    let view = makeView()
    view.setState(.sending)
    for shape in [view.clock.face, view.clock.hourHand, view.clock.minuteHand, view.check] {
      #expect(shape.strokeColor?.alpha == 1)
    }
    #expect(view.clock.opacity < 1)
  }
}
#endif
