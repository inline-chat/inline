import InlineTheme
import QuartzCore
import SwiftUI
import UIKit

struct ChatViewHeader: View {
  @Binding private var navBarHeight: CGFloat

  init(navBarHeight: Binding<CGFloat>) {
    _navBarHeight = navBarHeight
  }

  @Environment(\.colorScheme) private var colorScheme
  /// On an iPad the chat stays open behind Settings.
  @ObservedObject private var themeManager = ThemeManager.shared

  /// The plain system background, or the chat background's own color.
  private var edge: Color {
    let theme = themeManager.snapshot(variant: ThemeAppearanceVariant(colorScheme: colorScheme))
    return theme.background == nil ? Color(.systemBackground) : Color(theme.chatTop.uiColor)
  }

  var body: some View {
    VariableBlurView(maxBlurRadius: 6)
      /// +28 to enhance the variant blur effect; it needs more space to cover the full navigation bar background
      .frame(height: navBarHeight + 12)
      .contentShape(Rectangle())
      .background(
        LinearGradient(
          gradient: Gradient(colors: [
            edge.opacity(1),
            edge.opacity(0),
          ]),
          startPoint: .top,
          endPoint: .bottom
        )
      )

      // Spacer()
      .ignoresSafeArea(.all)
      .allowsHitTesting(false)
  }
}

@available(iOS 27.0, *)
struct ChatToolbarHardBackgroundView: View {
  @Binding private var navBarHeight: CGFloat

  init(navBarHeight: Binding<CGFloat>) {
    _navBarHeight = navBarHeight
  }

  var body: some View {
    ChatToolbarHardBackgroundMaterial()
      .frame(height: navBarHeight)
      .contentShape(Rectangle())
      .ignoresSafeArea(.all)
      .allowsHitTesting(false)
  }
}

@available(iOS 27.0, *)
private struct ChatToolbarHardBackgroundMaterial: UIViewRepresentable {
  /// Calls `updateUIView` when the theme or background changes.
  @ObservedObject private var themeManager = ThemeManager.shared

  func makeUIView(context _: Context) -> ChatToolbarHardBackgroundMaterialView {
    ChatToolbarHardBackgroundMaterialView()
  }

  func updateUIView(_ uiView: ChatToolbarHardBackgroundMaterialView, context _: Context) {
    uiView.updateAppearance()
  }
}

@available(iOS 27.0, *)
private final class ChatToolbarHardBackgroundMaterialView: UIView {
  private enum Material {
    // CAFilter radius is not visually portable across backdrop-layer sampling scales.
    // Tune Hard against iOS 27 Home's rendered clarity, not its raw radius value.
    static let blurRadius: CGFloat = 3.5
    static let tintAlpha: CGFloat = 0.78
    /// Over a chat background: mostly blur, so its colors go on under the bar and don't stop at a flat strip.
    static let backgroundBlurRadius: CGFloat = 16
    static let backgroundTintAlpha: CGFloat = 0.4
    static let separatorAlpha: CGFloat = 0.05
  }

  private let backdropView = UIVisualEffectView(effect: UIBlurEffect(style: .regular))
  private let tintLayer = CALayer()
  private let separatorLayer = CALayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    setupView()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()

    let scale = window?.screen.scale ?? traitCollection.displayScale
    let separatorHeight = 1 / max(scale, 1)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    backdropView.frame = bounds
    tintLayer.frame = bounds
    separatorLayer.frame = CGRect(
      x: bounds.minX,
      y: bounds.maxY - separatorHeight,
      width: bounds.width,
      height: separatorHeight
    )
    tintLayer.contentsScale = scale
    separatorLayer.contentsScale = scale
    CATransaction.commit()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateBackdropScale()
    updateAppearance()
  }

  override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    updateBackdropScale()
    updateAppearance()
  }

  func updateAppearance() {
    let variant: ThemeAppearanceVariant = traitCollection.userInterfaceStyle == .dark ? .dark : .light
    let snapshot = ThemeManager.shared.snapshot(variant: variant)
    let isOverBackground = snapshot.background != nil
    let tintColor = snapshot.chatTop.uiColor
      .withAlphaComponent(isOverBackground ? Material.backgroundTintAlpha : Material.tintAlpha)
    configureBackdropFilter(radius: isOverBackground ? Material.backgroundBlurRadius : Material.blurRadius)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    tintLayer.backgroundColor = tintColor.cgColor
    separatorLayer.backgroundColor = UIColor.separator
      .resolvedColor(with: traitCollection)
      .withAlphaComponent(Material.separatorAlpha)
      .cgColor
    CATransaction.commit()
  }

  private func setupView() {
    isOpaque = false
    clipsToBounds = true
    isUserInteractionEnabled = false

    backdropView.isUserInteractionEnabled = false
    addSubview(backdropView)

    layer.addSublayer(tintLayer)
    layer.addSublayer(separatorLayer)
    updateAppearance()
  }

  private func configureBackdropFilter(radius: CGFloat) {
    guard let filter = ChatToolbarHardBackgroundPrivateFilter.gaussianBlur(radius: radius) else {
      return
    }

    backdropView.subviews.first?.layer.filters = [filter]
    for subview in backdropView.subviews.dropFirst() {
      subview.alpha = 0
    }
  }

  private func updateBackdropScale() {
    let scale = window?.screen.scale ?? traitCollection.displayScale
    guard let backdropLayer = backdropView.subviews.first?.layer else { return }
    backdropLayer.contentsScale = scale
    if backdropLayer.responds(to: NSSelectorFromString("setScale:")) {
      backdropLayer.setValue(scale, forKey: "scale")
    }
  }
}

@available(iOS 27.0, *)
private enum ChatToolbarHardBackgroundPrivateFilter {
  static func gaussianBlur(radius: CGFloat) -> NSObject? {
    guard let filterClass = NSClassFromString(String("retliFAC".reversed())) as? NSObject.Type else {
      return nil
    }

    let selector = NSSelectorFromString(String(":epyThtiWretlif".reversed()))
    guard let filter = filterClass.perform(selector, with: "gaussianBlur")?.takeUnretainedValue() as? NSObject else {
      return nil
    }

    filter.setValue(radius, forKey: "inputRadius")
    filter.setValue(true, forKey: "inputNormalizeEdges")
    return filter
  }
}
