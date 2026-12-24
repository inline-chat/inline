import AppKit
import Combine
import InlineKit
import InlineProtocol
import InlineUI

/// Picks a GIF: the user's own, Inline's and, unless they turned it off, KLIPY's, with one search over the last two.
@MainActor
public final class GifPickerView: NSView {
  public var onSelect: ((PickableGif) -> Void)?
  public var onClose: (() -> Void)?
  /// Shows what became of a change that takes a while.
  public var onNotice: ((GifNotice) -> Void)?

  private enum Layout {
    static let searchBarHeight: CGFloat = 44
    static let inset: CGFloat = 12
    static let metrics = GifGrid.Metrics(rowHeight: 92, spacing: 4, inset: inset, headerHeight: 28)
  }

  private let model: GifPickerModel
  private let searchField = NSSearchField()
  private let scrollView = NSScrollView()
  private let collection = StickerGridView()
  private let gridLayout = GifCollectionLayout()
  private let note = GifPickerNote()
  private let emptyLabel = NSTextField(wrappingLabelWithString: "")
  private let emptyButton = NSButton(title: String(localized: "Try Again"), target: nil, action: nil)
  private let spinner = NSProgressIndicator()

  private var sections: [GifPickerSection] = []
  /// The words `sections` are for.
  private var words = ""
  private var highlighted: IndexPath?
  private var observers: [AnyCancellable] = []

  public convenience init() { self.init(model: GifPickerModel()) }

  init(model: GifPickerModel) {
    self.model = model
    super.init(frame: .zero)
    setup()
    model.objectWillChange.receive(on: DispatchQueue.main)
      .sink { [weak self] _ in MainActor.assumeIsolated { self?.update() } }
      .store(in: &observers)
    update()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  override public var isFlipped: Bool { true }

  /// Puts the cursor in the search field.
  public func focusSearch() { window?.makeFirstResponder(searchField) }

  // MARK: Setup

  private func setup() {
    searchField.sendsSearchStringImmediately = true
    searchField.delegate = self
    addSubview(searchField)

    collection.collectionViewLayout = gridLayout
    collection.backgroundColors = [.clear]
    collection.dataSource = self
    collection.delegate = self
    collection.register(GifGridItem.self, forItemWithIdentifier: GifGridItem.identifier)
    collection.register(
      GifGridHeader.self, forSupplementaryViewOfKind: GifCollectionLayout.headerKind, withIdentifier: GifGridHeader.identifier
    )
    collection.onHover = { [weak self] in self?.highlight($0) }
    collection.menuFor = { [weak self] in self?.menu(at: $0) }
    collection.addGestureRecognizer(NSClickGestureRecognizer(target: self, action: #selector(clicked)))
    collection.addSubview(note)
    note.onPress = { [weak self] in
      guard let model = self?.model else { return }
      if model.note == .offersKlipy { model.turnOnKlipy() } else { model.tryAgain() }
    }

    scrollView.drawsBackground = false
    scrollView.hasVerticalScroller = true
    scrollView.scrollerStyle = .overlay
    scrollView.autohidesScrollers = true
    scrollView.documentView = collection
    scrollView.contentView.postsBoundsChangedNotifications = true
    NotificationCenter.default.publisher(for: NSView.boundsDidChangeNotification, object: scrollView.contentView)
      .sink { [weak self] _ in MainActor.assumeIsolated { self?.loadMoreIfNeeded() } }
      .store(in: &observers)
    addSubview(scrollView)

    emptyLabel.alignment = .center
    emptyLabel.textColor = .secondaryLabelColor
    emptyLabel.isSelectable = false
    addSubview(emptyLabel)
    emptyButton.target = self
    emptyButton.action = #selector(tryAgain)
    addSubview(emptyButton)
    spinner.style = .spinning
    spinner.controlSize = .small
    spinner.isDisplayedWhenStopped = false
    addSubview(spinner)
  }

  override public func layout() {
    super.layout()
    searchField.frame = NSRect(
      x: Layout.inset, y: (Layout.searchBarHeight - 24) / 2, width: bounds.width - Layout.inset * 2, height: 24
    )
    scrollView.frame = NSRect(
      x: 0, y: Layout.searchBarHeight, width: bounds.width, height: max(0, bounds.height - Layout.searchBarHeight)
    )
    arrange()

    let labelHeight = emptyLabel.sizeThatFits(NSSize(width: bounds.width - 48, height: 200)).height
    let free = scrollView.frame.height - note.height(for: bounds.width)
    let middle = scrollView.frame.minY + free / 2
    emptyLabel.frame = NSRect(x: 24, y: middle - labelHeight / 2 - (emptyButton.isHidden ? 0 : 16), width: bounds.width - 48, height: labelHeight)
    let button = emptyButton.fittingSize
    emptyButton.frame = NSRect(
      x: (bounds.width - button.width) / 2, y: emptyLabel.frame.maxY + 8, width: button.width, height: button.height
    )
    spinner.frame = NSRect(x: (bounds.width - 16) / 2, y: middle - 8, width: 16, height: 16)
  }

  /// Places the GIFs, and the note after them or at the bottom.
  private func arrange() {
    guard bounds.width > 0 else { return }
    var metrics = Layout.metrics
    let noteHeight = note.height(for: bounds.width)
    metrics.footerHeight = noteHeight
    let grid = GifGrid(sections.map { $0.gifs.map(\.shape) }, width: bounds.width, metrics: metrics)
    gridLayout.show(grid)
    note.frame = NSRect(
      x: 0, y: max(grid.footer.minY, scrollView.frame.height - noteHeight), width: bounds.width, height: noteHeight
    )
  }

  // MARK: Contents

  private func update() {
    searchField.placeholderString = model.searchPrompt
    note.show(model.note)
    let hasNewWords = model.shownWords != words
    words = model.shownWords
    if let added = model.sections.gifs(addedTo: sections) {
      collection.performBatchUpdates {
        sections = model.sections
        arrange()
        collection.insertItems(at: Set(added))
      }
    } else if model.sections != sections {
      let next = nextHighlight()
      sections = model.sections
      highlighted = nil
      collection.reloadData()
      arrange()
      highlight(next)
    }
    // Results for other words start at the top, and a search at its first GIF. More of the same ones, or a GIF just
    // saved, don't move them.
    if hasNewWords {
      scrollToTop()
      highlight(words.isEmpty || sections.isEmpty ? nil : IndexPath(item: 0, section: 0))
    }

    let isEmpty = sections.isEmpty
    if isEmpty, model.isLoading { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
    emptyLabel.stringValue = model.emptyText
    emptyLabel.isHidden = !isEmpty || model.isLoading
    emptyButton.isHidden = !isEmpty || model.isLoading || !model.canTryAgain
    needsLayout = true
    loadMoreIfNeeded()
  }

  /// Where the mark goes when `sections` become the model's for the same words. A search's first GIF is marked until
  /// someone moves to another, which then stays marked.
  private func nextHighlight() -> IndexPath? {
    let first = IndexPath(item: 0, section: 0)
    let isSearching = !words.isEmpty
    guard !model.sections.isEmpty else { return nil }
    if isSearching, sections.isEmpty || highlighted == first { return first }
    guard let marked = highlighted.flatMap(gif(at:))?.id else { return nil }
    for (section, gifs) in model.sections.map(\.gifs).enumerated() {
      if let item = gifs.firstIndex(where: { $0.id == marked }) { return IndexPath(item: item, section: section) }
    }
    return isSearching ? first : nil
  }

  private func scrollToTop() {
    scrollView.contentView.scroll(to: .zero)
    scrollView.reflectScrolledClipView(scrollView.contentView)
  }

  private func loadMoreIfNeeded() {
    let seen = scrollView.contentView.bounds
    guard seen.height > 0, gridLayout.grid.size.height - seen.maxY < seen.height else { return }
    model.loadMore()
  }

  private func gif(at path: IndexPath) -> PickableGif? {
    guard sections.indices.contains(path.section), sections[path.section].gifs.indices.contains(path.item) else { return nil }
    return sections[path.section].gifs[path.item]
  }

  // MARK: Picking

  private func highlight(_ path: IndexPath?) {
    guard path != highlighted else { return }
    (highlighted.flatMap(collection.item) as? GifGridItem)?.isMarked = false
    highlighted = path
    (path.flatMap(collection.item) as? GifGridItem)?.isMarked = true
  }

  private func select(_ path: IndexPath?) {
    guard let gif = path.flatMap(gif(at:)) else { return }
    model.noteSent(gif)
    onSelect?(gif)
  }

  @objc private func clicked(_ gesture: NSGestureRecognizer) {
    select(collection.indexPathForItem(at: gesture.location(in: collection)))
  }

  @objc private func tryAgain() { model.tryAgain() }

  private func move(_ direction: GifGrid.Direction) -> Bool {
    guard !sections.isEmpty else { return false }
    guard let from = highlighted else {
      guard direction == .down else { return false }
      reveal(IndexPath(item: 0, section: 0))
      return true
    }
    if let next = gridLayout.grid.neighbor(of: from, direction) { reveal(next) }
    return true
  }

  private func reveal(_ path: IndexPath) {
    if let frame = gridLayout.grid.frame(at: path) {
      collection.scrollToVisible(frame.insetBy(dx: 0, dy: -Layout.metrics.headerHeight))
    }
    highlight(path)
  }

  private func menu(at path: IndexPath) -> NSMenu? {
    guard let gif = gif(at: path) else { return nil }
    let menu = NSMenu()
    GifMenu.items(for: gif, notice: { [onNotice] in onNotice?($0) }).forEach(menu.addItem)
    return menu.items.isEmpty ? nil : menu
  }
}

extension GifPickerView: NSSearchFieldDelegate {
  public func controlTextDidChange(_: Notification) { model.query = searchField.stringValue }

  public func control(_: NSControl, textView _: NSTextView, doCommandBy command: Selector) -> Bool {
    switch command {
    case #selector(insertNewline):
      // Until the GIFs for the last words come, the ones on screen are for others.
      if words == model.query { select(highlighted) }
      return true
    case #selector(cancelOperation):
      if searchField.stringValue.isEmpty {
        onClose?()
      } else {
        searchField.stringValue = ""
        model.query = ""
      }
      return true
    // While text is being edited, the arrows across move through it.
    case #selector(moveLeft): return highlighted != nil && searchField.stringValue.isEmpty && move(.left)
    case #selector(moveRight): return highlighted != nil && searchField.stringValue.isEmpty && move(.right)
    case #selector(moveUp): return move(.up)
    case #selector(moveDown): return move(.down)
    default: return false
    }
  }
}

extension GifPickerView: NSCollectionViewDataSource, NSCollectionViewDelegate {
  public func numberOfSections(in _: NSCollectionView) -> Int { sections.count }

  public func collectionView(_: NSCollectionView, numberOfItemsInSection section: Int) -> Int { sections[section].gifs.count }

  public func collectionView(_ view: NSCollectionView, itemForRepresentedObjectAt path: IndexPath) -> NSCollectionViewItem {
    let item = view.makeItem(withIdentifier: GifGridItem.identifier, for: path)
    if let item = item as? GifGridItem, let gif = gif(at: path) {
      item.show(gif) { [weak self] in
        self?.model.noteSent(gif)
        self?.onSelect?(gif)
      }
      item.isMarked = path == highlighted
    }
    return item
  }

  public func collectionView(
    _: NSCollectionView, willDisplay item: NSCollectionViewItem, forRepresentedObjectAt _: IndexPath
  ) { (item as? GifGridItem)?.isOnScreen = true }

  public func collectionView(
    _: NSCollectionView, didEndDisplaying item: NSCollectionViewItem, forRepresentedObjectAt _: IndexPath
  ) { (item as? GifGridItem)?.isOnScreen = false }

  public func collectionView(
    _ view: NSCollectionView, viewForSupplementaryElementOfKind kind: NSCollectionView.SupplementaryElementKind, at path: IndexPath
  ) -> NSView {
    let header = view.makeSupplementaryView(ofKind: kind, withIdentifier: GifGridHeader.identifier, for: path)
    if let header = header as? GifGridHeader, sections.indices.contains(path.section) {
      let section = sections[path.section]
      header.show(section, inset: Layout.inset) { [weak self] in
        self?.model.toggleAll(of: section.kind)
        self?.scrollToTop()
      }
    }
    return header
  }
}
