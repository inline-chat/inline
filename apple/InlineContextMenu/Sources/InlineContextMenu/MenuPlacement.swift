import AppKit

/// Screen coordinates for the visible bodies, excluding the panels' transparent shadow margins.
struct MenuPlacement {
  static let inset: CGFloat = 8

  let visibleFrame: NSRect
  let anchor: NSPoint
  let pointerOffset: NSPoint?
  let accessorySize: NSSize?
  let configuration: ContextMenuAccessoryConfiguration

  private var bounds: NSRect { visibleFrame.insetBy(dx: Self.inset, dy: Self.inset) }
  private var reserved: CGFloat { accessorySize.map { $0.height + configuration.spacing } ?? 0 }

  /// The accessory keeps its configured side. Only the list of actions scrolls on short screens.
  var maximumHeight: CGFloat { max(1, bounds.height - reserved) }

  func frames(for size: NSSize) -> (menu: NSRect, accessory: NSRect?) {
    let offset = pointerOffset ?? .zero
    let above = configuration.location == .above
    let bottom = bounds.minY + (above ? 0 : reserved)
    let top = bounds.maxY - (above ? reserved : 0)
    let proposedY = anchor.y + offset.y - size.height
    let y = max(bottom, min(proposedY < bottom ? anchor.y - offset.y : proposedY, top - size.height))

    // If moving the stack puts the pointer beside an action or an emoji, leave a little room
    // for the opening mouse-up. Normally it sits just outside the first row, as in AppKit.
    let shifted = y != proposedY && pointerOffset != nil
    let clearance = shifted ? max(Self.inset, offset.x) : offset.x
    let barY = above ? y + size.height + configuration.spacing : y - reserved
    let besideBar = shifted && anchor.y >= barY && anchor.y <= barY + (accessorySize?.height ?? 0)
    let width = besideBar ? max(size.width, accessorySize?.width ?? 0) : size.width
    let left = anchor.x + clearance + width > bounds.maxX &&
      (anchor.x - clearance - width >= bounds.minX || anchor.x > bounds.midX)
    let x = left ? anchor.x - clearance - size.width : anchor.x + clearance
    let menu = NSRect(x: clampX(x, width: size.width), y: y, width: size.width, height: size.height)
    guard let accessorySize else { return (menu, nil) }

    var barX = switch configuration.alignment {
    case .leading: menu.minX
    case .center: menu.midX - accessorySize.width / 2
    case .trailing: menu.maxX - accessorySize.width
    }
    barX += configuration.offset
    if besideBar {
      barX = left ? min(barX, menu.maxX - accessorySize.width) : max(barX, menu.minX)
    }
    let origin = NSPoint(x: clampX(barX, width: accessorySize.width), y: barY)
    return (menu, NSRect(origin: origin, size: accessorySize))
  }

  private func clampX(_ x: CGFloat, width: CGFloat) -> CGFloat {
    max(bounds.minX, min(x, bounds.maxX - width))
  }

  /// Project the parent row's center onto the facing edge, even if the child has to move up or left.
  static func submenuAnchor(row: NSRect, child: NSRect) -> NSPoint {
    NSPoint(x: child.midX >= row.midX ? child.minX : child.maxX,
            y: max(child.minY, min(row.midY, child.maxY)))
  }
}
