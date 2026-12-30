import Foundation
import simd

/// A color in OKLab, where equal steps look equal, so mixes stay clean and a set lightness keeps text legible.
struct OKLab: Equatable, Sendable {
  /// Lightness, then the green–red and blue–yellow axes.
  var value: SIMD3<Float>

  init(_ value: SIMD3<Float>) { self.value = value }

  init(lightness: Float, chroma: Float, hue: Float) {
    value = SIMD3(lightness, chroma * cos(hue), chroma * sin(hue))
  }

  init(_ color: ThemeColorValue) {
    let r = Self.linear(Float(color.red))
    let g = Self.linear(Float(color.green))
    let b = Self.linear(Float(color.blue))
    let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    value = SIMD3(
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    )
  }

  var lightness: Float { value.x }
  var chroma: Float { sqrt(value.y * value.y + value.z * value.z) }
  var hue: Float { atan2(value.z, value.y) }

  func mixed(with other: OKLab, _ amount: Float) -> OKLab {
    OKLab(value + (other.value - value) * amount)
  }

  /// Gamma-encoded sRGB, clipped to what sRGB can show.
  var srgb: SIMD3<Float> {
    let linear = linearRGB
    return SIMD3(Self.encoded(linear.x), Self.encoded(linear.y), Self.encoded(linear.z))
  }

  /// The most colorful color of this lightness and hue that sRGB can show, up to `chroma`.
  static func richest(lightness: Float, chroma: Float, hue: Float) -> OKLab {
    var low: Float = 0, high = chroma
    if OKLab(lightness: lightness, chroma: high, hue: hue).isInGamut { low = high }
    for _ in 0 ..< 12 where low < high {
      let middle = (low + high) / 2
      if OKLab(lightness: lightness, chroma: middle, hue: hue).isInGamut { low = middle } else { high = middle }
    }
    return OKLab(lightness: lightness, chroma: low, hue: hue)
  }

  private var isInGamut: Bool {
    let rgb = linearRGB
    return rgb.min() >= -0.0005 && rgb.max() <= 1.0005
  }

  private var linearRGB: SIMD3<Float> {
    let l = value.x + 0.3963377774 * value.y + 0.2158037573 * value.z
    let m = value.x - 0.1055613458 * value.y - 0.0638541728 * value.z
    let s = value.x - 0.0894841775 * value.y - 1.2914855480 * value.z
    let lms = SIMD3(l * l * l, m * m * m, s * s * s)
    return SIMD3(
      simd_dot(lms, SIMD3(4.0767416621, -3.3077115913, 0.2309699292)),
      simd_dot(lms, SIMD3(-1.2684380046, 2.6097574011, -0.3413193965)),
      simd_dot(lms, SIMD3(-0.0041960863, -0.7034186147, 1.7076147010))
    )
  }

  var themeColor: ThemeColorValue {
    let rgb = srgb
    return ThemeColorValue(red: Double(rgb.x), green: Double(rgb.y), blue: Double(rgb.z))
  }

  private static func linear(_ value: Float) -> Float {
    value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
  }

  private static func encoded(_ value: Float) -> Float {
    let clipped = min(max(value, 0), 1)
    return clipped <= 0.0031308 ? clipped * 12.92 : 1.055 * pow(clipped, 1 / 2.4) - 0.055
  }
}

/// SplitMix64: the same seed draws the same background on every device and in every run.
struct BackgroundRandom: RandomNumberGenerator {
  private var state: UInt64

  init(seed: UInt64) { state = seed }

  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }

  /// 0 ..< 1
  mutating func unit() -> Double { Double(next() >> 11) / Double(1 << 53) }

  mutating func number(_ range: ClosedRange<Double>) -> Double {
    range.lowerBound + (range.upperBound - range.lowerBound) * unit()
  }

  mutating func index(_ count: Int) -> Int { min(count - 1, Int(unit() * Double(count))) }
}

/// Gradient noise that repeats every `period` cells, so whatever is drawn from it tiles without a seam.
struct PeriodicNoise: Sendable {
  private let period: Int
  private let gradients: [SIMD2<Float>]

  init(period: Int, seed: UInt64) {
    self.period = period
    var random = BackgroundRandom(seed: seed)
    gradients = (0 ..< period * period).map { _ in
      let angle = Float(random.unit()) * 2 * .pi
      return SIMD2(cos(angle), sin(angle))
    }
  }

  /// About -0.7 ... 0.7; `x` and `y` are in cells.
  func value(_ x: Float, _ y: Float) -> Float {
    let floorX = floor(x), floorY = floor(y)
    let fx = x - floorX, fy = y - floorY
    let x0 = wrap(Int(floorX)), y0 = wrap(Int(floorY))
    let x1 = x0 + 1 == period ? 0 : x0 + 1
    let y1 = y0 + 1 == period ? 0 : y0 + 1
    let ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10)
    let uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10)
    let a = simd_dot(gradients[y0 * period + x0], SIMD2(fx, fy))
    let b = simd_dot(gradients[y0 * period + x1], SIMD2(fx - 1, fy))
    let c = simd_dot(gradients[y1 * period + x0], SIMD2(fx, fy - 1))
    let d = simd_dot(gradients[y1 * period + x1], SIMD2(fx - 1, fy - 1))
    let top = a + (b - a) * ux
    let bottom = c + (d - c) * ux
    return top + (bottom - top) * uy
  }

  private func wrap(_ value: Int) -> Int {
    let remainder = value % period
    return remainder < 0 ? remainder + period : remainder
  }
}

func smoothstep(_ low: Float, _ high: Float, _ value: Float) -> Float {
  let t = min(max((value - low) / (high - low), 0), 1)
  return t * t * (3 - 2 * t)
}
