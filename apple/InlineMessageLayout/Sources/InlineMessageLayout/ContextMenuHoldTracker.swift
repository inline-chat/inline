import CoreGraphics
import Foundation

/// Decides when the finger whose hold opened a message menu starts picking actions.
///
/// The menu pops up under that finger, so an action is often right beneath it. A finger that rests
/// there, drifts a little, or rolls as it lifts must not highlight or pick that action. As in
/// Telegram, nothing counts until the menu has finished opening, and only an action the finger slid
/// to is picked.
public struct ContextMenuHoldTracker: Sendable {
  /// Travel from where the finger was when the menu opened that makes it a slide: the distance
  /// the system's own drags start at.
  public static let slideDistance: CGFloat = 10
  /// A slide shorter than this ends in a thumb rolling off the screen, not in a pick.
  public static let shortestSlide: TimeInterval = 0.1

  private let start: CGPoint
  private let openedAt: TimeInterval
  private var slideStart: TimeInterval?

  /// `openedAt` is when the opening animation ends.
  public init(start: CGPoint, openedAt: TimeInterval) {
    self.start = start
    self.openedAt = openedAt
  }

  /// The finger is at `point`. True once it slides, and from then on until it lifts.
  public mutating func isSliding(at point: CGPoint, time: TimeInterval) -> Bool {
    if slideStart == nil, time >= openedAt, hypot(point.x - start.x, point.y - start.y) > Self.slideDistance {
      slideStart = time
    }
    return slideStart != nil
  }

  /// Whether lifting the finger now picks the highlighted action.
  public func picksOnLift(at time: TimeInterval) -> Bool {
    guard let slideStart else { return false }
    return time - slideStart >= Self.shortestSlide
  }
}
