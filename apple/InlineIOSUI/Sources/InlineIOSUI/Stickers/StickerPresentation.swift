#if os(iOS)
import InlineKit
import InlineProtocol
import InlineStickers
import SwiftUI
import UIKit

/// The sticker and GIF pickers in the keyboard's place, one at a time.
@MainActor
public final class StickerKeyboardView: UIInputView {
  public enum Tab: String, CaseIterable, Sendable {
    case stickers, gifs

    /// The ones that are turned on, in the order they are shown.
    public static var enabled: [Tab] {
      allCases.filter {
        switch $0 {
        case .stickers: ExperimentalFeatureFlags.stickersEnabled
        case .gifs: ExperimentalFeatureFlags.gifsEnabled
        }
      }
    }

    public var title: String {
      switch self {
      case .stickers: String(localized: "Stickers")
      case .gifs: String(localized: "GIFs")
      }
    }
  }

  /// As tall as the keyboard it stands in for, but never most of a low window.
  public var height: CGFloat {
    didSet { if height != oldValue { invalidateIntrinsicContentSize() } }
  }

  private static let barHeight: CGFloat = 44
  private static let tabKey = "stickerKeyboardTab"

  private let stickers: StickerPickerActions
  private let gifs: GifPickerActions
  private let tabs: [Tab]
  private lazy var bar = UISegmentedControl(items: tabs.map(\.title))
  private lazy var stickerPicker = StickerPickerView(showsPacks: true, actions: stickers)
  private lazy var gifPicker = GifPickerView(actions: gifs)
  private var shown: UIView?

  public init(height: CGFloat, tabs: [Tab] = Tab.enabled, stickers: StickerPickerActions, gifs: GifPickerActions) {
    self.height = height
    self.tabs = tabs
    self.stickers = stickers
    self.gifs = gifs
    super.init(frame: CGRect(x: 0, y: 0, width: 0, height: height), inputViewStyle: .keyboard)
    allowsSelfSizing = true
    translatesAutoresizingMaskIntoConstraints = false
    if tabs.count > 1 {
      // The picker someone used last is the one they get.
      let last = UserDefaults.standard.string(forKey: Self.tabKey)
      bar.selectedSegmentIndex = tabs.firstIndex { $0.rawValue == last } ?? 0
      bar.addAction(UIAction { [weak self] _ in self?.tabChanged() }, for: .valueChanged)
      addSubview(bar)
    }
    showTab()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override public var intrinsicContentSize: CGSize { CGSize(width: UIView.noIntrinsicMetric, height: min(height, highest)) }

  private var highest: CGFloat { (window?.windowScene?.coordinateSpace.bounds.height ?? .infinity) * 0.55 }

  private var tab: Tab { tabs.isEmpty ? .stickers : tabs[max(bar.selectedSegmentIndex, 0)] }

  private func tabChanged() {
    UserDefaults.standard.set(tab.rawValue, forKey: Self.tabKey)
    showTab()
  }

  private func showTab() {
    shown?.removeFromSuperview()
    let next: UIView = switch tab {
    case .stickers: stickerPicker
    case .gifs: gifPicker
    }
    shown = next
    addSubview(next)
    setNeedsLayout()
  }

  override public func didMoveToWindow() {
    super.didMoveToWindow()
    invalidateIntrinsicContentSize()
  }

  override public func layoutSubviews() {
    super.layoutSubviews()
    // Alone, a picker reaches the bottom edge, and keeps its last row above the home indicator itself.
    let below = tabs.count > 1 ? Self.barHeight + safeAreaInsets.bottom : 0
    shown?.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, bounds.height - below))
    let width = min(bounds.width - 24, 280)
    bar.frame = CGRect(x: (bounds.width - width) / 2, y: bounds.height - below + 6, width: width, height: 32)
    // The width changes when the device turns.
    if intrinsicContentSize.height != bounds.height { invalidateIntrinsicContentSize() }
  }

  override public func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    setNeedsLayout()
  }
}

/// Finds a sticker by a word or an emoji.
@MainActor
public final class StickerSearchController: UIViewController, UISearchBarDelegate {
  private let bar = UISearchBar()
  private let picker: StickerPickerView

  public init(actions: StickerPickerActions) {
    picker = StickerPickerView(showsPacks: false, actions: actions)
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override public func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    bar.placeholder = String(localized: "Search Stickers")
    bar.searchBarStyle = .minimal
    bar.showsCancelButton = true
    bar.autocorrectionType = .no
    bar.delegate = self
    [bar, picker].forEach {
      $0.translatesAutoresizingMaskIntoConstraints = false
      view.addSubview($0)
    }
    NSLayoutConstraint.activate([
      bar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
      bar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 4),
      bar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -4),
      picker.topAnchor.constraint(equalTo: bar.bottomAnchor),
      picker.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      picker.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      picker.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
    ])
  }

  override public func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    bar.becomeFirstResponder()
  }

  public func searchBar(_: UISearchBar, textDidChange text: String) { picker.query = text }
  public func searchBarSearchButtonClicked(_ bar: UISearchBar) { bar.resignFirstResponder() }
  public func searchBarCancelButtonClicked(_: UISearchBar) { dismiss(animated: true) }
}

@MainActor
public enum StickerSheetPresenter {
  /// Opens sticker packs. `send` is given where a sticker can be sent.
  public static func present(
    _ page: StickerSheetPage, from presenter: UIViewController?, send: ((InlineProtocol.Sticker) -> Void)? = nil
  ) {
    guard ExperimentalFeatureFlags.stickersEnabled, let presenter else { return }
    let controller = UIHostingController(rootView: AnyView(EmptyView()))
    controller.rootView = AnyView(StickerSheet(page, send: send) { [weak controller] in
      controller?.dismiss(animated: true)
    })
    if let sheet = controller.sheetPresentationController {
      let opensAPack = switch page {
      case .pack, .packID: true
      default: false
      }
      sheet.detents = opensAPack ? [.medium(), .large()] : [.large()]
      sheet.prefersGrabberVisible = true
    }
    presenter.present(controller, animated: true)
  }
}
#endif
