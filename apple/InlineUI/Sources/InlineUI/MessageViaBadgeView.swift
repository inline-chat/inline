import InlineKit
import QuartzCore

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// `MessageViaBadge` for message rows: the agent's icon in a plain layer, or the signing bot's avatar.
///
/// Sized by its frame; it has no constraints.
@MainActor
final class MessageViaBadgeView: PlatformView {
  private let iconLayer = CALayer()
  private var botAvatar: UserAvatarLayerView?

  init() {
    super.init(frame: .zero)
    iconLayer.actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull()]
    #if os(macOS)
    wantsLayer = true
    layerContentsRedrawPolicy = .never
    layer?.addSublayer(iconLayer)
    #else
    isUserInteractionEnabled = false
    accessibilityElementsHidden = true
    layer.addSublayer(iconLayer)
    #endif
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(mark: MessageViaPresentation.Mark, size: CGFloat, scale: CGFloat) {
    switch mark {
      case let .agent(id):
        botAvatar?.removeFromSuperview()
        botAvatar = nil
        iconLayer.contents = MessageViaAgentIcon.image(for: id, size: size, scale: scale)
      case let .bot(bot):
        iconLayer.contents = nil
        let avatar = botAvatar ?? UserAvatarLayerView(frame: bounds)
        if botAvatar == nil {
          botAvatar = avatar
          addSubview(avatar)
        }
        avatar.configure(with: bot, size: size)
    }
  }

  private func layoutContent() {
    iconLayer.frame = bounds
    botAvatar?.frame = bounds
  }

  #if os(macOS)
  override var isFlipped: Bool { true }

  override func layout() {
    super.layout()
    layoutContent()
  }
  #else
  override func layoutSubviews() {
    super.layoutSubviews()
    layoutContent()
  }
  #endif
}
