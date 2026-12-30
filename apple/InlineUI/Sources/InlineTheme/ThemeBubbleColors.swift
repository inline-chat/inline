import Foundation

/// The two colors a bubble runs between, from the top of the chat to its bottom.
public struct ThemeBubbleColors: Hashable, Sendable {
  public let top: ThemeColorValue
  public let bottom: ThemeColorValue

  public init(top: ThemeColorValue, bottom: ThemeColorValue) {
    self.top = top
    self.bottom = bottom
  }

  /// An outgoing bubble that stands out on a chat background. As in iMessage and Telegram, both ends are full colors:
  /// lighter at the top with the hue turned toward its brighter neighbor (blue to cyan, red to orange), deep at the
  /// bottom with the hue turned the other way. White laid over one color, as plain chats have, grays it instead.
  public static func vivid(_ base: ThemeColorValue, variant: ThemeAppearanceVariant) -> Self {
    let color = OKLab(base)
    let lightness = min(max(color.lightness, 0.4), 0.6)
    let rise: Float = variant == .dark ? 0.06 : 0.115
    // Grays (Ash) have no hue to enrich.
    guard color.chroma > 0.04 else {
      return Self(
        top: OKLab(lightness: lightness + rise * 0.8, chroma: color.chroma, hue: color.hue).themeColor, bottom: base
      )
    }
    let chroma = max(color.chroma, 0.2)
    let turns = turns(color.hue * 180 / .pi), strength: Float = variant == .dark ? 0.6 : 1
    return Self(
      top: OKLab.richest(
        lightness: lightness + rise, chroma: chroma * 0.94, hue: color.hue + turns.top * strength * .pi / 180
      ).themeColor,
      bottom: OKLab.richest(
        lightness: lightness, chroma: chroma, hue: color.hue + turns.bottom * strength * .pi / 180
      ).themeColor
    )
  }

  /// Degrees each end turns: the top toward the brighter hue next to it, the bottom toward the deeper one. Eased between
  /// the hues listed. The blues end where iMessage's and Telegram's do, near 250.
  private static func turns(_ hue: Float) -> (top: Float, bottom: Float) {
    let stops: [(hue: Float, top: Float, bottom: Float)] = [
      (0, 10, -8), (30, 13, -11), (70, 8, -7), (110, 0, 0), (150, -5, 4), (200, -2, 2), (235, -9, 14), (258, -13, 8),
      (276, -5, 4), (290, 5, -4), (310, 11, -9), (360, 10, -8),
    ]
    let hue = (hue.truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(dividingBy: 360)
    let next = max(1, stops.firstIndex { $0.hue >= hue } ?? stops.count - 1)
    let from = stops[next - 1], to = stops[next], part = (hue - from.hue) / (to.hue - from.hue)
    return (from.top + (to.top - from.top) * part, from.bottom + (to.bottom - from.bottom) * part)
  }
}
