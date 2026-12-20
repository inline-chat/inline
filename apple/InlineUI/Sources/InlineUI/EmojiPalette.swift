import CoreGraphics
import CoreText
import Foundation

/// The main colors of an emoji, read from its own picture: red for a heart, yellow and blue for tears of joy.
@MainActor
public enum EmojiPalette {
  private static var cache: [String: [CGColor]] = [:]

  /// One to three colors, the strongest first, then a lighter tint when there is only one. A black, white or gray
  /// emoji gives grays. Read once per emoji.
  public static func colors(for emoji: String) -> [CGColor] {
    if let known = cache[emoji] { return known }
    let colors = read(emoji).map { CGColor(srgbRed: $0.red, green: $0.green, blue: $0.blue, alpha: 1) }
    cache[emoji] = colors
    return colors
  }

  struct Tone: Equatable {
    var red: Double
    var green: Double
    var blue: Double

    /// Hue in degrees, saturation and brightness from 0 to 1.
    var hsb: (hue: Double, saturation: Double, brightness: Double) {
      let top = max(red, green, blue), low = min(red, green, blue), range = top - low
      guard range > 0 else { return (0, 0, top) }
      let sector: Double = if top == red {
        (green - blue) / range
      } else if top == green {
        (blue - red) / range + 2
      } else {
        (red - green) / range + 4
      }
      return ((sector * 60 + 360).truncatingRemainder(dividingBy: 360), range / top, top)
    }

    init(red: Double, green: Double, blue: Double) {
      self.red = red
      self.green = green
      self.blue = blue
    }

    init(hue: Double, saturation: Double, brightness: Double) {
      func channel(_ offset: Double) -> Double {
        let k = (offset + hue / 60).truncatingRemainder(dividingBy: 6)
        return brightness - brightness * saturation * max(0, min(k, 4 - k, 1))
      }
      self.init(red: channel(5), green: channel(3), blue: channel(1))
    }

    var tint: Tone {
      Tone(red: red + (1 - red) * 0.5, green: green + (1 - green) * 0.5, blue: blue + (1 - blue) * 0.5)
    }
  }

  static let grays = [Tone(red: 0.55, green: 0.59, blue: 0.64), Tone(red: 0.73, green: 0.76, blue: 0.79)]

  private static let side = 32
  /// Hues are counted in steps of 15 degrees.
  private static let binCount = 24

  static func read(_ emoji: String) -> [Tone] {
    var pixels = [UInt8](repeating: 0, count: side * side * 4)
    let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
      guard let space = CGColorSpace(name: CGColorSpace.sRGB),
            let context = CGContext(
              data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
              space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            )
      else { return false }
      let font = CTFontCreateWithName("AppleColorEmoji" as CFString, CGFloat(side) * 0.75, nil)
      let text = NSAttributedString(string: emoji, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font])
      let line = CTLineCreateWithAttributedString(text)
      let bounds = CTLineGetImageBounds(line, context)
      context.textPosition = CGPoint(x: CGFloat(side) / 2 - bounds.midX, y: CGFloat(side) / 2 - bounds.midY)
      CTLineDraw(line, context)
      return true
    }
    guard drawn else { return grays }

    var weights = [Double](repeating: 0, count: binCount)
    var sums = [(x: Double, y: Double, saturation: Double, brightness: Double)](repeating: (0, 0, 0, 0), count: binCount)
    var opaque = 0, colored = 0
    for index in stride(from: 0, to: pixels.count, by: 4) where pixels[index + 3] > 127 {
      opaque += 1
      let alpha = Double(pixels[index + 3])
      let (hue, saturation, brightness) = Tone(
        red: Double(pixels[index]) / alpha, green: Double(pixels[index + 1]) / alpha, blue: Double(pixels[index + 2]) / alpha
      ).hsb
      guard saturation > 0.35, brightness > 0.35 else { continue }
      colored += 1
      let bin = Int(hue / 360 * Double(binCount)) % binCount
      let weight = saturation * brightness, angle = hue * .pi / 180
      weights[bin] += weight
      sums[bin].x += cos(angle) * weight
      sums[bin].y += sin(angle) * weight
      sums[bin].saturation += saturation * weight
      sums[bin].brightness += brightness * weight
    }
    guard opaque > 0, Double(colored) > Double(opaque) * 0.12 else { return grays }

    let total = weights.reduce(0, +)
    var tones: [Tone] = []
    while tones.count < 3, let peak = weights.indices.max(by: { weights[$0] < weights[$1] }) {
      let near = [(peak + binCount - 1) % binCount, peak, (peak + 1) % binCount]
      let weight = near.reduce(0) { $0 + weights[$1] }
      guard weight > total * 0.035 else { break }
      let x = near.reduce(0) { $0 + (weights[$1] > 0 ? sums[$1].x : 0) }
      let y = near.reduce(0) { $0 + (weights[$1] > 0 ? sums[$1].y : 0) }
      let saturation = near.reduce(0) { $0 + (weights[$1] > 0 ? sums[$1].saturation : 0) } / weight
      let brightness = near.reduce(0) { $0 + (weights[$1] > 0 ? sums[$1].brightness : 0) } / weight
      // Shading dulls an average; a speck this small needs a clearer color.
      tones.append(Tone(
        hue: (atan2(y, x) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360),
        saturation: min(1, saturation * 1.1), brightness: brightness + (1 - brightness) * 0.5
      ))
      for bin in near { weights[bin] = 0 }
    }
    if tones.count == 1 { tones.append(tones[0].tint) }
    return tones
  }
}
