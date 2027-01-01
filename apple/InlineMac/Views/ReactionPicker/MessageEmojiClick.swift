import AppKit
import InlineKit
import InlineUI
import Translation

/// Clicks on the emoji in one message's text. The emoji shrinks the moment the button goes down, and on release it is
/// added as a reaction at once while a copy of it flies to the chip. Clicking one that is already yours plays the same
/// and changes nothing: removing stays with the chip. A press that means something else lets go of the emoji: a hold,
/// a drag, a scroll, a modifier, or one that ends a text selection.
@MainActor
final class MessageEmojiClick {
  private struct Press {
    let number: Int
    let messageId: Int64
    let emoji: String
    let surface: any MessageTextSurface
    let range: NSRange
    /// Where the emoji is in the surface, the whole pixels it covers there, and those in the row.
    let rect: NSRect
    let hole: NSRect
    let frame: NSRect
    /// The press, in the window.
    let origin: NSPoint
    let motion: EmojiPress?
  }

  private final class Flight {
    let emoji: String
    let motion: EmojiFlight
    weak var chip: ReactionChipButton?
    var spark: CALayer?

    init(emoji: String, motion: EmojiFlight) {
      self.emoji = emoji
      self.motion = motion
    }
  }

  /// What the emoji moves in, and where the message's top is there.
  private struct Stage {
    weak var view: NSView?
    let top: CGFloat
  }

  /// A longer press is a hold. The text's own hold fires then too.
  private static let maximumPress: TimeInterval = 0.5
  /// The same distance that makes a click a drag in the text.
  private static let maximumMove: CGFloat = 3

  private unowned let view: NSView
  private let message: () -> FullMessage
  private let reactions: () -> MessageReactionsView?
  private let links: () -> [NSRange]
  private var press: Press?
  /// A press that ended and whose emoji is still growing back.
  private var ended: Press?
  private var presses = 0
  private var timer: Timer?
  private var monitor: Any?
  private var flights: [Flight] = []
  /// The closest view around the message that counts from the top, its row in the list. The message counts from its
  /// bottom, which a first reaction moves away.
  private var stage: Stage?

  private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

  /// - Parameters:
  ///   - view: the message's view.
  ///   - links: the links detected in the message's plain text, which keep their own click.
  init(
    view: NSView, message: @escaping () -> FullMessage, reactions: @escaping () -> MessageReactionsView?,
    links: @escaping () -> [NSRange]
  ) {
    self.view = view
    self.message = message
    self.reactions = reactions
    self.links = links
  }

  // The row can outlive the message's view, and would keep what is still in it.
  isolated deinit { stop() }

  // MARK: The click

  /// Whether a click at `point` of the text is one on an emoji. Each click of a quick series counts there, so a double
  /// click selects nothing.
  func takesClick(on surface: any MessageTextSurface, at point: NSPoint) -> Bool {
    MessageReactionActions.canReact(to: message()) && surface.emoji(at: point, links: links()) != nil
  }

  /// The button went down on the text. True when it did on an emoji: the surface then reports how the press ends with
  /// `click()`, or not at all.
  func press(on surface: any MessageTextSurface, at point: NSPoint, event: NSEvent) -> Bool {
    release()
    guard event.modifierFlags.intersection([.shift, .control, .option, .command]).isEmpty,
          MessageListTextSelection.owner(of: surface)?.pressEndedSelection != true,
          takesClick(on: surface, at: point), let index = surface.drawnCharacterIndex(at: point),
          let emoji = surface.emoji(at: point, links: links())
    else { return false }
    let range = (surface.surfaceText.string as NSString).rangeOfComposedCharacterSequence(at: index)
    let wasShown = ended.flatMap { $0.surface === surface && $0.range == range ? $0.motion?.shown : nil }
    ended?.motion?.remove()
    ended = nil

    let rect = surface.emojiRect(for: range)
    let hole = surface.backingAlignedRect(rect, options: .alignAllEdgesOutward)
    stage = sequence(first: view, next: \.superview).first(where: \.isFlipped)
      .map { Stage(view: $0, top: $0.convert(view.bounds, from: view).minY) }
    let frame = staged(hole, of: surface)
    var motion: EmojiPress?
    if let stage = stage?.view, let stageLayer = stage.layer, let textLayer = surface.layer,
       let picture = surface.picture(of: hole)
    {
      motion = EmojiPress(
        picture: picture, frame: stage.convertToLayer(frame), in: stageLayer, over: textLayer,
        at: surface.convertToLayer(hole), from: wasShown ?? 1, reduceMotion: reduceMotion
      )
    }
    presses += 1
    press = Press(
      number: presses, messageId: message().id, emoji: emoji, surface: surface, range: range, rect: rect, hole: hole,
      frame: frame, origin: event.locationInWindow, motion: motion
    )
    watch()
    return true
  }

  /// The press ended as a click.
  func click() {
    guard let press else { return }
    stopWatching()
    self.press = nil
    ended = press
    let message = message()
    // One on its way has been sent, also while the message does not show it as yours yet.
    let isSent = landing(on: press.emoji) != nil
    guard message.id == press.messageId,
          MessageReactionActions.reactFromText(press.emoji, on: message, isSent: isSent)
    else {
      press.motion?.release()
      return
    }
    press.motion?.regrow()
    guard !reduceMotion, let stage = stage?.view, let layer = stage.layer, let window = view.window else { return }

    let place = staged(press.rect, of: press.surface)
    let start = stage.convertToLayer(NSPoint(x: place.midX, y: place.midY))
    let above = stage.convertToLayer(NSPoint(x: place.midX, y: place.midY - 1))
    guard let motion = EmojiFlight(
      emoji: press.emoji, from: start, width: press.rect.width, up: above.y - start.y, in: layer,
      row: listRow(of: press.surface)?.layer, displayScale: window.backingScaleFactor
    ) else { return }
    let flight = Flight(emoji: press.emoji, motion: motion)
    flights.append(flight)
    followChips()
    // Without a chip by then the reaction did not take.
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self, weak flight] in
      guard let self, let flight, flight.chip == nil else { return }
      flight.motion.cancel(animated: true)
      flights.removeAll { $0 === flight }
    }
  }

  private func release() {
    stopWatching()
    guard let press else { return }
    self.press = nil
    ended = press
    press.motion?.release()
  }

  /// Lets go of the emoji when the press stops being a click. The surface does not see all of these.
  private func watch() {
    let number = presses
    let timer = Timer(timeInterval: Self.maximumPress, repeats: false) { [weak self] _ in
      MainActor.assumeIsolated { self?.release() }
    }
    self.timer = timer
    RunLoop.main.add(timer, forMode: .common)
    monitor = NSEvent.addLocalMonitorForEvents(
      matching: [.leftMouseDragged, .leftMouseUp, .rightMouseDown, .otherMouseDown, .scrollWheel]
    ) { [weak self] next in
      MainActor.assumeIsolated {
        guard let self, let press = self.press else { return }
        switch next.type {
        case .leftMouseDragged:
          let place = next.locationInWindow
          if hypot(place.x - press.origin.x, place.y - press.origin.y) >= Self.maximumMove { self.release() }
        case .leftMouseUp:
          // The surface gets the event after this, and reports its click then.
          DispatchQueue.main.async { [weak self] in
            if self?.press?.number == number { self?.release() }
          }
        case .scrollWheel:
          // Fingers resting on the trackpad send scroll events that don't move.
          if next.scrollingDeltaX != 0 || next.scrollingDeltaY != 0 { self.release() }
        default:
          self.release()
        }
      }
      return next
    }
  }

  private func stopWatching() {
    timer?.invalidate()
    timer = nil
    if let monitor { NSEvent.removeMonitor(monitor) }
    monitor = nil
  }

  /// The list's own view for this row, next to those of the other rows.
  private func listRow(of surface: any MessageTextSurface) -> NSView? {
    guard let rows = MessageListTextSelection.owner(of: surface)?.host?.textSelectionRows.rowsView else { return nil }
    var row = view
    while let parent = row.superview {
      // The timeline keeps its rows in a view of its own.
      if parent === rows || !(rows is NSTableView) && parent.superview === rows { return row }
      row = parent
    }
    return nil
  }

  // MARK: The chip

  /// Seconds until a clicked emoji lands on its chip, while one is on its way.
  func landing(on emoji: String) -> TimeInterval? {
    flights.first { $0.emoji == emoji && $0.motion.remaining > 0 }?.motion.remaining
  }

  /// Sends the emojis in the air to their chips. Called when the reactions have their chips in place.
  func followChips() {
    removeMovedText()
    flights.removeAll { $0.motion.landing.map { $0 <= CACurrentMediaTime() } ?? false }
    guard !flights.isEmpty, let stage = stage?.view else { return }
    let reactions = reactions()
    for flight in flights {
      guard let reactions, let chip = reactions.chip(for: flight.emoji) else {
        // Its reaction was taken off again on the way.
        if flight.chip != nil {
          flight.motion.cancel(animated: true)
          flight.spark?.removeFromSuperlayer()
        }
        continue
      }
      let place = staged(NSRect(origin: chip.emojiCenter, size: .zero), of: chip)
      flight.motion.land(at: stage.convertToLayer(place.origin), width: chip.emojiWidth)
      guard flight.chip !== chip else { continue }
      flight.chip = chip
      chip.playLanding(after: flight.motion.remaining)
      flight.spark = reactions.playLandingSpark(on: flight.emoji, after: flight.motion.remaining)
    }
    flights.removeAll { $0.chip != nil && reactions?.chip(for: $0.emoji) == nil }
  }

  /// Where a part of the message is in the stage, by how far it is from the message's own top: a message that grows is
  /// first laid out at its old height, standing at the bottom of its taller row.
  private func staged(_ rect: NSRect, of part: NSView) -> NSRect {
    guard let stage, let row = stage.view else { return .zero }
    let inside = view.convert(rect, from: part)
    var place = row.convert(inside, from: view)
    place.origin.y = stage.top + (view.isFlipped ? inside.minY - view.bounds.minY : view.bounds.maxY - inside.maxY)
    return place
  }

  /// Text that moved under the pressed emoji takes its cut-out away.
  private func removeMovedText() {
    for press in [press, ended].compactMap(\.self) {
      let isInPlace = press.surface.window != nil && press.surface.hasCharacters(press.emoji, at: press.range)
        && press.surface.emojiRect(for: press.range).isClose(to: press.rect)
        && staged(press.hole, of: press.surface).isClose(to: press.frame)
      if !isInPlace { press.motion?.remove() }
    }
  }

  /// The view shows `next` instead of `previous`: another message, or the same one with other text.
  func messageChanged(from previous: FullMessage, to next: FullMessage) {
    if previous.id != next.id {
      stop()
    } else if previous.displayText != next.displayText {
      for press in [press, ended].compactMap(\.self) { press.motion?.remove() }
    }
  }

  private func stop() {
    stopWatching()
    press?.motion?.remove()
    ended?.motion?.remove()
    press = nil
    ended = nil
    for flight in flights {
      flight.motion.cancel(animated: false)
      flight.spark?.removeFromSuperlayer()
    }
    flights = []
  }
}

extension MessageTextSurface {
  /// The emoji drawn at `point`, unless it is part of a link, a mention or code.
  func emoji(at point: NSPoint, links: [NSRange]) -> String? {
    guard entityHit(at: point, extraTextRanges: links) == nil, let index = drawnCharacterIndex(at: point) else { return nil }
    return ReactionPickerEmojis.messageEmoji(in: surfaceText.string, at: index)
  }

  /// Where the characters of one emoji are drawn.
  fileprivate func emojiRect(for range: NSRange) -> NSRect {
    guard let window else { return .zero }
    return convert(window.convertFromScreen(firstLineScreenRect(for: range)), from: nil)
  }

  fileprivate func hasCharacters(_ characters: String, at range: NSRange) -> Bool {
    let text = surfaceText.string as NSString
    return NSMaxRange(range) <= text.length && text.substring(with: range) == characters
  }
}

private extension NSRect {
  func isClose(to other: NSRect) -> Bool {
    abs(minX - other.minX) < 0.5 && abs(minY - other.minY) < 0.5 && abs(width - other.width) < 0.5
      && abs(height - other.height) < 0.5
  }
}
