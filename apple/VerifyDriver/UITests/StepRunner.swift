import XCTest

/// Runs the JSON steps named by `VERIFY_STEPS` (a host file; set `TEST_RUNNER_VERIFY_STEPS` on
/// xcodebuild) against any installed app, and SpringBoard for notifications. Writes screenshots,
/// accessibility trees and `result.json` into the steps file's `outDir`. Element queries match an
/// accessibility identifier or label exactly, then a label that contains the text.
final class StepRunner: XCTestCase {
  private var app: XCUIApplication!
  private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
  private var outDir = URL(fileURLWithPath: NSTemporaryDirectory())
  private var shots: [String] = []
  private var log: [String] = []

  func testSteps() throws {
    continueAfterFailure = false
    let path = ProcessInfo.processInfo.environment["VERIFY_STEPS"] ?? ""
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    let spec = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    outDir = URL(fileURLWithPath: spec["outDir"] as? String ?? NSTemporaryDirectory())
    app = XCUIApplication(bundleIdentifier: spec["app"] as? String ?? "chat.inline.InlineIOS.debug")
    let steps = spec["steps"] as? [[String: Any]] ?? []
    var failure: String?
    for (index, step) in steps.enumerated() {
      let started = Date()
      do {
        try run(step)
        note("ok   #\(index) \(describe(step)) \(ms(since: started))ms")
      } catch {
        failure = "#\(index) \(describe(step)): \(error)"
        note("FAIL \(failure!)")
        shot("failure-\(index)")
        dumpTree("failure-\(index)", of: app)
        dumpTree("failure-\(index)-springboard", of: springboard)
        break
      }
    }
    let result: [String: Any] = ["ok": failure == nil, "failure": failure as Any, "shots": shots, "log": log]
    try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted])
      .write(to: outDir.appendingPathComponent("result.json"))
    if let failure { XCTFail(failure) }
  }

  /// A query fails outright when the screen it is reading closes, as a share extension's does when
  /// it is done. That isn't a failed step: the next look finds what is there now.
  override func record(_ issue: XCTIssue) {
    let isClosing = ["Failed to resolve query", "Failed to determine hittability"].contains { issue.compactDescription.contains($0) }
    if isClosing { return note("     \(issue.compactDescription.prefix(160))") }
    super.record(issue)
  }

  // MARK: Steps

  struct StepError: Error, CustomStringConvertible { let description: String }

  private func run(_ step: [String: Any]) throws {
    let timeout = step["timeout"] as? Double ?? 10
    // Element steps act on the app unless `in` names SpringBoard (home screen, notifications, alerts).
    let target: XCUIApplication = (step["in"] as? String) == "springboard" ? springboard : app
    if let text = step["if"] as? String {
      // Runs `then` (else `else`) when the element shows up within the timeout (default 3 s).
      let present = (try? find(text, in: target, timeout: step["timeout"] as? Double ?? 3)) != nil
      note("if \"\(text)\": \(present)")
      for nested in (step[present ? "then" : "else"] as? [[String: Any]] ?? []) { try run(nested) }
    } else if let bundle = step["launch"] as? String {
      app = XCUIApplication(bundleIdentifier: bundle)
      app.launchArguments = step["args"] as? [String] ?? []
      app.launch()
    } else if let bundle = step["activate"] as? String {
      app = XCUIApplication(bundleIdentifier: bundle)
      app.activate()
    } else if let text = step["tap"] as? String {
      let element = try find(
        text, in: target, timeout: timeout, index: step["index"] as? Int, exactly: step["exact"] as? Bool ?? false
      )
      element.tap()
    } else if let text = step["press"] as? String {
      let element = try find(text, in: target, timeout: timeout, index: step["index"] as? Int)
      // `offset` moves the press from the element's middle, for things without a label (a photo over its caption).
      let offset = step["offset"] as? [Double] ?? [0, 0]
      element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        .withOffset(CGVector(dx: offset[0], dy: offset[1])).press(forDuration: step["duration"] as? Double ?? 1.5)
    } else if let at = step["at"] as? [Double], at.count == 2 {
      // A point on the screen, for what has no element, such as a gap or a web page's own content.
      let origin = target.coordinate(withNormalizedOffset: .zero)
      let start = origin.withOffset(CGVector(dx: at[0], dy: at[1]))
      let hold = step["duration"] as? Double ?? 0
      if let to = step["to"] as? [Double], to.count == 2 {
        start.press(forDuration: max(hold, 0.05), thenDragTo: origin.withOffset(CGVector(dx: to[0], dy: to[1])))
      } else if hold > 0 {
        start.press(forDuration: hold)
      } else {
        start.tap()
      }
    } else if let text = step["swipe"] as? String {
      let element = try find(text, in: target, timeout: timeout)
      switch step["direction"] as? String ?? "left" {
      case "right": element.swipeRight()
      case "up": element.swipeUp()
      case "down": element.swipeDown()
      default: element.swipeLeft()
      }
    } else if let text = step["tapIfPresent"] as? String {
      if let element = try? find(text, in: target, timeout: timeout) { element.tap() }
    } else if let text = step["type"] as? String {
      try field(step["into"] as? String, in: target).typeText(text)
    } else if step["clear"] != nil {
      // Empties a text field (the focused one, or `clear` names it), e.g. a draft a failed run left.
      let element = try field(step["clear"] as? String)
      let text = (element.value as? String) ?? ""
      if !text.isEmpty, text != element.placeholderValue {
        // Put the cursor after the text: a tap on the field may land it at the start.
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: text.count + 2))
        let left = (element.value as? String) ?? ""
        if !left.isEmpty, left != element.placeholderValue { throw StepError(description: "field still holds \"\(left)\"") }
      }
    } else if let file = step["typeFile"] as? String {
      // Waits for a host file to hold text (e.g. a sign-in code from the server's dev outbox).
      var text = ""
      let deadline = Date().addingTimeInterval(timeout)
      while Date() < deadline {
        text = ((try? String(contentsOfFile: file, encoding: .utf8)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { break }
        Thread.sleep(forTimeInterval: 0.25)
      }
      guard !text.isEmpty else { throw StepError(description: "file stayed empty: \(file)") }
      try field(step["into"] as? String, in: target).typeText(text)
    } else if let text = step["wait"] as? String {
      _ = try find(text, in: target, timeout: timeout)
    } else if let text = step["waitGone"] as? String {
      let deadline = Date().addingTimeInterval(timeout)
      while Date() < deadline, (try? find(text, in: target, timeout: 0)) != nil { Thread.sleep(forTimeInterval: 0.2) }
      if (try? find(text, in: target, timeout: 0)) != nil { throw StepError(description: "still visible: \(text)") }
    } else if let text = step["assertNo"] as? String {
      if (try? find(text, in: target, timeout: 0)) != nil { throw StepError(description: "unexpectedly visible: \(text)") }
    } else if let name = step["shot"] as? String {
      shot(name)
    } else if let name = step["tree"] as? String {
      dumpTree(name, of: app)
      dumpTree(name + "-springboard", of: springboard)
    } else if let seconds = step["sleep"] as? Double {
      Thread.sleep(forTimeInterval: seconds)
    } else if let want = step["appState"] as? String {
      // foreground | background | notRunning: e.g. a notification button must not open the app.
      let states: [String: [XCUIApplication.State]] = [
        "foreground": [.runningForeground], "background": [.runningBackground, .runningBackgroundSuspended],
        "notRunning": [.notRunning],
      ]
      guard let allowed = states[want] else { throw StepError(description: "unknown appState \(want)") }
      let state = app.state
      note("appState: \(state.rawValue)")
      guard allowed.contains(state) else { throw StepError(description: "app state \(state.rawValue), want \(want)") }
    } else if step["home"] != nil {
      XCUIDevice.shared.press(.home)
    } else {
      throw StepError(description: "unknown step \(step)")
    }
  }

  // MARK: Queries

  private func find(
    _ text: String, in target: XCUIApplication, timeout: Double, index: Int? = nil, exactly: Bool = false
  ) throws -> XCUIElement {
    let exact = NSPredicate(format: "identifier == %@ OR label == %@", text, text)
    let contains = NSPredicate(format: "label CONTAINS %@", text)
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
      for predicate in exactly ? [exact] : [exact, contains] {
        let matches = target.descendants(matching: .any).matching(predicate)
        let candidates = matches.allElementsBoundByIndex.filter { $0.exists && $0.isHittable }
        if let index, candidates.indices.contains(index) { return candidates[index] }
        if index == nil, let first = candidates.first { return first }
      }
      if timeout > 0 { Thread.sleep(forTimeInterval: 0.25) }
    } while Date() < deadline
    throw StepError(description: "not found: \"\(text)\"")
  }

  private func field(_ text: String?, in target: XCUIApplication? = nil) throws -> XCUIElement {
    let app: XCUIApplication = target ?? app
    if let text { let element = try find(text, in: app, timeout: 10); element.tap(); return element }
    let focused = app.descendants(matching: .any).matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch
    if focused.exists { return focused }
    let first = app.textFields.firstMatch.exists ? app.textFields.firstMatch : app.textViews.firstMatch
    guard first.waitForExistence(timeout: 5) else { throw StepError(description: "no text field") }
    first.tap()
    return first
  }

  // MARK: Evidence

  private func shot(_ name: String) {
    let url = outDir.appendingPathComponent("\(String(format: "%02d", shots.count))-\(name).png")
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: url)
    shots.append(url.lastPathComponent)
  }

  private func dumpTree(_ name: String, of target: XCUIApplication) {
    try? target.debugDescription.write(to: outDir.appendingPathComponent("\(name)-tree.txt"), atomically: true, encoding: .utf8)
  }

  private func note(_ line: String) {
    log.append(line)
    print("[VERIFY] \(line)")
    // progress.log lets the host follow the run live (e.g. send a push once the driver waits).
    let url = outDir.appendingPathComponent("progress.log")
    if let handle = try? FileHandle(forWritingTo: url) {
      handle.seekToEndOfFile(); handle.write(Data((line + "\n").utf8)); try? handle.close()
    } else {
      try? Data((line + "\n").utf8).write(to: url)
    }
  }

  private func ms(since date: Date) -> Int { Int(Date().timeIntervalSince(date) * 1000) }

  private func describe(_ step: [String: Any]) -> String {
    (try? String(data: JSONSerialization.data(withJSONObject: step, options: [.sortedKeys]), encoding: .utf8)) ?? "\(step)"
  }
}
