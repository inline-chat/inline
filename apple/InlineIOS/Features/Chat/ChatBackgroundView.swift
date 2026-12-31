import InlineTheme
import SwiftUI
import UIKit

/// The background behind a chat's messages, from Settings.
final class ChatBackgroundView: UIView {
  private let background = ChatBackgroundLayer(isFlipped: false)
  private var look: ChatBackgroundLook?

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    accessibilityElementsHidden = true
    layer.addSublayer(background.root)
    registerForTraitChanges([UITraitDisplayScale.self]) { (view: ChatBackgroundView, _: UITraitCollection) in
      view.apply()
    }
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError("init(coder:) has not been implemented") }

  func show(_ look: ChatBackgroundLook?) {
    self.look = look
    isHidden = look == nil
    apply()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    background.layout(in: bounds)
  }

  private func apply() {
    let scale = traitCollection.displayScale
    background.show(look, scale: scale > 0 ? scale : UIScreen.main.scale)
  }
}

/// The background in a settings preview.
struct ChatBackgroundPreview: UIViewRepresentable {
  let look: ChatBackgroundLook?

  func makeUIView(context _: Context) -> ChatBackgroundView {
    let view = ChatBackgroundView()
    view.show(look)
    return view
  }

  func updateUIView(_ view: ChatBackgroundView, context _: Context) {
    view.show(look)
  }
}
