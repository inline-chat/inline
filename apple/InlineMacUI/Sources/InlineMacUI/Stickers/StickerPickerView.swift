import AppKit
import Combine
import InlineKit
import InlineProtocol
import InlineStickers
import StickerMedia

/// Picks a sticker: favorites, what was used last and every pack, with search on top and the packs
/// along the bottom.
@MainActor
public final class StickerPickerView: NSView {
  public var onSelect: ((InlineProtocol.Sticker) -> Void)?
  /// Opens a pack, or the list of them.
  public var onOpen: ((StickerSheetPage) -> Void)?
  public var onClose: (() -> Void)?

  private enum Layout {
    static let searchBarHeight: CGFloat = 44
    static let packBarHeight: CGFloat = 40
    static let headerHeight: CGFloat = 28
    static let inset: CGFloat = 12
    static let columns = 4
    static let spacing: CGFloat = 4
  }

  private let store = StickerLibraryStore.shared
  private let searchField = NSSearchField()
  private let scrollView = NSScrollView()
  private let grid = StickerGridView()
  private let gridLayout = NSCollectionViewFlowLayout()
  private let packBar = StickerPackBar()
  private let emptyLabel = NSTextField(wrappingLabelWithString: "")
  private let emptyButton = NSButton(title: String(localized: "Add Stickers"), target: nil, action: nil)
  private let preview = StickerPreviewView()

  private var sections: [StickerPickerSection] = []
  private var highlighted: IndexPath?
  private var observers: [AnyCancellable] = []

  public init() {
    super.init(frame: .zero)
    setup()
    store.$shelf.removeDuplicates().sink { [weak self] in self?.update($0) }.store(in: &observers)
    store.refresh()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override public var isFlipped: Bool { true }

  /// Puts the cursor in the search field.
  public func focusSearch() { window?.makeFirstResponder(searchField) }

  private var isSearching: Bool {
    !searchField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  // MARK: Setup

  private func setup() {
    searchField.placeholderString = String(localized: "Search Stickers")
    searchField.sendsSearchStringImmediately = true
    searchField.delegate = self
    addSubview(searchField)

    gridLayout.minimumInteritemSpacing = Layout.spacing
    gridLayout.minimumLineSpacing = Layout.spacing
    gridLayout.sectionInset = NSEdgeInsets(top: 0, left: Layout.inset, bottom: 8, right: Layout.inset)
    grid.collectionViewLayout = gridLayout
    grid.backgroundColors = [.clear]
    grid.dataSource = self
    grid.delegate = self
    grid.register(StickerGridItem.self, forItemWithIdentifier: StickerGridItem.identifier)
    grid.register(
      StickerGridHeader.self, forSupplementaryViewOfKind: NSCollectionView.elementKindSectionHeader,
      withIdentifier: StickerGridHeader.identifier
    )
    grid.onHover = { [weak self] in self?.highlight($0) }
    grid.menuFor = { [weak self] in self?.menu(at: $0) }
    grid.addGestureRecognizer(NSClickGestureRecognizer(target: self, action: #selector(clicked)))
    let press = NSPressGestureRecognizer(target: self, action: #selector(pressed))
    press.minimumPressDuration = 0.3
    press.allowableMovement = 1000
    grid.addGestureRecognizer(press)

    scrollView.drawsBackground = false
    scrollView.hasVerticalScroller = true
    scrollView.scrollerStyle = .overlay
    scrollView.autohidesScrollers = true
    scrollView.documentView = grid
    scrollView.contentView.postsBoundsChangedNotifications = true
    NotificationCenter.default.publisher(for: NSView.boundsDidChangeNotification, object: scrollView.contentView)
      .sink { [weak self] _ in MainActor.assumeIsolated { self?.markCurrentPack() } }
      .store(in: &observers)
    addSubview(scrollView)

    packBar.onSelect = { [weak self] in self?.scroll(to: $0) }
    packBar.onManage = { [weak self] in self?.onOpen?(.packs) }
    packBar.menuFor = { [weak self] in self?.packMenu($0) }
    addSubview(packBar)

    emptyLabel.alignment = .center
    emptyLabel.textColor = .secondaryLabelColor
    emptyLabel.isSelectable = false
    addSubview(emptyLabel)
    emptyButton.target = self
    emptyButton.action = #selector(addStickers)
    addSubview(emptyButton)

    preview.isHidden = true
    addSubview(preview)
  }

  override public func layout() {
    super.layout()
    searchField.frame = NSRect(
      x: Layout.inset, y: (Layout.searchBarHeight - 24) / 2, width: bounds.width - Layout.inset * 2, height: 24
    )
    let gridHeight = max(0, bounds.height - Layout.searchBarHeight - Layout.packBarHeight)
    scrollView.frame = NSRect(x: 0, y: Layout.searchBarHeight, width: bounds.width, height: gridHeight)
    packBar.frame = NSRect(
      x: 0, y: bounds.height - Layout.packBarHeight, width: bounds.width, height: Layout.packBarHeight
    )
    let across = bounds.width - Layout.inset * 2 - Layout.spacing * CGFloat(Layout.columns - 1)
    let side = floor(across / CGFloat(Layout.columns))
    if side > 0, gridLayout.itemSize.width != side {
      gridLayout.itemSize = NSSize(width: side, height: side)
      gridLayout.invalidateLayout()
    }
    let labelHeight = emptyLabel.sizeThatFits(NSSize(width: bounds.width - 48, height: 200)).height
    let middle = scrollView.frame.midY
    emptyLabel.frame = NSRect(x: 24, y: middle - labelHeight - 6, width: bounds.width - 48, height: labelHeight)
    let button = emptyButton.fittingSize
    emptyButton.frame = NSRect(x: (bounds.width - button.width) / 2, y: middle + 6, width: button.width, height: button.height)
    preview.frame = bounds
  }

  // MARK: Contents

  private func update(_ shelf: StickerShelf) {
    let next = isSearching ? shelf.results(for: searchField.stringValue) : shelf.sections
    if next != sections {
      let selected = highlighted.flatMap { sticker(at: $0) }
      sections = next
      highlighted = nil
      grid.reloadData()
      if isSearching {
        highlight(next.isEmpty ? nil : IndexPath(item: 0, section: 0))
      } else if let selected {
        for (section, contents) in next.enumerated() {
          if let item = contents.stickers.firstIndex(where: { $0.id == selected.id }) {
            highlight(IndexPath(item: item, section: section))
            break
          }
        }
      }
    }
    if !isSearching { packBar.show(sections) }
    markCurrentPack()

    let isEmpty = sections.isEmpty
    emptyLabel.stringValue = isSearching
      ? String(localized: "No stickers found")
      : shelf.packs.isEmpty
      ? String(localized: "Your stickers show up here. Import a pack from Telegram or make your own.")
      : String(localized: "Getting your stickers…")
    emptyLabel.isHidden = !isEmpty
    emptyButton.isHidden = !isEmpty || isSearching || !shelf.packs.isEmpty
    needsLayout = true
  }

  private func sticker(at path: IndexPath) -> InlineProtocol.Sticker? {
    guard sections.indices.contains(path.section), sections[path.section].stickers.indices.contains(path.item) else { return nil }
    return sections[path.section].stickers[path.item]
  }

  private func scroll(to kind: StickerPickerSection.Kind) {
    if isSearching {
      searchField.stringValue = ""
      update(store.shelf)
    }
    guard let section = sections.firstIndex(where: { $0.kind == kind }) else { return }
    layoutSubtreeIfNeeded()
    guard let header = gridLayout.layoutAttributesForSupplementaryView(
      ofKind: NSCollectionView.elementKindSectionHeader, at: IndexPath(item: 0, section: section)
    ) else { return }
    let lowest = max(0, grid.frame.height - scrollView.contentView.bounds.height)
    scrollView.contentView.scroll(to: NSPoint(x: 0, y: min(header.frame.minY, lowest)))
    scrollView.reflectScrolledClipView(scrollView.contentView)
    packBar.current = kind
  }

  private func markCurrentPack() {
    guard !isSearching else {
      packBar.current = nil
      return
    }
    let top = scrollView.contentView.bounds.minY + Layout.headerHeight
    let section = sections.indices.last { section in
      let header = gridLayout.layoutAttributesForSupplementaryView(
        ofKind: NSCollectionView.elementKindSectionHeader, at: IndexPath(item: 0, section: section)
      )
      return (header?.frame.minY ?? .infinity) <= top
    }
    packBar.current = section.map { sections[$0].kind } ?? sections.first?.kind
  }

  // MARK: Picking

  private func highlight(_ path: IndexPath?) {
    guard path != highlighted else { return }
    (highlighted.flatMap(grid.item) as? StickerGridItem)?.isMarked = false
    highlighted = path
    (path.flatMap(grid.item) as? StickerGridItem)?.isMarked = true
  }

  private func select(_ path: IndexPath?) {
    guard let sticker = path.flatMap(sticker(at:)) else { return }
    onSelect?(sticker)
  }

  @objc private func clicked(_ gesture: NSGestureRecognizer) {
    select(grid.indexPathForItem(at: gesture.location(in: grid)))
  }

  /// Holding a sticker shows it large; moving on shows the one under the pointer.
  @objc private func pressed(_ gesture: NSGestureRecognizer) {
    switch gesture.state {
    case .began, .changed:
      let path = grid.indexPathForItem(at: gesture.location(in: grid))
      highlight(path)
      if let sticker = path.flatMap(sticker(at:)) {
        preview.show(sticker)
        preview.isHidden = false
      }
    default:
      preview.isHidden = true
      preview.show(nil)
    }
  }

  @objc private func addStickers() { onOpen?(.packs) }

  private func move(_ command: Selector) -> Bool {
    guard let first = sections.first, !first.stickers.isEmpty else { return false }
    guard let from = highlighted else {
      guard command == #selector(moveDown) else { return false }
      reveal(IndexPath(item: 0, section: 0))
      return true
    }
    let count = sections[from.section].stickers.count
    var to = from
    switch command {
    case #selector(moveLeft):
      to = from.item > 0
        ? IndexPath(item: from.item - 1, section: from.section)
        : from.section > 0 ? IndexPath(item: sections[from.section - 1].stickers.count - 1, section: from.section - 1) : from
    case #selector(moveRight):
      to = from.item + 1 < count
        ? IndexPath(item: from.item + 1, section: from.section)
        : from.section + 1 < sections.count ? IndexPath(item: 0, section: from.section + 1) : from
    case #selector(moveUp):
      if from.item >= Layout.columns {
        to.item -= Layout.columns
      } else if from.section > 0 {
        let above = sections[from.section - 1].stickers.count
        let row = (above - 1) / Layout.columns * Layout.columns
        to = IndexPath(item: min(row + from.item, above - 1), section: from.section - 1)
      }
    case #selector(moveDown):
      if from.item / Layout.columns < (count - 1) / Layout.columns {
        to.item = min(from.item + Layout.columns, count - 1)
      } else if from.section + 1 < sections.count {
        let column = from.item % Layout.columns
        to = IndexPath(item: min(column, sections[from.section + 1].stickers.count - 1), section: from.section + 1)
      }
    default: return false
    }
    reveal(to)
    return true
  }

  private func reveal(_ path: IndexPath) {
    if let frame = gridLayout.layoutAttributesForItem(at: path)?.frame {
      grid.scrollToVisible(frame.insetBy(dx: 0, dy: -Layout.headerHeight))
    }
    highlight(path)
  }

  // MARK: Menus

  private func menu(at path: IndexPath) -> NSMenu? {
    guard let sticker = sticker(at: path) else { return nil }
    let menu = NSMenu()
    let isFavorite = store.shelf.isFavorite(sticker.id)
    menu.addItem(StickerMenuItem(
      isFavorite ? String(localized: "Remove from Favorites") : String(localized: "Add to Favorites"),
      symbol: isFavorite ? "star.slash" : "star"
    ) { [store] in Task { try? await store.setFavorite(sticker, !isFavorite) } })
    if sections[path.section].kind == .recents {
      menu.addItem(StickerMenuItem(String(localized: "Remove from Recently Used"), symbol: "clock.badge.xmark") { [store] in
        Task { try? await store.removeRecent(sticker.id) }
      })
    }
    if sticker.packID != 0 {
      menu.addItem(StickerMenuItem(String(localized: "View Pack"), symbol: "square.grid.2x2") { [weak self] in
        self?.onOpen?(.packID(sticker.packID))
      })
    }
    return menu
  }

  private func packMenu(_ packID: Int64) -> NSMenu {
    let menu = NSMenu()
    menu.addItem(StickerMenuItem(String(localized: "View Pack"), symbol: "square.grid.2x2") { [weak self] in
      self?.onOpen?(.packID(packID))
    })
    menu.addItem(StickerMenuItem(String(localized: "Remove Pack"), symbol: "minus.circle") { [store] in
      Task { try? await store.remove(packID: packID) }
    })
    return menu
  }
}

extension StickerPickerView: NSSearchFieldDelegate {
  public func controlTextDidChange(_: Notification) { update(store.shelf) }

  public func control(_: NSControl, textView _: NSTextView, doCommandBy command: Selector) -> Bool {
    switch command {
    case #selector(insertNewline):
      select(highlighted)
      return true
    case #selector(cancelOperation):
      if isSearching {
        searchField.stringValue = ""
        update(store.shelf)
      } else {
        onClose?()
      }
      return true
    // While text is being edited, the arrows across move through it.
    case #selector(moveLeft), #selector(moveRight):
      return highlighted != nil && !isSearching && move(command)
    default:
      return move(command)
    }
  }
}

extension StickerPickerView: NSCollectionViewDataSource, NSCollectionViewDelegateFlowLayout {
  public func numberOfSections(in _: NSCollectionView) -> Int { sections.count }

  public func collectionView(_: NSCollectionView, numberOfItemsInSection section: Int) -> Int {
    sections[section].stickers.count
  }

  public func collectionView(_ view: NSCollectionView, itemForRepresentedObjectAt path: IndexPath) -> NSCollectionViewItem {
    let item = view.makeItem(withIdentifier: StickerGridItem.identifier, for: path)
    if let item = item as? StickerGridItem, let sticker = sticker(at: path) {
      item.show(sticker) { [weak self] in self?.onSelect?(sticker) }
      item.isMarked = path == highlighted
    }
    return item
  }

  public func collectionView(
    _ view: NSCollectionView, viewForSupplementaryElementOfKind kind: NSCollectionView.SupplementaryElementKind, at path: IndexPath
  ) -> NSView {
    let header = view.makeSupplementaryView(ofKind: kind, withIdentifier: StickerGridHeader.identifier, for: path)
    if let header = header as? StickerGridHeader, sections.indices.contains(path.section) {
      let section = sections[path.section]
      header.show(title: section.title, inset: Layout.inset + 4) { [weak self] in
        if let id = section.packID { self?.onOpen?(.packID(id)) }
      }
    }
    return header
  }

  public func collectionView(
    _: NSCollectionView, layout _: NSCollectionViewLayout, referenceSizeForHeaderInSection section: Int
  ) -> NSSize {
    NSSize(width: bounds.width, height: sections[section].title.isEmpty ? 4 : Layout.headerHeight)
  }
}
