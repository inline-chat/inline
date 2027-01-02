#if os(iOS)
import Combine
import InlineKit
import InlineProtocol
import InlineStickers
import StickerMedia
import UIKit

/// What someone can do with a sticker in a picker.
@MainActor
public struct StickerPickerActions {
  /// `silently` is for sending without a sound.
  public var send: (InlineProtocol.Sticker, _ silently: Bool) -> Void
  /// Opens a pack, or the list of them.
  public var open: (StickerSheetPage) -> Void
  /// Opens the search. Nil in the search itself.
  public var search: (() -> Void)?

  public init(
    send: @escaping (InlineProtocol.Sticker, Bool) -> Void, open: @escaping (StickerSheetPage) -> Void,
    search: (() -> Void)?
  ) {
    self.send = send
    self.open = open
    self.search = search
  }
}

/// Favorites, what was used last and every pack, with the packs along the top.
@MainActor
public final class StickerPickerView: UIView {
  /// A word or an emoji to find stickers by. Empty shows all of them.
  public var query = "" {
    didSet { if query != oldValue { update(store.shelf) } }
  }

  /// Off in search, which has no packs to jump to.
  private let showsPacks: Bool
  private let store = StickerLibraryStore.shared
  private let actions: StickerPickerActions
  private let gridLayout = UICollectionViewFlowLayout()
  private lazy var grid = UICollectionView(frame: .zero, collectionViewLayout: gridLayout)
  private let packBar = StickerPackBar()
  private let emptyLabel = UILabel()
  private let emptyButton = UIButton(configuration: .tinted())
  private var sections: [StickerPickerSection] = []
  /// The order "Recently Used" was opened in.
  private var openedRecents: [Int64] = []
  private var observer: AnyCancellable?

  private static let packBarHeight: CGFloat = 48
  private static let headerHeight: CGFloat = 32
  private static let inset: CGFloat = 12
  private static let spacing: CGFloat = 6

  public init(showsPacks: Bool, actions: StickerPickerActions) {
    self.showsPacks = showsPacks
    self.actions = actions
    super.init(frame: .zero)
    setup()
    observer = store.$shelf.removeDuplicates().sink { [weak self] in self?.update($0) }
    store.refresh()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  private func setup() {
    gridLayout.minimumInteritemSpacing = Self.spacing
    gridLayout.minimumLineSpacing = Self.spacing
    gridLayout.sectionInset = UIEdgeInsets(top: 0, left: Self.inset, bottom: 10, right: Self.inset)
    grid.backgroundColor = .clear
    grid.alwaysBounceVertical = true
    grid.keyboardDismissMode = .onDrag
    grid.dataSource = self
    grid.delegate = self
    grid.register(StickerCell.self, forCellWithReuseIdentifier: StickerCell.identifier)
    grid.register(
      StickerHeader.self, forSupplementaryViewOfKind: UICollectionView.elementKindSectionHeader,
      withReuseIdentifier: StickerHeader.identifier
    )
    addSubview(grid)

    if showsPacks {
      packBar.onSelect = { [weak self] in self?.scroll(to: $0) }
      packBar.onSearch = actions.search
      packBar.onManage = { [actions] in actions.open(.packs) }
      addSubview(packBar)
    }

    emptyLabel.font = .preferredFont(forTextStyle: .subheadline)
    emptyLabel.textColor = .secondaryLabel
    emptyLabel.textAlignment = .center
    emptyLabel.numberOfLines = 0
    addSubview(emptyLabel)
    emptyButton.configuration?.title = String(localized: "Add Stickers")
    emptyButton.configuration?.cornerStyle = .capsule
    emptyButton.addAction(UIAction { [actions] _ in actions.open(.packs) }, for: .primaryActionTriggered)
    addSubview(emptyButton)
  }

  override public func layoutSubviews() {
    super.layoutSubviews()
    let bar = showsPacks ? Self.packBarHeight : 0
    packBar.frame = CGRect(x: 0, y: 0, width: bounds.width, height: bar)
    grid.frame = CGRect(x: 0, y: bar, width: bounds.width, height: max(0, bounds.height - bar))
    grid.contentInset.bottom = safeAreaInsets.bottom

    let across = bounds.width - Self.inset * 2
    let columns = max(4, floor((across + Self.spacing) / (78 + Self.spacing)))
    let side = floor((across - Self.spacing * (columns - 1)) / columns)
    if side > 0, gridLayout.itemSize.width != side {
      gridLayout.itemSize = CGSize(width: side, height: side)
      gridLayout.invalidateLayout()
    }

    let width = max(0, bounds.width - 64)
    let height = emptyLabel.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
    let button = emptyButton.intrinsicContentSize
    let top = bar + max(16, (grid.frame.height - safeAreaInsets.bottom - height - button.height - 12) / 2)
    emptyLabel.frame = CGRect(x: 32, y: top, width: width, height: height)
    emptyButton.frame = CGRect(
      x: (bounds.width - button.width) / 2, y: top + height + 12, width: button.width, height: button.height
    )
  }

  override public func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    setNeedsLayout()
  }

  // MARK: Contents

  private var isSearching: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

  /// The picker stays open after a send, so what was just sent doesn't move the rest until the next time.
  private func steady(_ shelf: StickerShelf) -> StickerShelf {
    guard !openedRecents.isEmpty else {
      openedRecents = shelf.recents.map(\.id)
      return shelf
    }
    let place = Dictionary(openedRecents.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    var steady = shelf
    steady.recents = shelf.recents.enumerated().sorted {
      (place[$0.element.id] ?? .max, $0.offset) < (place[$1.element.id] ?? .max, $1.offset)
    }.map(\.element)
    return steady
  }

  private func update(_ latest: StickerShelf) {
    let shelf = steady(latest)
    let next = shelf.results(for: query)
    if next != sections {
      sections = next
      grid.reloadData()
    }
    if showsPacks { packBar.show(sections) }
    markCurrentPack()

    emptyLabel.text = isSearching
      ? String(localized: "No stickers found")
      : shelf.packs.isEmpty
      ? String(localized: "Your stickers show up here. Import a pack from Telegram or make your own.")
      : String(localized: "Getting your stickers…")
    emptyLabel.isHidden = !sections.isEmpty
    emptyButton.isHidden = !sections.isEmpty || isSearching || !shelf.packs.isEmpty
    setNeedsLayout()
  }

  private func sticker(at path: IndexPath) -> InlineProtocol.Sticker? {
    guard sections.indices.contains(path.section), sections[path.section].stickers.indices.contains(path.item) else { return nil }
    return sections[path.section].stickers[path.item]
  }

  private func headerTop(_ section: Int) -> CGFloat? {
    gridLayout.layoutAttributesForSupplementaryView(
      ofKind: UICollectionView.elementKindSectionHeader, at: IndexPath(item: 0, section: section)
    )?.frame.minY
  }

  private func scroll(to kind: StickerPickerSection.Kind) {
    grid.layoutIfNeeded()
    guard let section = sections.firstIndex(where: { $0.kind == kind }), let top = headerTop(section) else { return }
    let lowest = max(0, grid.contentSize.height + grid.adjustedContentInset.bottom - grid.bounds.height)
    grid.setContentOffset(CGPoint(x: 0, y: min(top, lowest)), animated: false)
    packBar.current = kind
  }

  private func markCurrentPack() {
    guard showsPacks else { return }
    let top = grid.contentOffset.y + Self.headerHeight
    let section = sections.indices.last { (headerTop($0) ?? .infinity) <= top }
    packBar.current = section.map { sections[$0].kind } ?? sections.first?.kind
  }

  // MARK: Menus

  private func menu(for sticker: InlineProtocol.Sticker, in kind: StickerPickerSection.Kind) -> UIMenu {
    let isFavorite = store.shelf.isFavorite(sticker.id)
    var items: [UIMenuElement] = [
      UIAction(title: String(localized: "Send Without Notification"), image: UIImage(systemName: "bell.slash")) { [actions] _ in
        actions.send(sticker, true)
      },
      StickerMenu.favorite(sticker, isFavorite: isFavorite),
    ]
    if kind == .recents {
      items.append(UIAction(
        title: String(localized: "Remove from Recently Used"), image: UIImage(systemName: "clock.badge.xmark")
      ) { [store] _ in Task { try? await store.removeRecent(sticker.id) } })
    }
    if sticker.packID != 0 {
      items.append(UIAction(title: String(localized: "View Pack"), image: UIImage(systemName: "square.grid.2x2")) { [actions] _ in
        actions.open(.packID(sticker.packID))
      })
    }
    return UIMenu(children: items)
  }
}

extension StickerPickerView: UICollectionViewDataSource, UICollectionViewDelegateFlowLayout {
  public func numberOfSections(in _: UICollectionView) -> Int { sections.count }

  public func collectionView(_: UICollectionView, numberOfItemsInSection section: Int) -> Int {
    sections[section].stickers.count
  }

  public func collectionView(_ view: UICollectionView, cellForItemAt path: IndexPath) -> UICollectionViewCell {
    let cell = view.dequeueReusableCell(withReuseIdentifier: StickerCell.identifier, for: path)
    (cell as? StickerCell)?.show(sticker(at: path))
    return cell
  }

  public func collectionView(
    _ view: UICollectionView, viewForSupplementaryElementOfKind kind: String, at path: IndexPath
  ) -> UICollectionReusableView {
    let header = view.dequeueReusableSupplementaryView(ofKind: kind, withReuseIdentifier: StickerHeader.identifier, for: path)
    if let header = header as? StickerHeader, sections.indices.contains(path.section) {
      let section = sections[path.section]
      header.show(title: section.title, inset: Self.inset + 4) { [actions] in
        if let id = section.packID { actions.open(.packID(id)) }
      }
    }
    return header
  }

  public func collectionView(
    _: UICollectionView, layout _: UICollectionViewLayout, referenceSizeForHeaderInSection section: Int
  ) -> CGSize {
    CGSize(width: bounds.width, height: sections[section].title.isEmpty ? 8 : Self.headerHeight)
  }

  public func collectionView(_: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt _: IndexPath) {
    (cell as? StickerCell)?.isOnScreen = true
  }

  public func collectionView(_: UICollectionView, didEndDisplaying cell: UICollectionViewCell, forItemAt _: IndexPath) {
    (cell as? StickerCell)?.isOnScreen = false
  }

  public func collectionView(_: UICollectionView, didSelectItemAt path: IndexPath) {
    guard let sticker = sticker(at: path) else { return }
    actions.send(sticker, false)
  }

  public func scrollViewDidScroll(_: UIScrollView) { markCurrentPack() }

  public func collectionView(
    _: UICollectionView, contextMenuConfigurationForItemsAt paths: [IndexPath], point _: CGPoint
  ) -> UIContextMenuConfiguration? {
    guard let path = paths.first, let sticker = sticker(at: path) else { return nil }
    let kind = sections[path.section].kind
    return UIContextMenuConfiguration(
      identifier: nil, previewProvider: { StickerPreviewController(sticker) },
      actionProvider: { [weak self] _ in self?.menu(for: sticker, in: kind) }
    )
  }
}
#endif
