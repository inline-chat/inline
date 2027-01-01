import AppKit
import Testing
@testable import InlineContextMenu

@MainActor
@Suite(.serialized) struct ContextMenuApplicationTests {
  private let window = NSWindow(
    contentRect: NSRect(x: -9000, y: -9000, width: 200, height: 200), styleMask: [.borderless], backing: .buffered, defer: false
  )

  private func openMenu(animation: ContextMenuOptions.Animation = .none) throws -> ContextMenuSession {
    let menu = NSMenu()
    menu.addItem(withTitle: "Reply", action: nil, keyEquivalent: "")
    var options = ContextMenuOptions()
    options.animation = animation
    let view = try #require(window.contentView)
    return try #require(ContextMenuSession.popUp(menu, with: nil, for: view, at: .zero, options: options))
  }

  private func escape() throws -> NSEvent {
    try #require(NSEvent.keyEvent(
      with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil,
      characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53
    ))
  }

  /// AppKit calls local monitors in no fixed order, so one monitor could pass by luck. Twenty can't.
  @Test func escapeClosesTheMenuBeforeAnyMonitorSeesIt() throws {
    // The test runner has already made a plain NSApplication; give it the app's class for this test.
    let app = NSApplication.shared
    let original: AnyClass = try #require(object_getClass(app))
    object_setClass(app, ContextMenuApplication.self)
    defer { object_setClass(app, original) }
    var seen = 0
    let monitors = (0 ..< 20).compactMap { _ in
      NSEvent.addLocalMonitorForEvents(matching: .keyDown) { _ in
        seen += 1
        return nil
      }
    }
    defer { monitors.forEach(NSEvent.removeMonitor) }

    let session = try openMenu()
    app.sendEvent(try escape())
    #expect(!session.isOpen)
    #expect(session.closeReason == .cancelled)
    #expect(seen == 0)

    app.sendEvent(try escape())
    #expect(seen == 1)
  }

  @Test func windowCursorsAreOffOnlyWhileTheMenuIsOpen() throws {
    _ = NSApplication.shared
    #expect(window.areCursorRectsEnabled)
    NSCursor.iBeam.set()
    let first = try openMenu()
    #expect(!window.areCursorRectsEnabled)
    #expect(NSCursor.current == .arrow)

    // A menu that replaces another keeps the arrow.
    let second = try openMenu()
    #expect(!first.isOpen)
    #expect(!window.areCursorRectsEnabled)
    second.close(animated: false)
    #expect(window.areCursorRectsEnabled)
  }

  @Test func aMenuOpenedDuringTheLastOnesFadeKeepsTheArrow() async throws {
    _ = NSApplication.shared
    let first = try openMenu(animation: .fade)
    first.rootPanel?.orderOut(nil)
    first.close(animated: true)
    let second = try openMenu()
    second.rootPanel?.orderOut(nil)
    try await Task.sleep(for: .milliseconds(400))
    #expect(!window.areCursorRectsEnabled)
    second.close(animated: false)
    #expect(window.areCursorRectsEnabled)
  }
}
