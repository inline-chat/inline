@testable import InlineIOS
import InlineKit
import InlineUI
import Testing
import UIKit

@MainActor
@Suite struct MessageDeliveryStatusTests {
  @Test func aConfirmationInFlightStartsDrawingOnLanding() throws {
    let view = MessageDeliveryStatusView()
    view.configure(.sending, sameMessage: false)
    let glyph = try #require(view.glyph)
    #expect(view.withoutStatus { view.isHidden })
    #expect(!view.isHidden)

    view.isInFlight = true
    view.configure(.sent, sameMessage: true)
    #expect(view.isHidden)
    #expect(glyph.layer.isHidden)
    #expect(glyph.layer.animationKeys() == nil)
    view.isInFlight = false
    #expect(!view.isHidden)
    #expect(glyph.layer.path != nil)
    #expect(glyph.layer.sublayers?.first == nil)
    let draw = glyph.layer.animation(forKey: "draw")
    #expect((draw != nil) == !UIAccessibility.isReduceMotionEnabled)

    // A timeline refresh immediately after landing must not replay the check.
    view.configure(.sent, sameMessage: true)
    view.isInFlight = false
    #expect(glyph.layer.animation(forKey: "draw")?.beginTime == draw?.beginTime)
  }

  @Test func landingWhilePendingShowsAClockAndFailureCancelsIt() throws {
    let view = MessageDeliveryStatusView()
    view.isInFlight = true
    view.configure(.sending, sameMessage: false)
    view.isInFlight = false
    let glyph = try #require(view.glyph)
    #expect(glyph.layer.sublayers?.first != nil)
    #expect(glyph.layer.path == nil)
    view.configure(.failed, sameMessage: true)
    #expect(view.image != nil)
    #expect(glyph.layer.isHidden)
    #expect(glyph.layer.sublayers?.first == nil)
    view.configure(.sending, sameMessage: true)
    #expect(view.image == nil)
    #expect(!glyph.layer.isHidden)
    #expect(glyph.layer.sublayers?.first != nil)
  }

  @Test func reuseDropsAHeldCheckAndShowsHistoryWithoutAnimation() throws {
    let view = MessageDeliveryStatusView()
    view.configure(.sending, sameMessage: false)
    view.isInFlight = true
    view.configure(.sent, sameMessage: true)
    view.prepareForReuse()
    #expect(!view.isInFlight)
    #expect(view.isHidden)
    view.configure(.sent, sameMessage: false)
    let glyph = try #require(view.glyph)
    #expect(!view.isHidden)
    #expect(glyph.layer.path != nil)
    #expect(glyph.layer.animationKeys() == nil)
    view.configure(nil, sameMessage: false)
    #expect(view.isHidden)
    #expect(glyph.layer.isHidden)
  }
}
