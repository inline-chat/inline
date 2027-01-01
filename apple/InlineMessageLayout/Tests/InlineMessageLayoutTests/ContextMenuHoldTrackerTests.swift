import CoreGraphics
import Foundation
import Testing
@testable import InlineMessageLayout

@Suite("Context menu hold tracker")
struct ContextMenuHoldTrackerTests {
  let start = CGPoint(x: 200, y: 600)

  /// A finger resting at `start` as the menu pops up at 0; the menu has finished opening at 0.42.
  private final class Finger {
    private var tracker: ContextMenuHoldTracker

    init(at start: CGPoint) {
      tracker = ContextMenuHoldTracker(start: start, openedAt: 0.42)
    }

    func slides(to point: CGPoint, time: TimeInterval) -> Bool {
      tracker.isSliding(at: point, time: time)
    }

    func picksOnLift(at time: TimeInterval) -> Bool {
      tracker.picksOnLift(at: time)
    }
  }

  private func moved(_ dx: CGFloat, _ dy: CGFloat) -> CGPoint {
    CGPoint(x: start.x + dx, y: start.y + dy)
  }

  @Test("a still finger never slides or picks, however long it rests")
  func stillFinger() {
    let finger = Finger(at: start)
    for time in [0.1, 0.42, 1, 5] {
      #expect(!finger.slides(to: start, time: time))
      #expect(!finger.picksOnLift(at: time))
    }
  }

  @Test("drift within the slide distance does nothing")
  func drift() {
    let finger = Finger(at: start)
    #expect(!finger.slides(to: moved(4, 8), time: 1))
    #expect(!finger.slides(to: moved(-6, -8), time: 2))
    #expect(!finger.picksOnLift(at: 2.5))
  }

  @Test("nothing counts while the menu is still opening")
  func openingFinger() {
    let finger = Finger(at: start)
    #expect(!finger.slides(to: moved(0, 80), time: 0.3))
    #expect(!finger.picksOnLift(at: 0.35))
  }

  @Test("a slide made while the menu opened counts once it is open")
  func slideDuringOpening() {
    let finger = Finger(at: start)
    #expect(!finger.slides(to: moved(0, 80), time: 0.3))
    #expect(finger.slides(to: moved(0, 80), time: 0.42))
    #expect(finger.picksOnLift(at: 0.6))
  }

  @Test("a slide picks on lift, and keeps going when the finger returns")
  func slide() {
    let finger = Finger(at: start)
    #expect(finger.slides(to: moved(0, 11), time: 1))
    #expect(finger.slides(to: start, time: 1.2))
    #expect(finger.picksOnLift(at: 1.3))
  }

  @Test("sideways slides onto the menu count")
  func sidewaysSlide() {
    let finger = Finger(at: start)
    #expect(finger.slides(to: moved(40, 0), time: 1))
    #expect(finger.picksOnLift(at: 1.2))
  }

  @Test("a thumb rolling off as it lifts picks nothing")
  func roll() {
    let finger = Finger(at: start)
    #expect(!finger.slides(to: moved(1, 6), time: 1))
    #expect(finger.slides(to: moved(3, 14), time: 1.02))
    #expect(!finger.picksOnLift(at: 1.05))
  }
}
