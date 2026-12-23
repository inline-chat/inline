import AppKit
import InlineProtocol
import InlineStickers

/// A row of stickers, such as the ones offered for an emoji being written.
@MainActor
public final class StickerStripView: NSView {
  public var onSelect: ((InlineProtocol.Sticker) -> Void)?

  private let scrollView = NSScrollView()
  private let grid = StickerGridView()
  private let gridLayout = NSCollectionViewFlowLayout()
  private var stickers: [InlineProtocol.Sticker] = []
  private var highlighted: IndexPath?

  public init() {
    super.init(frame: .zero)
    gridLayout.scrollDirection = .horizontal
    gridLayout.minimumLineSpacing = 2
    gridLayout.sectionInset = NSEdgeInsets(top: 6, left: 6, bottom: 6, right: 6)
    grid.collectionViewLayout = gridLayout
    grid.backgroundColors = [.clear]
    grid.dataSource = self
    grid.register(StickerGridItem.self, forItemWithIdentifier: StickerGridItem.identifier)
    grid.onHover = { [weak self] in self?.highlight($0) }
    grid.addGestureRecognizer(NSClickGestureRecognizer(target: self, action: #selector(clicked)))
    scrollView.drawsBackground = false
    scrollView.hasHorizontalScroller = false
    scrollView.hasVerticalScroller = false
    scrollView.documentView = grid
    addSubview(scrollView)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { fatalError() }

  public func show(_ stickers: [InlineProtocol.Sticker]) {
    guard stickers != self.stickers else { return }
    self.stickers = stickers
    highlighted = nil
    grid.reloadData()
    scrollView.contentView.scroll(to: .zero)
  }

  override public func layout() {
    super.layout()
    let side = max(1, bounds.height - 12)
    if gridLayout.itemSize.height != side {
      gridLayout.itemSize = NSSize(width: side, height: side)
      gridLayout.invalidateLayout()
    }
    scrollView.frame = bounds
  }

  private func highlight(_ path: IndexPath?) {
    guard path != highlighted else { return }
    (highlighted.flatMap(grid.item) as? StickerGridItem)?.isMarked = false
    highlighted = path
    (path.flatMap(grid.item) as? StickerGridItem)?.isMarked = true
  }

  @objc private func clicked(_ gesture: NSGestureRecognizer) {
    guard let path = grid.indexPathForItem(at: gesture.location(in: grid)), stickers.indices.contains(path.item) else { return }
    onSelect?(stickers[path.item])
  }
}

extension StickerStripView: NSCollectionViewDataSource {
  public func collectionView(_: NSCollectionView, numberOfItemsInSection _: Int) -> Int { stickers.count }

  public func collectionView(_ view: NSCollectionView, itemForRepresentedObjectAt path: IndexPath) -> NSCollectionViewItem {
    let item = view.makeItem(withIdentifier: StickerGridItem.identifier, for: path)
    if let item = item as? StickerGridItem {
      let sticker = stickers[path.item]
      item.show(sticker) { [weak self] in self?.onSelect?(sticker) }
    }
    return item
  }
}
