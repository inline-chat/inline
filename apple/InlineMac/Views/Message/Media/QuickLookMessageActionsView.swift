import AppKit
import InlineKit

/// Reply and Forward over a photo in Quick Look, for the one message it is in, also when that is one of an album.
/// Lies over the whole panel; the bar goes away with the pointer, so the photo can be seen whole.
final class QuickLookMessageActionsView: NSView {
  /// The message of the item the panel shows now.
  private let message: () -> Message?
  private weak var chatWindow: NSWindow?
  private let bar: NSView

  private static let barHeight: CGFloat = 36
  private static let bottomInset: CGFloat = 20

  /// `window` is the one the photo was opened from, where its message is answered or forwarded.
  init(message: @escaping () -> Message?, window: NSWindow?) {
    self.message = message
    chatWindow = window

    let buttons = NSStackView()
    buttons.orientation = .horizontal
    buttons.spacing = 4
    buttons.edgeInsets = NSEdgeInsets(top: 0, left: 8, bottom: 0, right: 8)
    buttons.translatesAutoresizingMaskIntoConstraints = false
    if #available(macOS 26.0, *) {
      let glass = NSGlassEffectView()
      glass.cornerRadius = Self.barHeight / 2
      glass.contentView = buttons
      bar = glass
    } else {
      let material = NSVisualEffectView()
      material.material = .popover
      material.blendingMode = .withinWindow
      material.state = .active
      material.wantsLayer = true
      material.layer?.cornerRadius = Self.barHeight / 2
      material.layer?.masksToBounds = true
      material.addSubview(buttons)
      bar = material
    }

    super.init(frame: .zero)
    bar.translatesAutoresizingMaskIntoConstraints = false
    addSubview(bar)
    buttons.addArrangedSubview(button(String(localized: "Reply"), symbol: "arrowshape.turn.up.left", action: #selector(reply)))
    buttons.addArrangedSubview(button(String(localized: "Forward"), symbol: "arrowshape.turn.up.right", action: #selector(forward)))
    NSLayoutConstraint.activate([
      buttons.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
      buttons.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
      buttons.topAnchor.constraint(equalTo: bar.topAnchor),
      buttons.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
      bar.heightAnchor.constraint(equalToConstant: Self.barHeight),
      bar.centerXAnchor.constraint(equalTo: centerXAnchor),
      bar.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -Self.bottomInset),
    ])
    addTrackingArea(NSTrackingArea(
      rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self
    ))
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func button(_ title: String, symbol: String, action: Selector) -> NSButton {
    let button = NSButton(title: title, target: self, action: action)
    button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
    button.imagePosition = .imageLeading
    button.imageHugsTitle = true
    button.bezelStyle = .accessoryBar
    button.showsBorderOnlyWhileMouseInside = true
    button.controlSize = .large
    // The photo behind can be any color; the bar's own gray is too faint on some.
    button.contentTintColor = .labelColor
    button.attributedTitle = NSAttributedString(string: title, attributes: [
      .font: NSFont.systemFont(ofSize: NSFont.systemFontSize, weight: .medium), .foregroundColor: NSColor.labelColor,
    ])
    return button
  }

  /// Everything but the bar belongs to the panel.
  override func hitTest(_ point: NSPoint) -> NSView? {
    let view = super.hitTest(point)
    return view === self ? nil : view
  }

  override func mouseEntered(with _: NSEvent) { setBarVisible(true) }
  override func mouseExited(with _: NSEvent) { setBarVisible(false) }

  private func setBarVisible(_ visible: Bool) {
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.15
      bar.animator().alphaValue = visible ? 1 : 0
    }
  }

  @objc private func reply() {
    guard let message = message() else { return }
    window?.orderOut(nil)
    MainWindowOpenCoordinator.shared.reply(to: message, from: chatWindow)
  }

  @objc private func forward() {
    guard let message = message() else { return }
    window?.orderOut(nil)
    MainWindowOpenCoordinator.shared.forward(message, from: chatWindow)
  }
}
