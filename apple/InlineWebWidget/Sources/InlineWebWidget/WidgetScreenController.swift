#if os(iOS)
import UIKit

/// A widget's page on a screen of its own, at full height and scrolling itself.
@MainActor
final class WidgetScreenController: UIViewController, WidgetExpandedPresenting {
  var onClose: (() -> Void)?
  private let webView: WidgetWebView

  init(title: String, webView: WidgetWebView) {
    self.webView = webView
    super.init(nibName: nil, bundle: nil)
    self.title = title
    navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
      self?.close()
    })
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError() }

  func inNavigation() -> UIViewController {
    let navigation = UINavigationController(rootViewController: self)
    navigation.modalPresentationStyle = .fullScreen
    return navigation
  }

  override func loadView() {
    view = webView
    webView.isOpaque = true
    webView.backgroundColor = .systemBackground
    webView.scrollView.backgroundColor = .systemBackground
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    // Another screen over this one, such as a link it opened, isn't the end of it.
    guard navigationController?.presentedViewController == nil else { return }
    let onClose = onClose
    self.onClose = nil
    onClose?()
  }

  func bringForward() {}
  func pageHeightChanged(_: CGFloat) {}

  func close() { close(then: nil) }

  func close(then done: (@MainActor () -> Void)?) {
    guard let presenter = (navigationController ?? self).presentingViewController else {
      done?()
      return
    }
    presenter.dismiss(animated: true) { done?() }
  }
}
#endif
