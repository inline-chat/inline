import XCTest

/// The composer's bottom scroll edge in the states a launch argument cannot reach: keyboard up, a
/// multi-line draft, the attachment strip, a reply bar and the list moving (scroll indicator).
/// Drives `Inline Debug` with `--chatlist-harness` like `HarnessUITests`; extra launch arguments come
/// from `EDGE_ARGS` (space separated, e.g. `--timeline-harness-header --timeline-harness-open unread`,
/// `--timeline-harness-edge 24,0.7,0.9`), shot names start with `EDGE_PREFIX`.
final class ComposerEdgeUITests: XCTestCase {
  var app: XCUIApplication!
  let env = ProcessInfo.processInfo.environment
  var prefix: String { env["EDGE_PREFIX"].map { "\($0)-" } ?? "" }

  override func setUp() {
    continueAfterFailure = true
  }

  func launch() {
    app = XCUIApplication(bundleIdentifier: "chat.inline.InlineIOS.debug")
    let extra = (env["EDGE_ARGS"] ?? "").split(separator: " ").map(String.init)
    app.launchArguments = ["--chatlist-harness"] + extra
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    _ = app.buttons["Script"].waitForExistence(timeout: 15)
    Thread.sleep(forTimeInterval: 2)
  }

  func stamp(_ what: String) {
    print("[UITEST] \(what) t=\(String(format: "%.3f", Date().timeIntervalSince1970))")
  }

  func shot(_ name: String) {
    let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    a.name = prefix + name
    a.lifetime = .keepAlways
    add(a)
    stamp("shot \(prefix)\(name) keyboard=\(keyboardUp)")
  }

  var composer: XCUIElement { app.textViews.firstMatch }
  var keyboardUp: Bool { app.keyboards.count > 0 }

  /// A point in the window, as a fraction of its size.
  func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
    app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
  }

  func focusComposer() {
    guard composer.waitForExistence(timeout: 5) else { return stamp("missing composer") }
    composer.tap()
    Thread.sleep(forTimeInterval: 1.2)
    stamp("focused keyboard=\(keyboardUp)")
  }

  /// `typeText` types as a hardware keyboard, which can put the software keyboard away; a tap on the
  /// focused composer brings it back.
  func type(_ text: String) {
    composer.typeText(text)
    Thread.sleep(forTimeInterval: 0.8)
    if !keyboardUp {
      composer.tap()
      Thread.sleep(forTimeInterval: 1.2)
    }
  }

  func clearComposer() {
    let length = (composer.value as? String)?.count ?? 200
    composer.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: length + 5))
    Thread.sleep(forTimeInterval: 0.6)
  }

  func dismissKeyboard() {
    point(0.5, 0.3).press(forDuration: 0.05, thenDragTo: point(0.5, 0.95), withVelocity: 2500, thenHoldForDuration: 0)
    Thread.sleep(forTimeInterval: 1.5)
  }

  func script(_ item: String) {
    app.buttons["Script"].tap()
    let button = app.buttons[item]
    if button.waitForExistence(timeout: 3), button.isHittable {
      button.tap()
    } else {
      stamp("missing menu item \(item)")
      point(0.1, 0.95).tap()
    }
    Thread.sleep(forTimeInterval: 1.2)
  }

  /// At rest, keyboard up, a multi-line draft with and without the keyboard, the attachment strip
  /// with a reply bar, and the list mid-fling.
  func testStates() {
    launch()
    shot("rest")
    focusComposer()
    shot("kb")
    type("A longer draft that wraps onto a few lines, so the composer grows and the edge above it has to follow it up the screen")
    shot("kb-multiline")
    dismissKeyboard()
    shot("multiline")
    focusComposer()
    clearComposer()
    dismissKeyboard()
    script("Compose photo")
    shot("attachment")
    script("Compose reply")
    shot("attachment-reply")
    script("Compose clear")
    script("Compose remove photo")
    Thread.sleep(forTimeInterval: 0.8)
    // Mid-fling toward older messages: the scroll indicator is out.
    point(0.5, 0.35).press(forDuration: 0.05, thenDragTo: point(0.5, 0.7), withVelocity: 1500, thenHoldForDuration: 0)
    Thread.sleep(forTimeInterval: 0.15)
    shot("moving")
    Thread.sleep(forTimeInterval: 2)
    stamp("done")
  }

  /// One state for variant grids: `EDGE_STATE` = `rest`, `kb` or `kb-multiline`.
  func testVariant() {
    launch()
    let state = env["EDGE_STATE"] ?? "rest"
    if state != "rest" {
      focusComposer()
      if state == "kb-multiline" {
        type("A longer draft that wraps onto a few lines, so the composer grows and the edge above it has to follow it up the screen")
      }
    }
    shot(state)
  }
}
