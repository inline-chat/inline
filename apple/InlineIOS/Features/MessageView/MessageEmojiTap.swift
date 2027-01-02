import InlineKit
import InlineUI
import UIKit
// swiftlint:disable:next duplicate_imports
import UIKit.UIGestureRecognizerSubclass

/// A tap on an emoji in a message's text. The emoji shrinks the moment the finger lands, and on lift it is added as a
/// reaction at once while a copy of it flies to the pill. Tapping one that is already yours plays the same and changes
/// nothing: removing stays with the pill.
@MainActor
final class MessageEmojiTap: NSObject {
  /// An emoji in the text, with the view that draws it.
  struct Target {
    let emoji: String
    let view: MessageTextView
    let range: NSRange
    /// Where it is, in the view's text coordinates.
    let rect: CGRect
  }

  private struct Press {
    let messageId: Int64
    let target: Target
    let motion: EmojiPress
  }

  private final class Flight {
    let emoji: String
    let motion: EmojiFlight
    weak var pill: MessageReactionPillView?
    var spark: CALayer?

    init(emoji: String, motion: EmojiFlight) {
      self.emoji = emoji
      self.motion = motion
    }
  }

  let gesture = Gesture()
  private unowned let view: MessageView
  private var press: Press?
  /// A press that ended and whose emoji is still growing back.
  private var ended: Press?
  private var flights: [Flight] = []

  init(view: MessageView) {
    self.view = view
    super.init()
    gesture.addTarget(self, action: #selector(tap))
    gesture.onEnd = { [weak self] in self?.release() }
  }

  /// The finger landed at `point`, in the message view's coordinates. False when there is no emoji to tap there.
  func begin(at point: CGPoint) -> Bool {
    guard press == nil, !MessageViewActions.isTapTaken(on: view), let message = view.content?.message,
          let target = view.emojiTarget(at: point), let host = target.view.superview
    else { return false }
    let wasShown = ended.map { $0.target.view === target.view && $0.target.range == target.range ? $0.motion.shown : 1 }
    ended?.motion.remove()
    ended = nil
    // Whole pixels, so the cut-out covers its hole exactly.
    let scale = view.traitCollection.displayScale
    let drawn = target.view.viewRect(forTextRect: target.rect)
    let hole = CGRect(
      x: floor(drawn.minX * scale) / scale, y: floor(drawn.minY * scale) / scale,
      width: ceil(drawn.width * scale) / scale, height: ceil(drawn.height * scale) / scale
    )
    guard let picture = target.view.picture(of: hole) else { return false }
    press = Press(messageId: message.id, target: target, motion: EmojiPress(
      picture: picture, frame: target.view.convert(hole, to: host), in: host.layer, over: target.view.layer, at: hole,
      from: wasShown ?? 1, reduceMotion: UIAccessibility.isReduceMotionEnabled
    ))
    return true
  }

  /// The finger lifted from the emoji.
  @objc func tap() {
    guard let press else { return }
    self.press = nil
    ended = press
    guard let message = view.content?.message, message.id == press.messageId else { return press.motion.release() }
    let emoji = press.target.emoji
    // One on its way has been sent, also while the message does not show it as yours yet.
    let isSent = landing(on: emoji) != nil
    guard MessageViewActions.reactFromText(emoji, on: message, isSent: isSent) else { return press.motion.release() }
    press.motion.regrow()
    guard !UIAccessibility.isReduceMotionEnabled else { return }

    let text = press.target.view
    let rect = text.viewRect(forTextRect: press.target.rect)
    guard let motion = EmojiFlight(
      emoji: emoji, from: text.convert(CGPoint(x: rect.midX, y: rect.midY), to: view), width: rect.width,
      in: view.layer, row: view.listRow?.layer, displayScale: view.traitCollection.displayScale
    ) else { return }
    let flight = Flight(emoji: emoji, motion: motion)
    flights.append(flight)
    followPills()
    // Without a pill by then the reaction did not take.
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self, weak flight] in
      guard let self, let flight, flight.pill == nil else { return }
      flight.motion.cancel(animated: true)
      flights.removeAll { $0 === flight }
    }
  }

  private func release() {
    guard let press else { return }
    self.press = nil
    ended = press
    press.motion.release()
  }

  // MARK: The pill

  /// Seconds until a tapped emoji lands on its pill, while one is on its way.
  func landing(on emoji: String) -> TimeInterval? {
    flights.first { $0.emoji == emoji && $0.motion.remaining > 0 }?.motion.remaining
  }

  /// Sends the emojis in the air to their pills. Called when the row has its pills in place.
  func followPills() {
    flights.removeAll { $0.motion.landing.map { $0 <= CACurrentMediaTime() } ?? false }
    for flight in flights {
      guard let pill = view.reactionViews[flight.emoji] else {
        // Its reaction was taken off again on the way.
        if flight.pill != nil {
          flight.motion.cancel(animated: true)
          flight.spark?.removeFromSuperlayer()
        }
        continue
      }
      flight.motion.land(at: pill.convert(pill.emojiCenter, to: view), width: pill.emojiWidth)
      guard flight.pill !== pill else { continue }
      flight.pill = pill
      pill.playLanding(after: flight.motion.remaining)
      flight.spark = view.playLandingSpark(on: flight.emoji, after: flight.motion.remaining)
    }
    flights.removeAll { $0.pill != nil && view.reactionViews[$0.emoji] == nil }
  }

  /// The row was laid out again: text that changed or moved under the pressed emoji takes its cut-out away.
  func textChanged() {
    for press in [press, ended].compactMap(\.self) {
      let target = press.target
      let isSame = !target.view.isHidden && target.view.window != nil
        && target.view.layout.rects(for: target.range).first == target.rect
        && target.view.layout.text.string.hasCharacters(target.emoji, at: target.range)
      if !isSame { press.motion.remove() }
    }
  }

  /// Ends everything at once, for a view that now shows another message.
  func stop() {
    press?.motion.remove()
    ended?.motion.remove()
    press = nil
    ended = nil
    for flight in flights {
      flight.motion.cancel(animated: false)
      flight.spark?.removeFromSuperlayer()
    }
    flights = []
  }
}

extension MessageEmojiTap {
  /// One finger down and up again without moving away. Like a tap, but the press ends also when a scroll, a swipe or
  /// the message menu takes the finger.
  final class Gesture: UIGestureRecognizer {
    /// The touch is over, whether it was a tap or not. A tap's action comes first.
    var onEnd: (() -> Void)?
    private var start: CGPoint?
    private var startTime: TimeInterval = 0
    private static let allowableMovement: CGFloat = 10
    /// A finger down longer than this was holding for the message menu, also when a busy app has not opened it yet.
    private static let longestTap: TimeInterval = 0.6

    init() {
      super.init(target: nil, action: nil)
      delaysTouchesEnded = false
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
      super.touchesBegan(touches, with: event)
      guard start == nil, touches.count == 1, let touch = touches.first else {
        state = .failed
        return
      }
      start = touch.location(in: nil)
      startTime = touch.timestamp
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
      super.touchesMoved(touches, with: event)
      guard let start, let touch = touches.first else { return }
      // In the window: the message moves along with a finger that scrolls.
      let place = touch.location(in: nil)
      if hypot(place.x - start.x, place.y - start.y) > Self.allowableMovement { state = .failed }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
      super.touchesEnded(touches, with: event)
      guard state == .possible, let touch = touches.first else { return }
      // The touch's own time: a busy app gets the finger's landing and lift late and together.
      state = touch.timestamp - startTime < Self.longestTap ? .ended : .failed
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
      super.touchesCancelled(touches, with: event)
      state = .failed
    }

    override func reset() {
      super.reset()
      start = nil
      onEnd?()
    }
  }
}

private extension MessageTextView {
  /// The part of the drawn text in `rect`, in this view's coordinates.
  func picture(of rect: CGRect) -> CGImage? {
    guard rect.width > 0, rect.height > 0 else { return nil }
    let format = UIGraphicsImageRendererFormat.preferred()
    format.opaque = false
    format.scale = traitCollection.displayScale
    return UIGraphicsImageRenderer(size: rect.size, format: format).image { context in
      context.cgContext.translateBy(x: -rect.minX, y: -rect.minY)
      layer.render(in: context.cgContext)
    }.cgImage
  }
}

private extension String {
  func hasCharacters(_ characters: String, at range: NSRange) -> Bool {
    let text = self as NSString
    return NSMaxRange(range) <= text.length && text.substring(with: range) == characters
  }
}
