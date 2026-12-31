import AppKit
import InlineTheme
import SwiftUI

/// The background behind a chat's messages, from Settings.
final class ChatBackgroundView: NSView {
  private let background = ChatBackgroundLayer(isFlipped: true)
  private var look: ChatBackgroundLook?

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    layerContentsRedrawPolicy = .never
    setAccessibilityElement(false)
    layer?.addSublayer(background.root)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func hitTest(_: NSPoint) -> NSView? { nil }

  func show(_ look: ChatBackgroundLook?) {
    self.look = look
    isHidden = look == nil
    apply()
  }

  override func layout() {
    super.layout()
    background.layout(in: bounds)
  }

  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    background.layout(in: bounds)
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    apply()
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    apply()
  }

  private func apply() {
    let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
    background.show(look, scale: scale)
  }
}

/// The background in a settings preview.
struct ChatBackgroundPreview: NSViewRepresentable {
  let look: ChatBackgroundLook?

  func makeNSView(context _: Context) -> ChatBackgroundView {
    let view = ChatBackgroundView()
    view.show(look)
    return view
  }

  func updateNSView(_ view: ChatBackgroundView, context _: Context) {
    view.show(look)
  }
}
