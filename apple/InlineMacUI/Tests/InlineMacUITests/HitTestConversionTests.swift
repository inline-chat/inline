import AppKit
import Testing
@testable import InlineMacUI

@MainActor
@Suite("Hit test from another view's coordinates")
struct HitTestConversionTests {
  private final class FlippedView: NSView {
    override var isFlipped: Bool { true }
  }

  /// Three file rows in a bubble, with room under them for a caption: the nesting the message views
  /// have (an unflipped content view and file slot, a flipped stack of rows).
  @MainActor
  private struct Bubble {
    let content = NSView(frame: NSRect(x: 0, y: 0, width: 300, height: 176))
    let files = NSView(frame: NSRect(x: 10, y: 44, width: 280, height: 124))
    let stack = FlippedView(frame: NSRect(x: 0, y: 0, width: 280, height: 124))
    let buttons: [NSButton]

    init() {
      buttons = (0 ..< 3).map { index in
        let button = NSButton(title: "Show in Finder", target: nil, action: nil)
        button.frame = NSRect(x: 100, y: CGFloat(index) * 44 + 10, width: 110, height: 20)
        return button
      }
      content.addSubview(files)
      files.addSubview(stack)
      buttons.forEach(stack.addSubview)
    }
  }

  @Test("a click on a file's button reaches that file's button, not the next one's")
  func reachesTheRowUnderThePoint() {
    let bubble = Bubble()
    for button in bubble.buttons {
      let click = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: bubble.content)
      #expect(bubble.files.hitTest(click, from: bubble.content) === button)
    }
  }

  @Test("points outside the view miss it")
  func missesOutsideTheView() {
    let bubble = Bubble()
    let caption = NSPoint(x: 150, y: 20)
    #expect(bubble.files.hitTest(caption, from: bubble.content) == nil)
    let aboveFiles = NSPoint(x: 150, y: 172)
    #expect(bubble.files.hitTest(aboveFiles, from: bubble.content) == nil)
  }

  @Test("a view outside any superview takes no clicks")
  func detachedViewMisses() {
    let view = NSView(frame: NSRect(x: 0, y: 0, width: 10, height: 10))
    #expect(view.hitTest(NSPoint(x: 5, y: 5), from: view) == nil)
  }
}
