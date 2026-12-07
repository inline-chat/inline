@testable import InlineIOS
@testable import InlineKit
import Foundation
import InlineProtocol
import Testing
import UIKit

@Suite("Message action subtitles", .serialized)
@MainActor
struct MessageActionSubtitleTests {
  private static func action(_ id: String, _ text: String, subtitle: String? = nil) -> InlineProtocol.MessageAction {
    .with {
      $0.actionID = id
      $0.text = text
      if let subtitle { $0.subtitle = subtitle }
      $0.callback = .with { $0.data = Data(id.utf8) }
    }
  }

  private static func message(rows: [[InlineProtocol.MessageAction]]) -> InlineKit.Message {
    var message = MessageTestFixtures.compactText().message
    message.actions = .with { actions in
      actions.rows = rows.map { list in .with { $0.actions = list } }
    }
    return message
  }

  @Test("A row with any subtitle is taller; blank subtitles don't count")
  func rowHeights() {
    let traits = UITraitCollection.current
    let plain = MessageActionsView.height(rows: [.with { $0.actions = [Self.action("a", "A")] }], traits: traits)
    let blank = MessageActionsView.height(
      rows: [.with { $0.actions = [Self.action("a", "A", subtitle: "   ")] }],
      traits: traits
    )
    let subtitled = MessageActionsView.height(
      rows: [.with { $0.actions = [Self.action("a", "A", subtitle: "More"), Self.action("b", "B")] }],
      traits: traits
    )
    #expect(blank == plain)
    #expect(subtitled > plain)
  }

  /// Writes PNGs of real action rows to `INLINE_ACTION_SUBTITLE_RENDER_DIR` for review.
  @Test(
    "Render action rows with subtitles",
    .enabled(if: ProcessInfo.processInfo.environment["INLINE_ACTION_SUBTITLE_RENDER_DIR"] != nil)
  )
  func render() throws {
    let directory = URL(
      fileURLWithPath: try #require(ProcessInfo.processInfo.environment["INLINE_ACTION_SUBTITLE_RENDER_DIR"])
    )
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let message = Self.message(rows: [
      [
        Self.action("core", "Core", subtitle: "Inspect the protocol and sync engine"),
        Self.action("tui", "TUI", subtitle: "Inspect the terminal UI"),
      ],
      [Self.action(
        "long",
        "A long title that should stay on its own single line",
        subtitle: "And a long subtitle that is cut off at the end of its own line instead of wrapping"
      )],
      [Self.action("skip", "Skip")],
    ])

    for style in [UIUserInterfaceStyle.light, .dark] {
      let width: CGFloat = 360
      let container = UIView()
      container.overrideUserInterfaceStyle = style
      container.backgroundColor = .systemBackground
      let view = MessageActionsView()
      view.configure(message: message)
      let rows = MessageActionsView.rows(for: message)
      let height = MessageActionsView.height(rows: rows, traits: container.traitCollection)
      container.frame = CGRect(x: 0, y: 0, width: width + 24, height: height + 24)
      view.frame = CGRect(x: 12, y: 12, width: width, height: height)
      container.addSubview(view)
      let window = UIWindow(frame: container.bounds)
      window.overrideUserInterfaceStyle = style
      window.addSubview(container)
      window.isHidden = false
      container.layoutIfNeeded()
      // The computed height must match what Auto Layout gives the rows.
      #expect(abs(view.systemLayoutSizeFitting(
        CGSize(width: width, height: 0),
        withHorizontalFittingPriority: .required,
        verticalFittingPriority: .fittingSizeLevel
      ).height - height) <= 1)

      let image = UIGraphicsImageRenderer(bounds: container.bounds).image { _ in
        container.drawHierarchy(in: container.bounds, afterScreenUpdates: true)
      }
      let name = style == .dark ? "ios-action-subtitles-dark.png" : "ios-action-subtitles-light.png"
      try #require(image.pngData()).write(to: directory.appendingPathComponent(name))
      window.isHidden = true
    }
  }
}
