@testable import InlineUI
import QuartzCore
import Testing

@MainActor
@Suite struct SendStatusGlyphTests {
  /// Advance local Core Animation time explicitly so the tests don't race the network grace period.
  private func makeGlyph() -> SendStatusGlyph {
    let glyph = SendStatusGlyph()
    glyph.layer.speed = 0
    glyph.layer.timeOffset = 10
    glyph.layout(in: CGRect(x: 0, y: 0, width: 11, height: 11), scale: 2)
    glyph.setColor(CGColor(gray: 0.3, alpha: 0.6))
    return glyph
  }

  @Test func handsSweepContinuouslyThroughTheTurnAndTheHandoff() throws {
    let glyph = makeGlyph()
    glyph.showSending(reduceMotion: false)
    let clock = try #require(glyph.clock)
    #expect(clock.minute.affineTransform() != clock.hour.affineTransform())
    let sweep = try #require(clock.minute.animation(forKey: "sweep") as? CAKeyframeAnimation)
    let angles = try #require(sweep.values as? [Double])
    let first = try #require(angles.first)
    let last = try #require(angles.last)
    #expect(abs(last - first - 2 * .pi) < 0.0001)
    #expect(zip(angles, angles.dropFirst()).allSatisfy { $0 < $1 })
    #expect(sweep.repeatCount == .infinity)
    #expect(clock.hour.animation(forKey: "sweep")?.duration == sweep.duration * 12)
    #expect(sweep.beginTime == 10 + SendStatusGlyph.grace)

    glyph.layer.timeOffset = 11
    glyph.showSent(animated: true)
    #expect(clock.minute.animation(forKey: "sweep")?.beginTime == sweep.beginTime)
    #expect(clock.hour.animation(forKey: "retract") != nil)
    let rim = try #require(clock.face.animation(forKey: "unwind"))
    let draw = try #require(glyph.layer.animation(forKey: "draw") as? CABasicAnimation)
    #expect(draw.keyPath == "strokeEnd")
    #expect(draw.beginTime > rim.beginTime)
    #expect(draw.beginTime < rim.beginTime + rim.duration)
    #expect(draw.beginTime + draw.duration > rim.beginTime + rim.duration)
    #expect(glyph.layer.lineJoin == .round)
    #expect(glyph.layer.lineCap == .round)
  }

  @Test func fastSendDrawsOnlyTheCheck() {
    let glyph = makeGlyph()
    glyph.showSending(reduceMotion: false)
    glyph.layer.timeOffset += 0.09
    glyph.showSent(animated: true)
    #expect(glyph.clock == nil)
    #expect(glyph.layer.sublayers?.first == nil)
    #expect(glyph.layer.animation(forKey: "draw")?.beginTime == glyph.layer.timeOffset)
    #expect(glyph.layer.path != nil)
  }

  @Test func confirmationDuringFirstFramesDoesNotBrightenTheClock() throws {
    let glyph = makeGlyph()
    glyph.showSending(reduceMotion: false)
    glyph.layer.timeOffset += SendStatusGlyph.grace + 0.02
    glyph.showSent(animated: true)
    let clock = try #require(glyph.clock)
    let fade = try #require(clock.layer.animation(forKey: "appear") as? CABasicAnimation)
    let alpha = try #require(fade.fromValue as? NSNumber)
    #expect(alpha.doubleValue > 0 && alpha.doubleValue < 0.2)
    #expect(clock.layer.opacity == 0)
    #expect(glyph.layer.animation(forKey: "draw")?.beginTime == glyph.layer.timeOffset)
  }

  @Test func changingAppearanceAndScalePreservesTheClockAndOpaqueJoints() throws {
    let glyph = makeGlyph()
    glyph.showSending(reduceMotion: false)
    let clock = try #require(glyph.clock)
    glyph.setColor(CGColor(gray: 1, alpha: 0.7))
    glyph.layout(in: CGRect(x: 4, y: 2, width: 11, height: 11), scale: 3)
    #expect(glyph.clock === clock)
    #expect(glyph.layer.opacity == 0.7)
    for shape in clock.shapes + [glyph.layer] {
      #expect(shape.strokeColor?.alpha == 1)
      #expect(shape.contentsScale == 3)
    }
  }

  @Test func reuseCancelsAnUnfinishedHandoff() throws {
    let glyph = makeGlyph()
    glyph.showSending(reduceMotion: false)
    let first = try #require(glyph.clock)
    glyph.layer.timeOffset += 1
    glyph.showSent(animated: true)
    glyph.showSending(reduceMotion: false)
    #expect(first.layer.superlayer == nil)
    #expect(glyph.layer.path == nil)
    #expect(glyph.layer.animationKeys() == nil)
    #expect(glyph.layer.sublayers?.count == 1)
    glyph.reset()
    #expect(glyph.clock == nil)
    #expect(glyph.layer.isHidden)
  }

  @Test func historicalAndReducedMotionStatesAreStill() throws {
    let glyph = makeGlyph()
    glyph.showSent(animated: false)
    #expect(glyph.clock == nil)
    #expect(glyph.layer.animationKeys() == nil)
    glyph.showSending(reduceMotion: true)
    let clock = try #require(glyph.clock)
    #expect(clock.hour.animationKeys() == nil)
    #expect(clock.minute.animationKeys() == nil)
    glyph.showSent(animated: false)
    #expect(glyph.clock == nil)
    #expect(glyph.layer.path != nil)
    #expect(glyph.layer.animationKeys() == nil)
  }

  #if os(macOS)
  @Test func rightTipStaysAboveTheBendInFlippedAndUnflippedRows() {
    let glyph = makeGlyph()
    let root = CALayer()
    let row = CALayer()
    root.addSublayer(row)
    row.addSublayer(glyph.layer)
    for flipped in [false, true, false] {
      row.isGeometryFlipped = flipped
      glyph.layout(in: CGRect(x: 0, y: 0, width: 11, height: 11), scale: 2, isFlipped: flipped)
      let tip = glyph.layer.convert(CGPoint(x: 9.38, y: 2.38), to: root)
      let bend = glyph.layer.convert(CGPoint(x: 4.34, y: 8.42), to: root)
      #expect(tip.y > bend.y)
      #expect(tip.x > bend.x)
    }
  }
  #endif
}
