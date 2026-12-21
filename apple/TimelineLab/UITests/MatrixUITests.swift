import XCTest

/// Overnight lab (2026-12-10): drives the Inline Debug app's real home with `--perf-harness` (signed in as a
/// fixture user, in-memory database) for screenshot matrices, chat open timings and scroll probes.
/// Env (through `TEST_RUNNER_`): `MATRIX_ARGS` launch arguments (space separated), `MATRIX_CHATS` chat names
/// separated by `|`, `MATRIX_ROUNDS` open rounds, `MATRIX_ORIENT` `landscape` to rotate first.
final class MatrixUITests: XCTestCase {
  var app: XCUIApplication!
  let env = ProcessInfo.processInfo.environment

  override func setUp() {
    continueAfterFailure = true
  }

  func stamp(_ what: String) {
    print("[UITEST] \(what) t=\(String(format: "%.3f", Date().timeIntervalSince1970))")
  }

  func shot(_ name: String) {
    let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    a.name = name
    a.lifetime = .keepAlways
    add(a)
    stamp("shot \(name)")
  }

  func launch(_ extra: [String] = []) {
    app = XCUIApplication(bundleIdentifier: "chat.inline.InlineIOS.debug")
    let raw = env["MATRIX_ARGS"] ?? "--perf-harness"
    // `;` separates arguments when one of them has spaces (a draft's text).
    let args = raw.split(separator: raw.contains(";") ? ";" : " ").map(String.init)
    app.launchArguments = args + extra
    // `MATRIX_ENV_X=v` becomes the app's `X=v` (a frame probe injected with DYLD_INSERT_LIBRARIES).
    for (key, value) in env where key.hasPrefix("MATRIX_ENV_") {
      app.launchEnvironment[String(key.dropFirst("MATRIX_ENV_".count))] = value
    }
    if env["MATRIX_ORIENT"] == "landscape" { XCUIDevice.shared.orientation = .landscapeLeft } else {
      XCUIDevice.shared.orientation = .portrait
    }
    app.launch()
    Thread.sleep(forTimeInterval: 4)
    dismissFirstRun()
  }

  /// The notification prompt (SpringBoard) and What's New, once per simulator.
  func dismissFirstRun() {
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let deny = springboard.buttons["Don’t Allow"]
    if deny.waitForExistence(timeout: 2) { deny.tap(); stamp("denied notifications"); Thread.sleep(forTimeInterval: 1) }
    let cont = app.buttons["Continue"]
    if cont.exists, cont.isHittable { cont.tap(); stamp("closed what's new"); Thread.sleep(forTimeInterval: 1.5) }
  }

  var chats: [String] { (env["MATRIX_CHATS"] ?? "Ava Stone").split(separator: "|").map(String.init) }

  func row(_ name: String) -> XCUIElement {
    app.descendants(matching: .any)
      .matching(NSPredicate(format: "label BEGINSWITH %@ AND (elementType == %d OR elementType == %d OR elementType == %d)",
                            name, XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.cell.rawValue,
                            XCUIElement.ElementType.other.rawValue))
      .firstMatch
  }

  func back() {
    let bar = app.navigationBars.firstMatch
    let button = bar.buttons.firstMatch
    if button.exists, button.isHittable { button.tap() } else {
      app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 30, dy: 70)).tap()
    }
    Thread.sleep(forTimeInterval: 1.2)
  }

  var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

  /// One screenshot after launch (in `MATRIX_ORIENT`), after `MATRIX_WAIT` seconds; for orientation matrices of
  /// launch-argument fixtures.
  func testShot() {
    launch()
    Thread.sleep(forTimeInterval: Double(env["MATRIX_WAIT"] ?? "") ?? 3)
    shot(env["MATRIX_NAME"] ?? "shot")
  }

  /// Home, then each chat: at rest, a message's menu, older history, its info screen.
  func testTour() {
    launch()
    shot("home")
    for line in app.debugDescription.split(separator: "\n").prefix(400) { print("[UITEST] tree \(line)") }
    for name in chats {
      let r = row(name)
      guard r.waitForExistence(timeout: 5) else { stamp("missing \(name)"); continue }
      r.tap()
      Thread.sleep(forTimeInterval: 2.5)
      let tag = name.replacingOccurrences(of: " ", with: "-").lowercased()
      shot("chat-\(tag)")
      let w = app.windows.firstMatch.frame
      // A message near the middle of the list: hold for its menu.
      let mid = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: isPad ? 0.7 : 0.5, dy: 0.62))
      mid.press(forDuration: 0.8)
      Thread.sleep(forTimeInterval: 1.2)
      shot("chat-\(tag)-menu")
      app.coordinate(withNormalizedOffset: CGVector(dx: isPad ? 0.6 : 0.5, dy: 0.12)).tap()
      Thread.sleep(forTimeInterval: 1)
      // Older history.
      let x = isPad ? w.width * 0.7 : w.width / 2
      let start = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: w.height * 0.3))
      start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: w.height * 0.45)),
                  withVelocity: XCUIGestureVelocity(3000), thenHoldForDuration: 0)
      Thread.sleep(forTimeInterval: 2.5)
      shot("chat-\(tag)-older")
      // Info: the title in the bar.
      let title = app.navigationBars.firstMatch.staticTexts.firstMatch
      if title.exists, title.isHittable {
        title.tap()
        Thread.sleep(forTimeInterval: 2)
        shot("chat-\(tag)-info")
        back()
      }
      if !isPad { back() }
    }
    shot("home-end")
  }

  /// Opens each chat and goes back, `MATRIX_ROUNDS` times; `ChatOpen` lines are read from the device log.
  func testOpens() {
    launch()
    let rounds = Int(env["MATRIX_ROUNDS"] ?? "") ?? 5
    var centers: [String: CGPoint] = [:]
    for name in chats {
      let r = row(name)
      guard r.waitForExistence(timeout: 5) else { stamp("missing \(name)"); continue }
      centers[name] = CGPoint(x: r.frame.midX, y: r.frame.midY)
    }
    let backButton = app.navigationBars.firstMatch.buttons.firstMatch
    _ = backButton
    let screen = XCUIApplication(bundleIdentifier: "com.apple.springboard").coordinate(withNormalizedOffset: .zero)
    func tap(_ p: CGPoint) { screen.withOffset(CGVector(dx: p.x, dy: p.y)).tap() }
    let backPoint = CGPoint(x: Double(env["MATRIX_BACK_X"] ?? "") ?? 37, y: Double(env["MATRIX_BACK_Y"] ?? "") ?? 80)
    for round in 0 ..< rounds {
      for name in chats {
        guard let c = centers[name] else { continue }
        stamp("open \(name) round=\(round)")
        tap(c)
        Thread.sleep(forTimeInterval: 2.5)
        if round == 0 { shot("open-\(name.replacingOccurrences(of: " ", with: "-").lowercased())") }
        if !isPad {
          stamp("back \(name) round=\(round)")
          tap(backPoint)
          Thread.sleep(forTimeInterval: 1.8)
        }
      }
    }
    stamp("done")
  }

  /// Opens the first chat and flings through its history: older, then back to the newest end.
  func testFlings() {
    launch()
    let name = chats.first ?? "Ava Stone"
    let r = row(name)
    guard r.waitForExistence(timeout: 5) else { return XCTFail("missing \(name)") }
    r.tap()
    Thread.sleep(forTimeInterval: 2.5)
    let w = app.windows.firstMatch.frame
    let x = isPad ? w.width * 0.7 : w.width / 2
    let top = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: w.height * 0.25))
    let bottom = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: w.height * 0.72))
    stamp("flings-start")
    for (i, v) in [2500.0, 4000, 6000, 6000, 6000, 6000, 6000, 6000].enumerated() {
      stamp("older-\(i)")
      top.press(forDuration: 0.05, thenDragTo: bottom, withVelocity: XCUIGestureVelocity(v), thenHoldForDuration: 0)
      Thread.sleep(forTimeInterval: 2.2)
    }
    shot("flings-older")
    stamp("slow-drag")
    top.press(forDuration: 0.05, thenDragTo: bottom, withVelocity: XCUIGestureVelocity(300), thenHoldForDuration: 0.2)
    Thread.sleep(forTimeInterval: 1)
    for (i, v) in [3000.0, 6000, 6000, 6000, 6000, 6000, 6000, 6000].enumerated() {
      stamp("newer-\(i)")
      bottom.press(forDuration: 0.05, thenDragTo: top, withVelocity: XCUIGestureVelocity(v), thenHoldForDuration: 0)
      Thread.sleep(forTimeInterval: 2.2)
    }
    shot("flings-newest")
    stamp("flings-end")
  }

  /// Auto-delete undo (no server): Ben Ortiz's info with `--auto-delete-harness-confirm` raises the
  /// "turn on" confirmation; Turn On starts the undo countdown, Undo cancels it before anything is sent.
  func testAutoDeleteUndo() {
    launch()
    let r = row("Ben Ortiz")
    guard r.waitForExistence(timeout: 5) else { return XCTFail("missing Ben Ortiz") }
    r.tap()
    Thread.sleep(forTimeInterval: 2)
    // The header's title button; on iPad the first navigation bar is the sidebar's.
    let infoButton = app.buttons["Open chat info for Ben Ortiz"].firstMatch
    let title = app.navigationBars.firstMatch.staticTexts["Ben Ortiz"].firstMatch
    if infoButton.exists { infoButton.tap() } else if title.exists { title.tap() } else {
      app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: app.windows.firstMatch.frame.midX - 40, dy: 80)).tap()
    }
    Thread.sleep(forTimeInterval: 2.5)
    shot("autodelete-confirm")
    let turnOn = app.buttons["Turn On"].firstMatch
    guard turnOn.waitForExistence(timeout: 5) else {
      for line in app.debugDescription.split(separator: "\n").prefix(200) { print("[UITEST] tree \(line)") }
      return XCTFail("no confirmation")
    }
    turnOn.tap()
    stamp("turned on")
    Thread.sleep(forTimeInterval: 0.6)
    shot("autodelete-countdown")
    countToasts("Turning on auto-delete")
    // `MATRIX_CLOSE_SHEET=1`: close chat info mid-countdown; the toast moves back to the root.
    if env["MATRIX_CLOSE_SHEET"] == "1" {
      let close = app.buttons.matching(NSPredicate(format: "label == 'Close' OR identifier == 'Close'")).firstMatch
      if close.exists { close.tap() } else { app.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)).tap() }
      Thread.sleep(forTimeInterval: 1)
      shot("autodelete-sheet-closed")
      countToasts("Turning on auto-delete")
    }
    let undo = app.buttons["Undo"].firstMatch
    if undo.waitForExistence(timeout: 3) {
      stamp("undo hittable=\(undo.isHittable) frame=\(undo.frame)")
      undo.tap()
      stamp("undo tapped")
    } else {
      stamp("no undo button")
      for line in app.debugDescription.split(separator: "\n").prefix(200) { print("[UITEST] tree \(line)") }
    }
    Thread.sleep(forTimeInterval: 0.5)
    shot("autodelete-after-undo")
    let canceled = app.staticTexts["Auto-delete canceled"].firstMatch.waitForExistence(timeout: 3)
    stamp("canceled toast=\(canceled)")
    Thread.sleep(forTimeInterval: 6)
    shot("autodelete-settled")
  }

  /// How many copies of a toast the accessibility tree has, and where (one per toast overlay that draws it).
  func countToasts(_ text: String) {
    let matches = app.staticTexts.matching(NSPredicate(format: "label == %@", text))
    stamp("toast '\(text)' count=\(matches.count)")
    for index in 0 ..< matches.count {
      let element = matches.element(boundBy: index)
      stamp("toast '\(text)' #\(index) frame=\(element.frame) hittable=\(element.isHittable)")
    }
    let undo = app.buttons.matching(NSPredicate(format: "label == %@", "Undo"))
    stamp("undo buttons=\(undo.count)")
  }

  /// A toast raised from the Settings sheet (General > Reset Translation Alerts): drawn in the sheet, or
  /// only under it on the root.
  func testSettingsToast() {
    launch()
    if isPad {
      let options = app.buttons["chatListOptions"].firstMatch
      guard options.waitForExistence(timeout: 5) else { return XCTFail("no chat list options") }
      options.tap()
      Thread.sleep(forTimeInterval: 1)
      let settings = app.buttons["Settings"].firstMatch
      guard settings.waitForExistence(timeout: 3) else {
        for line in app.debugDescription.split(separator: "\n").prefix(300) { print("[UITEST] tree \(line)") }
        return XCTFail("no settings item")
      }
      settings.tap()
    } else {
      let account = app.buttons["App Settings"].firstMatch
      guard account.waitForExistence(timeout: 5) else { return XCTFail("no settings button") }
      account.tap()
    }
    Thread.sleep(forTimeInterval: 1.5)
    shot("settings")
    let general = app.buttons["General"].firstMatch
    guard general.waitForExistence(timeout: 3) else {
      for line in app.debugDescription.split(separator: "\n").prefix(300) { print("[UITEST] tree \(line)") }
      return XCTFail("no General")
    }
    general.tap()
    Thread.sleep(forTimeInterval: 1.2)
    let reset = app.buttons["Reset Translation Alerts"].firstMatch
    if !reset.isHittable { app.swipeUp() ; Thread.sleep(forTimeInterval: 0.8) }
    guard reset.waitForExistence(timeout: 3) else { return XCTFail("no reset button") }
    reset.tap()
    Thread.sleep(forTimeInterval: 0.5)
    shot("settings-toast")
    countToasts("Translation alerts reset")
  }

  /// Signs the debug app in against the local dev server: `MATRIX_EMAIL`, and the code read from
  /// `MATRIX_CODE_FILE` (a host file a watcher fills from the server's email preview).
  func testSignIn() {
    app = XCUIApplication(bundleIdentifier: "chat.inline.InlineIOS.debug")
    app.launch()
    Thread.sleep(forTimeInterval: 3)
    dismissFirstRun()
    shot("signin-start")
    let start = app.buttons["Get Started"].firstMatch
    if start.waitForExistence(timeout: 5) { start.tap(); Thread.sleep(forTimeInterval: 1) }
    let email = app.buttons["Continue with Email"].firstMatch
    if email.waitForExistence(timeout: 5) { email.tap(); Thread.sleep(forTimeInterval: 1) }
    let field = app.textFields.firstMatch
    guard field.waitForExistence(timeout: 5) else {
      for line in app.debugDescription.split(separator: "\n").prefix(200) { print("[UITEST] tree \(line)") }
      return XCTFail("no email field")
    }
    field.tap()
    field.typeText((env["MATRIX_EMAIL"] ?? "") + "\n")
    stamp("email typed")
    Thread.sleep(forTimeInterval: 3)
    if app.staticTexts["Sign in with email"].exists {
      let cont = app.buttons.matching(NSPredicate(format: "label == 'Continue'")).firstMatch
      if cont.exists { cont.tap(); stamp("tapped continue") }
      Thread.sleep(forTimeInterval: 3)
    }
    shot("signin-code")
    let path = env["MATRIX_CODE_FILE"] ?? ""
    var code = ""
    for _ in 0 ..< 60 {
      code = ((try? String(contentsOfFile: path, encoding: .utf8)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      if code.count == 6 { break }
      Thread.sleep(forTimeInterval: 1)
    }
    stamp("code read=\(code.count == 6)")
    let codeField = app.textFields.firstMatch
    if codeField.waitForExistence(timeout: 5) { codeField.tap(); codeField.typeText(code) }
    Thread.sleep(forTimeInterval: 6)
    dismissFirstRun()
    shot("signin-done")
    for line in app.debugDescription.split(separator: "\n").prefix(120) { print("[UITEST] tree \(line)") }
  }

  /// Opens one chat (`MATRIX_CHATS`' first) in the signed-in app and records it as it settles.
  func testOpenOne() {
    app = XCUIApplication(bundleIdentifier: "chat.inline.InlineIOS.debug")
    if env["MATRIX_ORIENT"] == "landscape" { XCUIDevice.shared.orientation = .landscapeLeft } else {
      XCUIDevice.shared.orientation = .portrait
    }
    app.launch()
    Thread.sleep(forTimeInterval: 5)
    dismissFirstRun()
    shot("open-home")
    let name = chats.first ?? ""
    let r = row(name)
    guard r.waitForExistence(timeout: 10) else {
      for line in app.debugDescription.split(separator: "\n").prefix(200) { print("[UITEST] tree \(line)") }
      return XCTFail("missing \(name)")
    }
    r.tap()
    stamp("opened")
    Thread.sleep(forTimeInterval: 0.4)
    shot("open-0.4s")
    Thread.sleep(forTimeInterval: 2)
    shot("open-2.4s")
  }

  /// Signed in (local server): opens `MATRIX_CHATS`' first chat, goes to the newest end and waits there while
  /// the host sends messages (bottom pin), then picks two recent photos in the attachment picker and sends
  /// them as an album.
  func testPinAndAlbum() {
    app = XCUIApplication(bundleIdentifier: "chat.inline.InlineIOS.debug")
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    Thread.sleep(forTimeInterval: 5)
    dismissFirstRun()
    let r = row(chats.first ?? "")
    guard r.waitForExistence(timeout: 10) else { return XCTFail("missing chat") }
    r.tap()
    Thread.sleep(forTimeInterval: 2.5)
    let w = app.windows.firstMatch.frame
    let low = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w.width / 2, dy: w.height * 0.7))
    let high = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w.width / 2, dy: w.height * 0.25))
    for _ in 0 ..< 4 {
      low.press(forDuration: 0.05, thenDragTo: high, withVelocity: XCUIGestureVelocity(5000), thenHoldForDuration: 0)
      Thread.sleep(forTimeInterval: 1.2)
    }
    stamp("at-bottom")
    shot("pin-0")
    for k in 1 ... 4 {
      Thread.sleep(forTimeInterval: 4)
      shot("pin-\(k * 4)s")
    }
    // The attachment picker.
    let plus = app.buttons.matching(NSPredicate(format: "label ==[c] 'Add' OR label ==[c] 'Attach' OR label CONTAINS[c] 'attachment'")).firstMatch
    if plus.exists { plus.tap() } else {
      app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 34, dy: w.height - 67)).tap()
    }
    Thread.sleep(forTimeInterval: 2)
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    for label in ["Allow Full Access", "Allow Access to All Photos", "Allow"] {
      let b = springboard.buttons[label]
      if b.exists { b.tap(); stamp("photos: \(label)"); Thread.sleep(forTimeInterval: 1.5); break }
    }
    shot("picker")
    let recents = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Recent photo'"))
    stamp("recent photos=\(recents.count)")
    if recents.count >= 2 {
      recents.element(boundBy: 0).tap()
      Thread.sleep(forTimeInterval: 0.6)
      recents.element(boundBy: 1).tap()
      Thread.sleep(forTimeInterval: 1)
    }
    shot("picker-selected")
    for line in app.debugDescription.split(separator: "\n").prefix(250) { print("[UITEST] tree \(line)") }
    let adds = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Add '"))
    if adds.count > 0 { adds.element(boundBy: 0).tap(); stamp("tapped add (\(adds.count))") } else {
      stamp("no add element, tapping the picker's bottom button")
      app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w.width / 2, dy: w.height * 0.912)).tap()
    }
    Thread.sleep(forTimeInterval: 2)
    shot("compose-album")
    for line in app.debugDescription.split(separator: "\n").prefix(250) { print("[UITEST] tree2 \(line)") }
    let send = app.buttons.matching(NSPredicate(format: "(label ==[c] 'Send' OR label ==[c] 'Send message' OR label ==[c] 'Up Arrow' OR identifier CONTAINS[c] 'sendButton') AND NOT (label CONTAINS[c] 'nudge')")).firstMatch
    if send.exists { send.tap(); stamp("send tapped \(send.label)") } else {
      stamp("no send button, tapping the composer's trailing edge")
      app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w.width - 34, dy: w.height - 67)).tap()
    }
    Thread.sleep(forTimeInterval: 1.5)
    shot("album-sent-1.5s")
    Thread.sleep(forTimeInterval: 5)
    shot("album-sent-6.5s")
  }
}
