#if os(iOS)
import UIKit
import WebKit

/// A widget's page in a message: a picture of it or its name until the live page has drawn. The
/// message draws the title above it. Manual layout; configuring one never touches WebKit.
@MainActor
public final class WidgetHostView: UIView {
  public private(set) var content: WidgetContent?
  /// The button over the end of a page taller than its place in the message.
  public var onOpen: ((WidgetContent) -> Void)?

  private let snapshotView = UIImageView()
  private let placeholder = UILabel()
  private let fade = CAGradientLayer()
  private let openButton = UIButton(type: .system)
  private weak var webView: WidgetWebView?

  /// The page's own height. The web view always has exactly this height, so the page never has
  /// anything to scroll; this view clips it. The coordinator sets it the moment the page reports a
  /// new height, ahead of the list's relayout.
  public var contentHeight: CGFloat = 240 {
    didSet { if contentHeight != oldValue { setNeedsLayout() } }
  }

  public var isClipped = false {
    didSet {
      fade.isHidden = !isClipped
      openButton.isHidden = !isClipped
    }
  }

  /// What the page sits on, for the fade over a clipped one.
  public var pageColor: UIColor = .clear {
    didSet { updateFade() }
  }

  /// The words on the button over a clipped page.
  public var openTitle = "" {
    didSet { if openTitle != oldValue { openButton.configuration?.title = openTitle } }
  }

  public var contentWidth: CGFloat { max(bounds.width, 1) }
  /// What the message shows of the page; pictures of it are cropped to that.
  public var visibleContentHeight: CGFloat { bounds.height }

  override public init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    layer.cornerRadius = 10
    layer.cornerCurve = .continuous
    snapshotView.contentMode = .topLeft
    placeholder.font = .preferredFont(forTextStyle: .footnote)
    placeholder.textColor = .tertiaryLabel
    placeholder.textAlignment = .center
    fade.isHidden = true
    openButton.isHidden = true
    var configuration = UIButton.Configuration.plain()
    configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 0, bottom: 8, trailing: 0)
    configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer {
      var attributes = $0
      attributes.font = .preferredFont(forTextStyle: .subheadline)
      return attributes
    }
    openButton.configuration = configuration
    openButton.contentVerticalAlignment = .bottom
    openButton.addAction(UIAction { [weak self] _ in
      guard let self, let content else { return }
      onOpen?(content)
    }, for: .touchUpInside)
    [snapshotView, placeholder].forEach(addSubview)
    layer.addSublayer(fade)
    addSubview(openButton)
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _: UITraitCollection) in
      self.updateFade()
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError() }

  /// Sets the row's content from first-frame data only.
  public func configure(content: WidgetContent, snapshot: UIImage?, contentHeight: CGFloat, isClipped: Bool) {
    if content.key != self.content?.key, let webView {
      // Another page's. The coordinator takes it out once it has a picture of it.
      sendSubviewToBack(webView)
      self.webView = nil
    }
    self.content = content
    self.contentHeight = contentHeight
    self.isClipped = isClipped
    placeholder.text = content.title
    // The live page stays up through a reconfigure.
    guard webView == nil || webView?.alpha == 0 else { return }
    snapshotView.image = snapshot
    snapshotView.isHidden = snapshot == nil
    placeholder.isHidden = snapshot != nil
    setNeedsLayout()
  }

  override public func layoutSubviews() {
    super.layoutSubviews()
    snapshotView.frame = bounds
    placeholder.frame = CGRect(x: 8, y: bounds.midY - 10, width: max(0, bounds.width - 16), height: 20)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    let height = min(72, bounds.height)
    fade.frame = CGRect(x: 0, y: bounds.height - height, width: bounds.width, height: height)
    CATransaction.commit()
    openButton.frame = fade.frame
    // The page lays out at its own height and this view clips it.
    webView?.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(1, contentHeight))
  }

  private func updateFade() {
    let color = pageColor.resolvedColor(with: traitCollection)
    fade.colors = [color.withAlphaComponent(0).cgColor, color.cgColor]
    fade.locations = [0, 0.7]
  }

  // MARK: Live web view, driven by the coordinator

  func attach(_ webView: WidgetWebView) {
    self.webView = webView
    webView.alpha = 0
    insertSubview(webView, aboveSubview: placeholder)
    setNeedsLayout()
    layoutIfNeeded()
  }

  /// Called after the page reports its first paint, so the swap never flickers.
  func showLive() {
    guard let webView else { return }
    webView.alpha = 1
    snapshotView.isHidden = true
    placeholder.isHidden = true
  }

  func detach(showing snapshot: UIImage?) {
    webView?.removeFromSuperview()
    webView = nil
    if let snapshot { snapshotView.image = snapshot }
    snapshotView.isHidden = snapshotView.image == nil
    placeholder.isHidden = snapshotView.image != nil
  }
}
#endif
