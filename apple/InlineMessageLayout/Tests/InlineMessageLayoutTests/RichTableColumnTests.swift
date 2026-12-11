import CoreGraphics
import CoreText
import Foundation
import Testing
@testable import InlineMessageLayout

@Suite("Table columns")
struct RichTableColumnTests {
  static func semibold(_ size: CGFloat) -> CTFont {
    let base = CTFontCreateUIFontForLanguage(.system, size, nil)!
    let descriptor = CTFontDescriptorCreateCopyWithAttributes(
      CTFontCopyFontDescriptor(base),
      [kCTFontTraitsAttribute: [kCTFontWeightTrait: 0.3]] as CFDictionary
    )
    return CTFontCreateWithFontDescriptor(descriptor, size, nil)
  }

  /// Semibold "Frames" is 59.0003 pt wide; the grid's ceil made its column 59 and Core Text broke
  /// it into "Frame" / "s" (iPad sim, 2026-12-10).
  @Test("A one-word cell never breaks, whatever the table width")
  func oneWordCellsStayWhole() {
    let header = ["Device", "Fixture", "Frames", "Stalls", "Longest", "Notes"].map { Fixtures.text($0, font: Self.semibold(17)) }
    let rows = [
      ["iPhone SE", "normal", "2,310", "4", "71 ms", "first page load"],
      ["iPhone 17e", "dense", "2,284", "4", "68 ms", "long sender groups"],
    ].map { $0.map { Fixtures.text($0) } }
    let table = RichTable(rows: [header] + rows)
    var broken: [String] = []
    for scale in [CGFloat(2), 3] {
      let grid = PixelGrid(scale: scale)
      for width in stride(from: CGFloat(200), through: 800, by: 0.5) {
        guard let layout = RichLayoutPlanner.layout([.table(table)], maximumWidth: width, grid: grid),
              case let .table(node) = layout.nodes[0].node else { continue }
        for cell in node.cells where cell.text.lines.count > 1 && !cell.text.text.attributedString.string.contains(" ") {
          broken.append("@\(scale)x \(width): \(cell.text.text.attributedString.string)")
        }
      }
    }
    #expect(broken.isEmpty, "\(broken.prefix(5))")
  }
}
