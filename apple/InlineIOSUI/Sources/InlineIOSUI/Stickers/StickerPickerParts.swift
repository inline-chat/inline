#if os(iOS)
import InlineKit
import InlineProtocol
import InlineStickers
import StickerMedia
import UIKit

/// The actions a sticker has wherever it is shown.
@MainActor
public enum StickerMenu {
  public static func favorite(_ sticker: InlineProtocol.Sticker, isFavorite: Bool) -> UIAction {
    UIAction(
      title: isFavorite ? String(localized: "Remove from Favorite Stickers") : String(localized: "Add to Favorite Stickers"),
      image: UIImage(systemName: isFavorite ? "star.slash" : "star")
    ) { _ in Task { try? await StickerLibraryStore.shared.setFavorite(sticker, !isFavorite) } }
  }

  /// What a message's menu offers for its sticker.
  public static func messageActions(
    for sticker: InlineProtocol.Sticker, open: @escaping (StickerSheetPage) -> Void
  ) -> [UIAction] {
    guard ExperimentalFeatureFlags.stickersEnabled else { return [] }
    var actions = [favorite(sticker, isFavorite: StickerLibraryStore.shared.shelf.isFavorite(sticker.id))]
    if sticker.packID != 0 {
      actions.append(UIAction(
        title: String(localized: "View Sticker Pack"), image: UIImage(systemName: "square.grid.2x2")
      ) { _ in open(.packID(sticker.packID)) })
    }
    return actions
  }
}

final class StickerCell: UICollectionViewCell {
  static let identifier = "StickerCell"

  private let sticker = StickerView(frame: .zero)

  override init(frame: CGRect) {
    super.init(frame: frame)
    contentView.addSubview(sticker)
    isAccessibilityElement = true
    accessibilityTraits = .button
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ value: InlineProtocol.Sticker?) {
    sticker.show(value.flatMap { StickerAsset($0) })
    accessibilityLabel = value?.spokenName
  }

  /// Cells that were scrolled away stay in the window, hidden.
  var isOnScreen = true { didSet { sticker.playsWhenVisible = isOnScreen } }

  override func prepareForReuse() {
    super.prepareForReuse()
    show(nil)
  }

  override var isHighlighted: Bool {
    didSet {
      UIView.animate(withDuration: 0.15, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
        self.sticker.transform = self.isHighlighted ? CGAffineTransform(scaleX: 0.9, y: 0.9) : .identity
      }
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    sticker.bounds = CGRect(origin: .zero, size: contentView.bounds.insetBy(dx: 4, dy: 4).size)
    sticker.center = CGPoint(x: contentView.bounds.midX, y: contentView.bounds.midY)
  }
}

/// A section's title. A pack's opens it.
final class StickerHeader: UICollectionReusableView {
  static let identifier = "StickerHeader"

  private let button = UIButton(type: .system)
  private var inset: CGFloat = 0
  private var press: () -> Void = {}

  override init(frame: CGRect) {
    super.init(frame: frame)
    button.titleLabel?.font = .systemFont(ofSize: 13, weight: .semibold)
    button.titleLabel?.lineBreakMode = .byTruncatingTail
    button.contentHorizontalAlignment = .leading
    button.setTitleColor(.secondaryLabel, for: .normal)
    button.addAction(UIAction { [weak self] _ in self?.press() }, for: .primaryActionTriggered)
    addSubview(button)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(title: String, inset: CGFloat, press: @escaping () -> Void) {
    UIView.performWithoutAnimation { button.setTitle(title, for: .normal) }
    button.isHidden = title.isEmpty
    self.inset = inset
    self.press = press
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    button.frame = bounds.insetBy(dx: inset, dy: 0)
  }
}

/// The packs, with search before them and a button for managing them after.
final class StickerPackBar: UIView {
  var onSelect: ((StickerPickerSection.Kind) -> Void)?
  var onSearch: (() -> Void)? { didSet { setNeedsLayout() } }
  var onManage: (() -> Void)?

  /// The section being looked at.
  var current: StickerPickerSection.Kind? {
    didSet {
      guard current != oldValue else { return }
      for button in buttons { button.isCurrent = button.kind == current }
      if let button = buttons.first(where: \.isCurrent) {
        scrollView.scrollRectToVisible(button.frame.insetBy(dx: -44, dy: 0), animated: true)
      }
    }
  }

  private static let side: CGFloat = 38
  private let scrollView = UIScrollView()
  private let search = StickerPackButton(kind: nil, title: String(localized: "Search Stickers"))
  private let manage = StickerPackButton(kind: nil, title: String(localized: "Manage Stickers"))
  private var buttons: [StickerPackButton] = []
  private var shown: [Contents] = []

  private struct Contents: Equatable {
    let kind: StickerPickerSection.Kind
    let title: String
    let cover: InlineProtocol.Sticker?
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    scrollView.showsHorizontalScrollIndicator = false
    addSubview(scrollView)
    search.show(symbol: "magnifyingglass")
    search.onPress = { [weak self] in self?.onSearch?() }
    addSubview(search)
    manage.show(symbol: "plus")
    manage.onPress = { [weak self] in self?.onManage?() }
    addSubview(manage)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(_ sections: [StickerPickerSection]) {
    let next = sections.map { Contents(kind: $0.kind, title: $0.title, cover: $0.cover) }
    guard next != shown else { return }
    shown = next
    buttons.forEach { $0.removeFromSuperview() }
    buttons = next.map { contents in
      let button = StickerPackButton(kind: contents.kind, title: contents.title)
      switch contents.kind {
      case .favorites: button.show(symbol: "star")
      case .recents: button.show(symbol: "clock")
      case .pack, .results: button.show(sticker: contents.cover)
      }
      button.isCurrent = contents.kind == current
      button.onPress = { [weak self] in self?.onSelect?(contents.kind) }
      scrollView.addSubview(button)
      return button
    }
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let y = (bounds.height - Self.side) / 2
    search.isHidden = onSearch == nil
    search.frame = CGRect(x: 8, y: y, width: Self.side, height: Self.side)
    manage.frame = CGRect(x: bounds.width - Self.side - 8, y: y, width: Self.side, height: Self.side)
    let left = search.isHidden ? 0 : search.frame.maxX
    scrollView.frame = CGRect(x: left, y: 0, width: max(0, manage.frame.minX - left - 4), height: bounds.height)
    var x: CGFloat = 6
    for button in buttons {
      button.frame = CGRect(x: x, y: y, width: Self.side, height: Self.side)
      x += Self.side + 6
    }
    scrollView.contentSize = CGSize(width: x, height: bounds.height)
  }
}

private final class StickerPackButton: UIButton {
  let kind: StickerPickerSection.Kind?
  var onPress: () -> Void = {}
  var isCurrent = false { didSet { if isCurrent != oldValue { restyle() } } }

  private let sticker = StickerView(frame: .zero)

  init(kind: StickerPickerSection.Kind?, title: String) {
    self.kind = kind
    super.init(frame: .zero)
    layer.cornerRadius = 10
    layer.cornerCurve = .continuous
    accessibilityLabel = title
    sticker.playsWhenVisible = false
    addAction(UIAction { [weak self] _ in self?.onPress() }, for: .primaryActionTriggered)
    restyle()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  func show(symbol: String) {
    setImage(UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)), for: .normal)
  }

  func show(sticker value: InlineProtocol.Sticker?) {
    addSubview(sticker)
    sticker.show(value.flatMap { StickerAsset($0) })
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    sticker.frame = bounds.insetBy(dx: 4, dy: 4)
  }

  override var isHighlighted: Bool { didSet { alpha = isHighlighted ? 0.5 : 1 } }

  private func restyle() {
    tintColor = isCurrent ? .label : .secondaryLabel
    backgroundColor = isCurrent ? .label.withAlphaComponent(0.1) : .clear
    accessibilityTraits = isCurrent ? [.button, .selected] : .button
  }
}

/// One sticker, large, while it is held.
final class StickerPreviewController: UIViewController {
  private let sticker: InlineProtocol.Sticker

  init(_ sticker: InlineProtocol.Sticker) {
    self.sticker = sticker
    super.init(nibName: nil, bundle: nil)
    preferredContentSize = CGSize(width: 240, height: 240)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override func loadView() {
    let picture = StickerView(frame: CGRect(x: 16, y: 16, width: 208, height: 208))
    picture.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    picture.show(StickerAsset(sticker))
    view = UIView(frame: CGRect(origin: .zero, size: preferredContentSize))
    view.backgroundColor = .secondarySystemBackground
    view.addSubview(picture)
  }
}

/// A row of stickers, such as the ones offered for an emoji being written.
@MainActor
public final class StickerStripView: UIView {
  public var onSelect: ((InlineProtocol.Sticker) -> Void)?

  private let gridLayout = UICollectionViewFlowLayout()
  private lazy var grid = UICollectionView(frame: .zero, collectionViewLayout: gridLayout)
  private var stickers: [InlineProtocol.Sticker] = []

  override public init(frame: CGRect) {
    super.init(frame: frame)
    gridLayout.scrollDirection = .horizontal
    gridLayout.minimumLineSpacing = 4
    gridLayout.sectionInset = UIEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)
    grid.backgroundColor = .clear
    grid.showsHorizontalScrollIndicator = false
    grid.dataSource = self
    grid.delegate = self
    grid.register(StickerCell.self, forCellWithReuseIdentifier: StickerCell.identifier)
    addSubview(grid)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  public func show(_ stickers: [InlineProtocol.Sticker]) {
    guard stickers != self.stickers else { return }
    self.stickers = stickers
    grid.reloadData()
    grid.contentOffset = .zero
  }

  override public func layoutSubviews() {
    super.layoutSubviews()
    grid.frame = bounds
    let side = max(1, bounds.height - 12)
    if gridLayout.itemSize.height != side {
      gridLayout.itemSize = CGSize(width: side, height: side)
      gridLayout.invalidateLayout()
    }
  }
}

extension StickerStripView: UICollectionViewDataSource, UICollectionViewDelegate {
  public func collectionView(_: UICollectionView, numberOfItemsInSection _: Int) -> Int { stickers.count }

  public func collectionView(_ view: UICollectionView, cellForItemAt path: IndexPath) -> UICollectionViewCell {
    let cell = view.dequeueReusableCell(withReuseIdentifier: StickerCell.identifier, for: path)
    (cell as? StickerCell)?.show(stickers[path.item])
    return cell
  }

  public func collectionView(_: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt _: IndexPath) {
    (cell as? StickerCell)?.isOnScreen = true
  }

  public func collectionView(_: UICollectionView, didEndDisplaying cell: UICollectionViewCell, forItemAt _: IndexPath) {
    (cell as? StickerCell)?.isOnScreen = false
  }

  public func collectionView(_: UICollectionView, didSelectItemAt path: IndexPath) {
    guard stickers.indices.contains(path.item) else { return }
    onSelect?(stickers[path.item])
  }
}
#endif
