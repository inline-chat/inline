import CoreGraphics
import Foundation

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Where GIFs of different shapes go: rows of nearly one height, each filling the width.
public struct GifGrid: Equatable, Sendable {
  public struct Metrics: Equatable, Sendable {
    /// What rows come close to.
    public var rowHeight: CGFloat
    public var spacing: CGFloat
    public var inset: CGFloat
    public var headerHeight: CGFloat
    /// Room after everything, for a view of the picker's own.
    public var footerHeight: CGFloat = 0

    public init(rowHeight: CGFloat, spacing: CGFloat, inset: CGFloat, headerHeight: CGFloat) {
      self.rowHeight = rowHeight
      self.spacing = spacing
      self.inset = inset
      self.headerHeight = headerHeight
    }
  }

  public enum Direction { case left, right, up, down }

  public private(set) var headers: [CGRect] = []
  public private(set) var items: [[CGRect]] = []
  public private(set) var footer: CGRect = .zero
  public private(set) var size: CGSize = .zero

  public init() {}

  /// `sections` holds each GIF's width over its height.
  public init(_ sections: [[CGFloat]], width: CGFloat, metrics: Metrics) {
    let across = max(1, width - metrics.inset * 2)
    var y: CGFloat = 0
    for shapes in sections {
      headers.append(CGRect(x: 0, y: y, width: width, height: metrics.headerHeight))
      y += metrics.headerHeight
      var frames: [CGRect] = []
      for row in Self.rows(shapes.map { min(max($0, 0.5), 2.5) }, across: across, metrics: metrics) {
        var x = metrics.inset
        for shape in row.shapes {
          frames.append(CGRect(x: x, y: y, width: shape * row.height, height: row.height))
          x += shape * row.height + metrics.spacing
        }
        y += row.height + metrics.spacing
      }
      items.append(frames)
      y += metrics.spacing
    }
    footer = CGRect(x: 0, y: y, width: width, height: metrics.footerHeight)
    size = CGSize(width: width, height: y + metrics.footerHeight)
  }

  private static func rows(
    _ shapes: [CGFloat], across: CGFloat, metrics: Metrics
  ) -> [(shapes: [CGFloat], height: CGFloat)] {
    func height(_ row: [CGFloat]) -> CGFloat {
      (across - metrics.spacing * CGFloat(row.count - 1)) / row.reduce(0, +)
    }
    var rows: [(shapes: [CGFloat], height: CGFloat)] = []
    var row: [CGFloat] = []
    for shape in shapes {
      let full = height(row + [shape])
      // One more would make the row lower than wanted by more than it is higher without it.
      if !row.isEmpty, full < metrics.rowHeight, height(row) - metrics.rowHeight < metrics.rowHeight - full {
        rows.append((row, height(row)))
        row = []
      }
      row.append(shape)
    }
    // The last row fills the width only when it nearly does.
    if !row.isEmpty { rows.append((row, min(height(row), metrics.rowHeight * 1.25))) }
    return rows
  }

  public func frame(at path: IndexPath) -> CGRect? {
    guard items.indices.contains(path.section), items[path.section].indices.contains(path.item) else { return nil }
    return items[path.section][path.item]
  }

  public func item(at point: CGPoint) -> IndexPath? {
    for (section, frames) in items.enumerated() {
      if let item = frames.firstIndex(where: { $0.contains(point) }) { return IndexPath(item: item, section: section) }
    }
    return nil
  }

  /// The GIF an arrow key moves to. Up and down go to the one most nearly above or below.
  public func neighbor(of path: IndexPath, _ direction: Direction) -> IndexPath? {
    guard let from = frame(at: path) else { return nil }
    let all = items.enumerated().flatMap { section, frames in
      frames.enumerated().map { (path: IndexPath(item: $0, section: section), frame: $1) }
    }
    switch direction {
    case .left, .right:
      guard let index = all.firstIndex(where: { $0.path == path }) else { return nil }
      let next = direction == .left ? index - 1 : index + 1
      return all.indices.contains(next) ? all[next].path : nil
    case .up, .down:
      let beyond = all.filter { direction == .up ? $0.frame.maxY <= from.minY : $0.frame.minY >= from.maxY }
      let row = direction == .up ? beyond.map(\.frame.minY).max() : beyond.map(\.frame.minY).min()
      return beyond.filter { $0.frame.minY == row }
        .min { abs($0.frame.midX - from.midX) < abs($1.frame.midX - from.midX) }?.path
    }
  }
}

#if os(macOS)
public typealias GifCollectionLayoutBase = NSCollectionViewLayout
public typealias GifCollectionAttributes = NSCollectionViewLayoutAttributes
#else
public typealias GifCollectionLayoutBase = UICollectionViewLayout
public typealias GifCollectionAttributes = UICollectionViewLayoutAttributes
#endif

/// Lays a collection view out as a `GifGrid`.
@MainActor
public final class GifCollectionLayout: GifCollectionLayoutBase {
  public static let headerKind = "GifHeader"

  public private(set) var grid = GifGrid()

  public func show(_ grid: GifGrid) {
    guard grid != self.grid else { return }
    self.grid = grid
    invalidateLayout()
  }

  private func attributes(headerOf section: Int) -> GifCollectionAttributes {
    let path = IndexPath(item: 0, section: section)
    let attributes = GifCollectionAttributes(forSupplementaryViewOfKind: Self.headerKind, with: path)
    attributes.frame = grid.headers[section]
    return attributes
  }

  private func attributes(itemAt path: IndexPath) -> GifCollectionAttributes? {
    guard let frame = grid.frame(at: path) else { return nil }
    #if os(macOS)
    let attributes = GifCollectionAttributes(forItemWith: path)
    #else
    let attributes = GifCollectionAttributes(forCellWith: path)
    #endif
    attributes.frame = frame
    return attributes
  }

  private func attributes(in rect: CGRect) -> [GifCollectionAttributes] {
    let headers = grid.headers.indices.filter { grid.headers[$0].intersects(rect) }.map(attributes(headerOf:))
    let items = grid.items.enumerated().flatMap { section, frames in
      frames.indices.filter { frames[$0].intersects(rect) }.compactMap { attributes(itemAt: IndexPath(item: $0, section: section)) }
    }
    return headers + items
  }

  #if os(macOS)
  override public var collectionViewContentSize: NSSize { grid.size }
  override public func layoutAttributesForElements(in rect: NSRect) -> [NSCollectionViewLayoutAttributes] { attributes(in: rect) }
  override public func layoutAttributesForItem(at path: IndexPath) -> NSCollectionViewLayoutAttributes? { attributes(itemAt: path) }
  override public func layoutAttributesForSupplementaryView(
    ofKind _: NSCollectionView.SupplementaryElementKind, at path: IndexPath
  ) -> NSCollectionViewLayoutAttributes? {
    grid.headers.indices.contains(path.section) ? attributes(headerOf: path.section) : nil
  }
  #else
  override public var collectionViewContentSize: CGSize { grid.size }
  override public func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? { attributes(in: rect) }
  override public func layoutAttributesForItem(at path: IndexPath) -> UICollectionViewLayoutAttributes? { attributes(itemAt: path) }
  override public func layoutAttributesForSupplementaryView(
    ofKind _: String, at path: IndexPath
  ) -> UICollectionViewLayoutAttributes? {
    grid.headers.indices.contains(path.section) ? attributes(headerOf: path.section) : nil
  }
  #endif
}
