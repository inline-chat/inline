import AppKit
import InlineKit
import InlineMessageLayout

/// An album's grid on the Mac: one tile per photo or video (`MessageAlbum.mediaItems`; its files
/// are rows under the grid, `MessageAlbumFilesView`), placed by `AlbumMosaic` in
/// Telegram's arrangement. The message view lays the album out as one photo the size of the
/// grid and puts this view in that photo's place; each tile is the item's own media view, so
/// loading, Quick Look, video playback and upload progress work per item.
final class MessageAlbumGridView: NSView {
  /// The grid for `album`, at most `availableWidth` wide: Telegram's arrangement in bubbles,
  /// islands (separate tiles flowing into lines) in the minimal style.
  static func mosaic(for album: MessageAlbum, availableWidth: CGFloat, style: AlbumLayoutStyle = .telegram) -> AlbumMosaic {
    let width = max(1, availableWidth)
    let grid = PixelGrid(scale: NSScreen.main?.backingScaleFactor ?? 2)
    let mosaic = AlbumMosaic.layout(
      style: style,
      aspectRatios: album.mediaItems.map(aspectRatio),
      // About Telegram's 300 × 380 box, scaled to the width.
      metrics: .init(width: width, maxHeight: width * 380 / 300, spacing: 2),
      grid: grid
    )
    guard album.hasFiles else { return mosaic }
    // A lone photo over files is at least as wide as the files' rows ask: in a bubble, inside
    // its padding less the media frame; islands sit on the line with the files.
    let padding = style == .islands
      ? 0
      : 2 * (Theme.messageBubbleContentHorizontalInset - MessageSizeCalculator.mediaFrameInset)
    let filesWidth = MessageAlbumFilesView.preferredWidth(for: album.fileItems) + padding
    return mosaic.widened(toAtLeast: min(width, filesWidth), grid: grid)
  }

  /// Width over height of an item's media; square when unknown.
  static func aspectRatio(_ item: FullMessage) -> CGFloat {
    let size: (Int?, Int?) = if let photo = item.photoInfo?.bestPhotoSize() {
      (photo.width, photo.height)
    } else if let video = item.videoInfo?.video {
      (video.width, video.height)
    } else {
      (nil, nil)
    }
    guard let width = size.0, let height = size.1, width > 0, height > 0 else { return 1 }
    return CGFloat(width) / CGFloat(height)
  }

  private enum Tile {
    case photo(NewPhotoView)
    case video(NewVideoView)

    var view: NSView {
      switch self {
        case let .photo(view): view
        case let .video(view): view
      }
    }
  }

  private var tiles: [Int64: Tile] = [:]
  private var frames: [Int64: CGRect] = [:]
  /// The media items, in order, as last configured.
  private var items: [FullMessage] = []
  /// The flash over one tile (`highlightItem`).
  private var highlightLayer: CALayer?
  /// Tiles round themselves (islands) instead of the grid rounding its outer corners.
  private var tileCornerRadius: CGFloat = 0

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.masksToBounds = true
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Tiles are placed top-down, as the mosaic reads.
  override var isFlipped: Bool { true }

  /// `roundsTop` / `roundsBottom`: whether the grid meets the bubble's top and bottom edges
  /// (nothing above it, no caption under it), so it takes the bubble's corners there.
  /// `availableWidth` is the width the size calculator laid the album out at, so the tiles fill
  /// exactly the slot it measured.
  func configure(
    album: MessageAlbum,
    availableWidth: CGFloat,
    style: AlbumLayoutStyle = .telegram,
    scrollState: MessageListScrollState,
    isRightToLeft: Bool,
    roundsTop: Bool,
    roundsBottom: Bool
  ) {
    let mosaic = Self.mosaic(for: album, availableWidth: availableWidth, style: style)
    let items = album.mediaItems
    // A view reused for another album drops a flash meant for the last one.
    if self.items.first?.message.groupedId != album.groupedId { highlightLayer?.removeAllAnimations() }
    self.items = items
    let ids = Set(items.map(\.id))
    let rebuildsTiles = mosaic.tileCornerRadius != tileCornerRadius
    tileCornerRadius = mosaic.tileCornerRadius
    for (id, tile) in tiles where !ids.contains(id) || rebuildsTiles {
      tile.view.removeFromSuperview()
      tiles[id] = nil
      frames[id] = nil
    }
    for (index, item) in items.enumerated() where index < mosaic.tiles.count {
      var frame = mosaic.tiles[index].frame
      if isRightToLeft {
        frame.origin.x = mosaic.size.width - frame.maxX
      }
      frames[item.id] = frame
      switch tile(for: item, scrollState: scrollState) {
        case let .photo(view): view.update(with: item)
        case let .video(view): view.update(with: item)
      }
    }

    let radius = max(0, Theme.messageBubbleCornerRadius - 1)
    var corners: CACornerMask = []
    // A flipped view's layer is geometry-flipped: min Y is the top there.
    let flipped = layer?.contentsAreFlipped() ?? isFlipped
    let top: CACornerMask = flipped ? [.layerMinXMinYCorner, .layerMaxXMinYCorner] : [.layerMinXMaxYCorner, .layerMaxXMaxYCorner]
    let bottom: CACornerMask = flipped ? [.layerMinXMaxYCorner, .layerMaxXMaxYCorner] : [.layerMinXMinYCorner, .layerMaxXMinYCorner]
    if tileCornerRadius == 0, roundsTop { corners.formUnion(top) }
    if tileCornerRadius == 0, roundsBottom { corners.formUnion(bottom) }
    layer?.cornerRadius = corners.isEmpty ? 0 : radius
    layer?.maskedCorners = corners
    needsLayout = true
  }

  override func layout() {
    super.layout()
    for (id, tile) in tiles {
      if let frame = frames[id] { tile.view.frame = frame }
    }
  }

  /// The photo or video under `point` (in this view), for menus and replies aimed at one item.
  func item(at point: CGPoint) -> FullMessage? {
    items.first { frames[$0.id]?.contains(point) == true }
  }

  /// The photo's tile under `point` (in this view); nil on a video or between tiles.
  func photoView(at point: CGPoint) -> NewPhotoView? {
    guard let item = item(at: point), case let .photo(view) = tiles[item.id] else { return nil }
    return view
  }

  /// Flashes a white veil over the tile showing `messageId`, as Telegram marks the item of an
  /// album that a reply or link leads to. False when no tile shows it.
  @discardableResult
  func highlightItem(messageId: Int64, fadeIn: TimeInterval, hold: TimeInterval, fadeOut: TimeInterval) -> Bool {
    guard let item = items.first(where: { $0.message.messageId == messageId }), let frame = frames[item.id],
          let layer
    else { return false }
    let veil = highlightLayer ?? {
      let veil = CALayer()
      veil.zPosition = 10
      highlightLayer = veil
      return veil
    }()
    if veil.superlayer !== layer { layer.addSublayer(veil) }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    veil.frame = frame
    veil.cornerRadius = tileCornerRadius
    veil.backgroundColor = NSColor.white.withAlphaComponent(0.5).cgColor
    veil.opacity = 0
    CATransaction.commit()
    let duration = fadeIn + hold + fadeOut
    let pulse = CAKeyframeAnimation(keyPath: "opacity")
    pulse.values = [0, 1, 1, 0]
    pulse.keyTimes = [0, fadeIn / duration, (fadeIn + hold) / duration, 1].map { NSNumber(value: $0) }
    pulse.duration = duration
    veil.add(pulse, forKey: "albumItemHighlight")
    return true
  }

  func setIsScrolling(_ isScrolling: Bool) {
    for tile in tiles.values {
      if case let .photo(view) = tile { view.setIsScrolling(isScrolling) }
    }
  }

  private func tile(for item: FullMessage, scrollState: MessageListScrollState) -> Tile {
    let isVideo = item.videoInfo != nil
    if let existing = tiles[item.id] {
      switch existing {
        case .photo where !isVideo, .video where isVideo: return existing
        default: existing.view.removeFromSuperview()
      }
    }
    let tile: Tile
    // Grid tiles are square (the grid rounds the album's outer corners); islands round their own.
    let roundsAllCorners = tileCornerRadius > 0
    let reduction = roundsAllCorners
      ? max(0, Theme.messageBubbleCornerRadius - 1 - tileCornerRadius)
      : .greatestFiniteMagnitude
    if isVideo {
      let view = NewVideoView(item, scrollState: scrollState, roundsAllCorners: roundsAllCorners)
      view.cornerRadiusReduction = reduction
      tile = .video(view)
    } else {
      let view = NewPhotoView(item, scrollState: scrollState, roundsAllCorners: roundsAllCorners)
      view.cornerRadiusReduction = reduction
      tile = .photo(view)
    }
    tile.view.translatesAutoresizingMaskIntoConstraints = true
    addSubview(tile.view)
    tiles[item.id] = tile
    return tile
  }
}
