import CoreGraphics
import CoreText
import Foundation
#if canImport(UIKit)
import UIKit
#else
import AppKit
#endif

/// The small drawings scattered over a chat. The names are stored, so they stay.
public enum ChatBackgroundSymbols: String, CaseIterable, Codable, Identifiable, Sendable {
  case none, doodles, nature, food, play, travel, weather, code

  public var id: String { rawValue }

  /// Names in SF Symbols.
  var systemNames: [String] {
    switch self {
    case .none, .doodles, .code: []
    case .nature: [
        "leaf", "tree", "bird", "fish", "ladybug", "pawprint", "hare", "tortoise", "lizard", "cat", "dog", "camera.macro",
        "mountain.2", "drop", "flame", "ant", "sun.max", "carrot",
      ]
    case .food: [
        "cup.and.saucer", "fork.knife", "birthday.cake", "carrot", "wineglass", "mug", "takeoutbag.and.cup.and.straw",
        "popcorn", "fish", "frying.pan", "waterbottle", "basket", "leaf", "cart",
      ]
    case .play: [
        "gamecontroller", "dice", "puzzlepiece", "headphones", "guitars", "music.note", "paintpalette",
        "paintbrush.pointed", "soccerball", "basketball", "trophy", "film", "ticket", "party.popper", "balloon.2", "gift",
        "theatermasks", "camera", "skateboard", "tennis.racket",
      ]
    case .travel: [
        "airplane", "bicycle", "sailboat", "tram", "car", "map", "mountain.2", "tent", "beach.umbrella", "suitcase",
        "binoculars", "camera", "globe.europe.africa", "fuelpump", "building.2", "house", "ferry", "signpost.right",
        "scooter", "sunglasses",
      ]
    case .weather: [
        "sun.max", "cloud", "cloud.rain", "cloud.bolt", "snowflake", "wind", "umbrella", "tornado", "moon.stars", "drop",
        "cloud.sun", "sunrise", "sparkles", "bolt", "thermometer.medium", "rainbow",
      ]
    }
  }

  static let codeWords = [
    "{ }", "</>", "( )", "[ ]", "=>", "&&", "||", "!=", "++", "::", "//", "#", "@", "λ", "∑", "π", "∞", "√", "?:", "$",
    "01", "~/", "fn", "%",
  ]
}

/// The square of symbols over a paint. It repeats without a seam, so one small picture covers any chat size and a window
/// can be resized without drawing it again.
enum ChatBackgroundTile {
  /// Points along each side of the repeating square.
  static let side: CGFloat = 640

  /// The same choices always give the same picture. `crop` keeps only the top left corner.
  static func image(_ look: ChatBackgroundLook, scale: CGFloat, crop: CGSize? = nil) -> CGImage? {
    let size = crop ?? CGSize(width: side, height: side)
    let width = Int((size.width * scale).rounded()), height = Int((size.height * scale).rounded())
    guard let context = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    // Top-left origin, in points.
    context.translateBy(x: 0, y: CGFloat(height))
    context.scaleBy(x: scale, y: -scale)
    context.setLineCap(.round)
    context.setLineJoin(.round)
    context.interpolationQuality = .high
    context.setAlpha(look.isDark ? 0.33 : 0.314)
    scatter(look, in: context, scale: scale)
    colorLines(look, in: context)
    return context.makeImage()
  }

  // MARK: - Symbols

  /// Something to stamp: drawn around the origin, `size` points across.
  private typealias Stamp = (_ context: CGContext, _ size: CGFloat) -> Void

  /// Large symbols, smaller ones in the gaps, and dots, rings and crosses in what is left; no two alike in a row.
  private static func scatter(_ look: ChatBackgroundLook, in context: CGContext, scale: CGFloat) {
    let stamps = stamps(look, scale: scale)
    guard !stamps.isEmpty else { return }
    var random = BackgroundRandom(seed: 7)
    var bag: [Int] = []
    for spot in spots {
      let turn = CGFloat(random.number(-0.45 ... 0.45))
      let pick: Stamp
      if spot.radius > 5 {
        if bag.isEmpty { bag = Array(stamps.indices).shuffled(using: &random) }
        pick = stamps[bag.removeLast()]
      } else {
        pick = fillers[random.index(fillers.count)]
      }
      for center in copies(of: spot.center, reach: spot.radius * 1.4) {
        context.saveGState()
        context.translateBy(x: center.x, y: center.y)
        context.rotate(by: turn)
        pick(context, spot.radius * (spot.radius > 5 ? 1.56 : 1.7))
        context.restoreGState()
      }
    }
  }

  private static func stamps(_ look: ChatBackgroundLook, scale: CGFloat) -> [Stamp] {
    switch look.symbols {
    case .none: return []
    case .doodles:
      return ChatBackgroundDoodles.paths().map { path in
        { context, size in
          context.scaleBy(x: size / 24, y: size / 24)
          context.translateBy(x: -12, y: -12)
          context.setLineWidth(1.45 * 24 / size)
          context.addPath(path)
          context.strokePath()
        }
      }
    case .nature, .food, .play, .travel, .weather:
      // Large enough for the biggest spot, so none is ever stretched.
      return look.symbols.systemNames.compactMap { systemSymbol($0, pixels: 40 * scale) }.map { picture in
        let width = CGFloat(picture.width), height = CGFloat(picture.height), long = max(width, height)
        return { context, size in
          let box = CGSize(width: size * width / long, height: size * height / long)
          // Pictures are drawn bottom up.
          context.scaleBy(x: 1, y: -1)
          context.draw(picture, in: CGRect(x: -box.width / 2, y: -box.height / 2, width: box.width, height: box.height))
        }
      }
    case .code:
      let font = CTFontCreateUIFontForLanguage(.userFixedPitch, 20, nil)
      return ChatBackgroundSymbols.codeWords.map { text($0, font: font, fill: 0.84) }
    }
  }

  private static func text(_ string: String, font: CTFont?, fill: CGFloat) -> Stamp {
    let line = CTLineCreateWithAttributedString(NSAttributedString(
      string: string, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font as Any]
    ))
    let box = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
    let bounds = box.isEmpty ? CTLineGetBoundsWithOptions(line, []) : box
    // Short words don't grow as tall as a drawing.
    let long = max(bounds.width, bounds.height, 16 / fill)
    return { context, size in
      let zoom = size * fill / long
      context.scaleBy(x: zoom, y: -zoom)
      context.textMatrix = .identity
      context.textPosition = CGPoint(x: -bounds.midX, y: -bounds.midY)
      CTLineDraw(line, context)
    }
  }

  private static let fillers: [@Sendable (CGContext, CGFloat) -> Void] = [
    { context, size in context.fillEllipse(in: CGRect(x: -size * 0.3, y: -size * 0.3, width: size * 0.6, height: size * 0.6)) },
    { context, size in
      context.setLineWidth(1.2)
      context.strokeEllipse(in: CGRect(x: -size * 0.42, y: -size * 0.42, width: size * 0.84, height: size * 0.84))
    },
    { context, size in
      context.setLineWidth(1.3)
      context.strokeLineSegments(between: [
        CGPoint(x: -size / 2, y: 0), CGPoint(x: size / 2, y: 0), CGPoint(x: 0, y: -size / 2), CGPoint(x: 0, y: size / 2),
      ])
    },
  ]

  /// An SF Symbol in black, `pixels` along its longer side.
  private static func systemSymbol(_ name: String, pixels: CGFloat) -> CGImage? {
    #if canImport(UIKit)
    let configuration = UIImage.SymbolConfiguration(pointSize: pixels, weight: .light)
    guard let image = UIImage(systemName: name, withConfiguration: configuration)?
      .withTintColor(.black, renderingMode: .alwaysOriginal) else { return nil }
    let size = image.size
    #else
    let configuration = NSImage.SymbolConfiguration(pointSize: pixels, weight: .light)
    guard let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)?
      .withSymbolConfiguration(configuration) else { return nil }
    let size = image.size
    #endif
    let zoom = pixels / max(size.width, size.height)
    let width = Int((size.width * zoom).rounded(.up)), height = Int((size.height * zoom).rounded(.up))
    guard width > 0, height > 0, let context = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    let bounds = CGRect(x: 0, y: 0, width: width, height: height)
    #if canImport(UIKit)
    context.translateBy(x: 0, y: CGFloat(height))
    context.scaleBy(x: 1, y: -1)
    UIGraphicsPushContext(context)
    image.draw(in: bounds)
    UIGraphicsPopContext()
    #else
    let previous = NSGraphicsContext.current
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    image.draw(in: bounds)
    NSGraphicsContext.current = previous
    #endif
    return context.makeImage()
  }

  // MARK: - Places

  typealias Spot = (center: CGPoint, radius: CGFloat)

  /// Circles packed at random over the square and across its edges, the large ones first.
  static let spots: [Spot] = {
    var random = BackgroundRandom(seed: 7)
    var spots: [Spot] = []
    for (radii, gap, tries) in [(15.0 ... 19.5, 4.5, 2600), (8.5 ... 11.5, 3.5, 3200), (2.6 ... 3.6, 4.0, 3600)] {
      for _ in 0 ..< tries {
        let center = CGPoint(x: random.number(0 ... Double(side)), y: random.number(0 ... Double(side)))
        let radius = CGFloat(random.number(radii))
        if spots.allSatisfy({ distance($0.center, center) >= $0.radius + radius + gap }) {
          spots.append((center, radius))
        }
      }
    }
    return spots
  }()

  /// Across the square's edges when that is shorter.
  static func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat {
    let dx = abs(a.x - b.x), dy = abs(a.y - b.y)
    return hypot(min(dx, side - dx), min(dy, side - dy))
  }

  /// The copies of something at `point` needed so what hangs over an edge comes back on the other side.
  private static func copies(of point: CGPoint, reach: CGFloat) -> [CGPoint] {
    var result: [CGPoint] = []
    for dx in [-side, 0, side] {
      for dy in [-side, 0, side] {
        let copy = CGPoint(x: point.x + dx, y: point.y + dy)
        if copy.x > -reach, copy.x < side + reach, copy.y > -reach, copy.y < side + reach { result.append(copy) }
      }
    }
    return result
  }

  // MARK: - Color

  /// Gives the symbols their color: the paint's hue, deep in a light chat and bright in a dark one, wandering a little
  /// so they don't look printed.
  private static func colorLines(_ look: ChatBackgroundLook, in context: CGContext) {
    let average = OKLab(look.averageColor)
    let source = average.chroma > 0.012 ? average : OKLab(look.accent)
    let isGray = source.chroma < 0.02
    // Over a dark color picked for a light chat, bright symbols show better.
    let isDeep = look.isLight
    let reach: Float = look.shape == .flat ? 26 : 45
    // One texel more on each side, so the stretched picture has no seam either.
    let cells = 32, count = cells + 2
    let noise = PeriodicNoise(period: 2, seed: 18)
    var pixels = [UInt8](repeating: 255, count: count * count * 4)
    for y in 0 ..< count {
      for x in 0 ..< count {
        let place = SIMD2(Float(x) - 0.5, Float(y) - 0.5) / Float(cells) * 2
        let shift = reach * min(max(noise.value(place.x, place.y) * 1.8, -1), 1) * .pi / 180
        let rgb = OKLab.richest(
          lightness: isDeep ? 0.36 : 0.86, chroma: isGray ? 0.01 : isDeep ? 0.13 : 0.12, hue: source.hue + shift
        ).srgb * 255
        let index = (y * count + x) * 4
        pixels[index] = UInt8(rgb.x.rounded())
        pixels[index + 1] = UInt8(rgb.y.rounded())
        pixels[index + 2] = UInt8(rgb.z.rounded())
      }
    }
    guard let provider = CGDataProvider(data: Data(pixels) as CFData), let hues = CGImage(
      width: count, height: count, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: count * 4,
      space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
      provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent
    ) else { return }
    let cell = side / CGFloat(cells)
    context.saveGState()
    context.setAlpha(1)
    context.setBlendMode(.sourceAtop)
    context.interpolationQuality = .medium
    context.draw(hues, in: CGRect(x: -cell, y: -cell, width: side + 2 * cell, height: side + 2 * cell))
    context.restoreGState()
  }

  /// Barely visible noise for a gradient without symbols: it hides the steps a screen shows in slow gradients.
  static func grain(isDark: Bool, scale: CGFloat) -> CGImage? {
    let length = Int((side * scale).rounded())
    var pixels = [UInt8](repeating: 0, count: length * length * 4)
    var random = BackgroundRandom(seed: 3)
    let limit: UInt64 = isDark ? 9 : 8
    var index = 0
    while index < pixels.count {
      var bits = random.next()
      for _ in 0 ..< 8 where index < pixels.count {
        let alpha = UInt8(truncatingIfNeeded: (bits & 0x7F) * limit / 127)
        let value: UInt8 = bits & 0x80 == 0 ? 0 : alpha
        pixels[index] = value
        pixels[index + 1] = value
        pixels[index + 2] = value
        pixels[index + 3] = alpha
        bits >>= 8
        index += 4
      }
    }
    guard let provider = CGDataProvider(data: Data(pixels) as CFData) else { return nil }
    return CGImage(
      width: length, height: length, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: length * 4,
      space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
      provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent
    )
  }
}
