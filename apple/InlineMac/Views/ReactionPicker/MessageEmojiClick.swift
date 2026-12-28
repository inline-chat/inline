import AppKit
import InlineUI

/// A click on an emoji in a message's text adds it as a reaction. It is only a shortcut, so a press that could mean
/// something else does nothing: a hold, a drag, a modifier, one that ends a text selection, and a double click,
/// which it waits out.
@MainActor
enum MessageEmojiClick {
  /// A longer press is on its way to being a hold (0.5 s).
  private static let maximumPress: TimeInterval = 0.4
  private static var timer: Timer?
  private static var monitor: Any?

  /// `event` is the press that just ended on `surface` as a plain click. `links` are the surface's detected links.
  static func clicked(
    _ surface: any MessageTextSurface,
    at point: NSPoint,
    event: NSEvent,
    links: [NSRange],
    react: @escaping @MainActor (String) -> Void
  ) {
    cancel()
    let elapsed = ProcessInfo.processInfo.systemUptime - event.timestamp
    guard elapsed < maximumPress, event.clickCount == 1,
          event.modifierFlags.intersection([.shift, .control, .option, .command]).isEmpty,
          MessageListTextSelection.owner(of: surface)?.pressEndedSelection != true,
          let emoji = surface.emoji(at: point, links: links)
    else { return }

    let timer = Timer(
      timeInterval: max(0, NSEvent.doubleClickInterval - elapsed), repeats: false
    ) { [weak surface] _ in
      MainActor.assumeIsolated {
        cancel()
        guard surface?.window?.isKeyWindow == true else { return }
        react(emoji)
      }
    }
    self.timer = timer
    RunLoop.main.add(timer, forMode: .common)
    monitor = NSEvent.addLocalMonitorForEvents(
      matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel]
    ) { next in
      MainActor.assumeIsolated {
        // Fingers resting on the trackpad send scroll events that don't move.
        let rests = next.type == .scrollWheel && next.scrollingDeltaX == 0 && next.scrollingDeltaY == 0
        if !rests { cancel() }
      }
      return next
    }
  }

  private static func cancel() {
    timer?.invalidate()
    timer = nil
    if let monitor { NSEvent.removeMonitor(monitor) }
    monitor = nil
  }
}

extension MessageTextSurface {
  /// The emoji drawn at `point`, unless it is part of a link, a mention or code.
  func emoji(at point: NSPoint, links: [NSRange]) -> String? {
    guard entityHit(at: point, extraTextRanges: links) == nil, let index = drawnCharacterIndex(at: point) else { return nil }
    return ReactionPickerEmojis.messageEmoji(in: surfaceText.string, at: index)
  }
}
