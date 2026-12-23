#if os(iOS)
import InlineKit
import InlineUI
import UIKit

/// What menus offer for a GIF, in the picker and in messages.
@MainActor
public enum GifMenu {
  /// `notice` hears what became of what was chosen.
  public static func elements(for gif: PickableGif, notice: @escaping (GifNotice) -> Void) -> [UIMenuElement] {
    GifActions.actions(for: gif).map { element($0, notice) }
  }

  public static func elements(for message: Message, video: Video?, notice: @escaping (GifNotice) -> Void) -> [UIMenuElement] {
    GifActions.actions(for: message, video: video).map { element($0, notice) }
  }

  private static func element(_ action: GifAction, _ notice: @escaping (GifNotice) -> Void) -> UIMenuElement {
    let image = action.symbol.isEmpty ? nil : UIImage(systemName: action.symbol)
    guard action.choices.isEmpty else {
      return UIMenu(title: action.title, image: image, children: action.choices.map { element($0, notice) })
    }
    return UIAction(title: action.title, image: image) { _ in
      Task { if let result = await action.run() { notice(result) } }
    }
  }
}

final class GifCell: UICollectionViewCell {
  static let identifier = "GifCell"

  private let gif = GifTileView(frame: .zero)

  override init(frame: CGRect) {
    super.init(frame: frame)
    contentView.addSubview(gif)
    isAccessibilityElement = true
    accessibilityTraits = .button
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ value: PickableGif?) {
    gif.show(value)
    accessibilityLabel = value?.spokenName
  }

  /// Cells that were scrolled away stay in the window, hidden.
  var isOnScreen = true { didSet { gif.isOnScreen = isOnScreen } }

  override func prepareForReuse() {
    super.prepareForReuse()
    show(nil)
  }

  override var isHighlighted: Bool {
    didSet {
      UIView.animate(withDuration: 0.15, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
        self.gif.alpha = self.isHighlighted ? 0.7 : 1
      }
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    gif.frame = contentView.bounds
  }
}

/// A section's title, with a button for the rest of it.
final class GifHeader: UICollectionReusableView {
  static let identifier = "GifHeader"

  private let label = UILabel()
  private let button = UIButton(type: .system)
  private var inset: CGFloat = 0
  private var press: () -> Void = {}

  override init(frame: CGRect) {
    super.init(frame: frame)
    label.font = .systemFont(ofSize: 13, weight: .semibold)
    label.textColor = .secondaryLabel
    label.accessibilityTraits = .header
    addSubview(label)
    button.titleLabel?.font = .systemFont(ofSize: 13, weight: .medium)
    button.addAction(UIAction { [weak self] _ in self?.press() }, for: .primaryActionTriggered)
    addSubview(button)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ section: GifPickerSection, inset: CGFloat, press: @escaping () -> Void) {
    label.text = section.title
    button.isHidden = section.more == nil
    UIView.performWithoutAnimation { button.setTitle(section.more?.title, for: .normal) }
    self.inset = inset
    self.press = press
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let more = button.isHidden ? 0 : button.intrinsicContentSize.width
    let isRightToLeft = effectiveUserInterfaceLayoutDirection == .rightToLeft
    let width = max(0, bounds.width - inset * 2 - more - 8)
    label.frame = CGRect(x: isRightToLeft ? bounds.width - inset - width : inset, y: 0, width: width, height: bounds.height)
    button.frame = CGRect(
      x: isRightToLeft ? inset : bounds.width - inset - more, y: 0, width: more, height: bounds.height
    )
  }
}

/// Looks like a search field, and opens the search: the keyboard's own place is taken.
final class GifSearchButton: UIControl {
  private let icon = UIImageView(image: UIImage(systemName: "magnifyingglass"))
  private let label = UILabel()

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .tertiarySystemFill
    layer.cornerRadius = 18
    layer.cornerCurve = .continuous
    icon.tintColor = .secondaryLabel
    icon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 14, weight: .medium)
    icon.contentMode = .center
    label.font = .systemFont(ofSize: 16)
    label.textColor = .secondaryLabel
    addSubview(icon)
    addSubview(label)
    isAccessibilityElement = true
    accessibilityTraits = .searchField
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ prompt: String) {
    guard label.text != prompt else { return }
    label.text = prompt
    accessibilityLabel = prompt
  }

  override var isHighlighted: Bool { didSet { alpha = isHighlighted ? 0.6 : 1 } }

  override func layoutSubviews() {
    super.layoutSubviews()
    let isRightToLeft = effectiveUserInterfaceLayoutDirection == .rightToLeft
    icon.frame = CGRect(x: isRightToLeft ? bounds.width - 34 : 10, y: 0, width: 24, height: bounds.height)
    label.frame = CGRect(x: isRightToLeft ? 12 : 38, y: 0, width: max(0, bounds.width - 50), height: bounds.height)
  }
}

/// What there is to say about KLIPY after the GIFs: that it can be turned on, or that it failed.
final class GifPickerNote: UIView {
  var onPress: (() -> Void)?

  private let title = UILabel()
  private let text = UILabel()
  private let button = UIButton(configuration: .tinted())

  override init(frame: CGRect) {
    super.init(frame: frame)
    title.font = .systemFont(ofSize: 15, weight: .semibold)
    title.textAlignment = .center
    text.font = .preferredFont(forTextStyle: .footnote)
    text.textColor = .secondaryLabel
    text.textAlignment = .center
    text.numberOfLines = 0
    button.configuration?.cornerStyle = .capsule
    button.configuration?.buttonSize = .small
    button.addAction(UIAction { [weak self] _ in self?.onPress?() }, for: .primaryActionTriggered)
    [title, text, button].forEach(addSubview)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ note: GifPickerModel.Note?) {
    isHidden = note == nil
    switch note {
    case .offersKlipy:
      title.text = String(localized: "More GIFs from KLIPY")
      text.text = RemoteVideoConsent.klipyExplanation
      button.configuration?.title = String(localized: "Turn On KLIPY")
    case let .klipyFailed(why):
      title.text = nil
      text.text = why
      button.configuration?.title = String(localized: "Try Again")
    case nil: break
    }
    title.isHidden = title.text == nil
    setNeedsLayout()
  }

  private var titleHeight: CGFloat { title.isHidden ? 0 : ceil(title.intrinsicContentSize.height) + 4 }

  private func textHeight(_ width: CGFloat) -> CGFloat {
    ceil(text.sizeThatFits(CGSize(width: max(0, width - 64), height: .greatestFiniteMagnitude)).height)
  }

  func height(for width: CGFloat) -> CGFloat {
    isHidden ? 0 : 16 + titleHeight + textHeight(width) + 12 + button.intrinsicContentSize.height + 20
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let width = max(0, bounds.width - 64)
    title.frame = CGRect(x: 32, y: 16, width: width, height: titleHeight)
    text.frame = CGRect(x: 32, y: 16 + titleHeight, width: width, height: textHeight(bounds.width))
    let size = button.intrinsicContentSize
    button.frame = CGRect(x: (bounds.width - size.width) / 2, y: text.frame.maxY + 12, width: size.width, height: size.height)
  }
}

/// One GIF, large, while it is held.
final class GifPreviewController: UIViewController {
  private let gif: PickableGif

  init(_ gif: PickableGif) {
    self.gif = gif
    super.init(nibName: nil, bundle: nil)
    let shape = min(max(gif.shape, 0.5), 2.5)
    preferredContentSize = shape > 1 ? CGSize(width: 300, height: 300 / shape) : CGSize(width: 300 * shape, height: 300)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override func loadView() {
    let tile = GifTileView(frame: CGRect(origin: .zero, size: preferredContentSize))
    tile.show(gif)
    view = tile
  }
}
#endif
