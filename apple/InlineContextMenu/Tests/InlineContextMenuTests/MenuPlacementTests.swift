import AppKit
import Testing
@testable import InlineContextMenu

@Suite struct MenuPlacementTests {
  private let screen = NSRect(x: -1440, y: -120, width: 1440, height: 900)
  private let menu = NSSize(width: 180, height: 338)
  private let reactions = NSSize(width: 280, height: 40)

  @Test func reduceMotionSkipsScaleAndMaskWithoutEnablingDisabledAnimation() {
    typealias Animation = ContextMenuOptions.Animation
    #expect(Animation.pop.resolved(reduceMotion: true) == .fade)
    #expect(Animation.pop.resolved(reduceMotion: false) == .pop)
    #expect(Animation.fade.resolved(reduceMotion: true) == .fade)
    #expect(Animation.none.resolved(reduceMotion: true) == .none)
  }

  private func placement(at point: NSPoint) -> MenuPlacement {
    MenuPlacement(
      visibleFrame: screen, anchor: point, pointerOffset: ContextMenuMetrics().pointerOffset, accessorySize: reactions,
      configuration: .init(alignment: .trailing, spacing: 10, offset: 30)
    )
  }

  @Test func normalClickPreservesPointerOffsetAndOverhang() throws {
    let point = NSPoint(x: screen.midX, y: screen.midY)
    let frames = placement(at: point).frames(for: menu)
    let bar = try #require(frames.accessory)
    #expect(frames.menu.minX == point.x + 1)
    #expect(frames.menu.maxY == point.y + 6)
    #expect(bar.maxX == frames.menu.maxX + 30)
    #expect(bar.minY == frames.menu.maxY + 10)
  }

  @Test func edgesKeepReactionsAboveAndPointerClear() throws {
    let safe = screen.insetBy(dx: 8, dy: 8)
    for x in [screen.minX, screen.midX, screen.maxX - 2] {
      for y in [screen.minY, screen.minY + 36, screen.maxY - 34, screen.maxY - 1] {
        let point = NSPoint(x: x, y: y)
        let frames = placement(at: point).frames(for: menu)
        let bar = try #require(frames.accessory)
        #expect(safe.contains(frames.menu))
        #expect(safe.contains(bar))
        #expect(bar.minY - frames.menu.maxY == 10)
        #expect(!frames.menu.contains(point))
        #expect(!bar.contains(point))
      }
    }
  }

  @Test func tallMenuBudgetsFittedHeightAndGapBeforeScrolling() throws {
    let layout = MenuPlacement(
      visibleFrame: screen, anchor: NSPoint(x: -90, y: 120), pointerOffset: ContextMenuMetrics().pointerOffset,
      accessorySize: NSSize(width: 298, height: 44), configuration: .init(spacing: 12)
    )
    #expect(layout.maximumHeight == screen.height - 16 - 44 - 12)
    let frames = layout.frames(for: NSSize(width: 244, height: layout.maximumHeight))
    let bar = try #require(frames.accessory)
    #expect(bar.maxY == screen.maxY - 8)
    #expect(bar.minY - frames.menu.maxY == 12)
    #expect(frames.menu.minY == screen.minY + 8)
    #expect(frames.menu.maxX < layout.anchor.x)
  }

  @Test func explicitAnchorAndNonReactionAccessories() throws {
    let point = NSPoint(x: -420, y: 360)
    let plain = MenuPlacement(visibleFrame: screen, anchor: point, pointerOffset: nil,
                              accessorySize: nil, configuration: .init())
    #expect(plain.maximumHeight == screen.height - 16)
    let frames = plain.frames(for: menu)
    #expect(frames.menu.minX == point.x && frames.menu.maxY == point.y)
    #expect(frames.accessory == nil)
    let below = MenuPlacement(visibleFrame: screen, anchor: point, pointerOffset: nil, accessorySize: reactions,
                              configuration: .init(location: .below, alignment: .center))
    let placed = below.frames(for: menu)
    let bar = try #require(placed.accessory)
    #expect(bar.midX == placed.menu.midX)
    #expect(bar.maxY == placed.menu.minY - 10)
  }

  @Test func submenuPivotFacesTheRowAndClampsAfterAFlip() {
    let row = NSRect(x: 200, y: 60, width: 180, height: 28)
    let right = NSRect(x: 378, y: 8, width: 180, height: 181)
    let left = NSRect(x: 22, y: 8, width: 180, height: 181)
    #expect(MenuPlacement.submenuAnchor(row: row, child: right) == NSPoint(x: right.minX, y: row.midY))
    #expect(MenuPlacement.submenuAnchor(row: row, child: left) == NSPoint(x: left.maxX, y: row.midY))
    #expect(MenuPlacement.submenuAnchor(row: row.offsetBy(dx: 0, dy: 200), child: left).y == left.maxY)
    #expect(MenuPlacement.submenuAnchor(row: row.offsetBy(dx: 0, dy: -100), child: right).y == right.minY)
  }
}
