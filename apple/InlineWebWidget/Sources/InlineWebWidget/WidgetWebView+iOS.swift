#if os(iOS)
import UIKit
import WebKit

/// A web view that never scrolls itself in a message, and knows when a person last tapped or typed
/// in the page, which gates what the page may ask for.
@MainActor
public final class WidgetWebView: WKWebView {
  static let gestureWorld = WKContentWorld.world(name: "inline-gesture")

  public internal(set) var widgetKey: String?
  public private(set) var lastUserInteraction: Date?
  let isExpanded: Bool

  init(frame: CGRect, configuration: WKWebViewConfiguration, isExpanded: Bool) {
    self.isExpanded = isExpanded
    super.init(frame: frame, configuration: configuration)
    isOpaque = false
    backgroundColor = .clear
    scrollView.backgroundColor = .clear
    if !isExpanded {
      scrollView.isScrollEnabled = false
      scrollView.contentInsetAdjustmentBehavior = .never
      scrollView.scrollsToTop = false
      scrollView.showsVerticalScrollIndicator = false
      scrollView.showsHorizontalScrollIndicator = false
      scrollView.delegate = self
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError() }

  func noteUserEvent(_ name: String) {
    guard isExpanded || name != "pointerup" else { return }
    lastUserInteraction = Date()
  }

  func resetInteraction() { lastUserInteraction = nil }
}

extension WidgetWebView: UIScrollViewDelegate {
  /// The page is as tall as the view, so only a field taking focus moves it: put it back.
  public func scrollViewDidScroll(_ scrollView: UIScrollView) {
    if !isExpanded, scrollView.contentOffset != .zero { scrollView.contentOffset = .zero }
  }

  public func viewForZooming(in scrollView: UIScrollView) -> UIView? { nil }
}
#endif
