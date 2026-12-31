import CoreGraphics
import Foundation
import simd

/// Draws the paints. Flat colors and soft gradients are a few dozen pixels that the screen stretches over the chat, so
/// they cost next to nothing to draw or keep; ridges have edges and are drawn at full size, once.
enum ChatBackgroundField {
  /// `length` is the long side in pixels, for ridges and photos.
  static func image(_ look: ChatBackgroundLook, aspect: CGFloat, length: Int? = nil) -> CGImage? {
    if let photo = look.photo {
      let picture = ChatBackgroundPhotos.picture(photo, dims: look.dimsPhoto, aspect: aspect, length: length)
      // If the file can't be read, the first frame is the photo's colors and stays: white bubbles need something behind.
      if picture != nil || length != nil { return picture }
    }
    let shape = look.shape
    let long = switch shape {
    case .flat: 2
    case .blend, .fall: 72
    case .ridges: length ?? 72
    }
    let aspect = min(max(aspect, 0.25), 4)
    let width = max(2, aspect >= 1 ? long : Int((CGFloat(long) * aspect).rounded()))
    let height = max(2, aspect >= 1 ? Int((CGFloat(long) / aspect).rounded()) : long)
    let color = sampler(look, pixel: 1 / Float(height))
    let ratio = Float(aspect)
    var pixels = [UInt8](repeating: 255, count: width * height * 4)
    pixels.withUnsafeMutableBufferPointer { pixels in
      nonisolated(unsafe) let pixels = pixels
      let rows = { @Sendable (y: Int) in
        for x in 0 ..< width {
          let place = SIMD2((Float(x) + 0.5) / Float(width), (Float(y) + 0.5) / Float(height))
          let rgb = color(place, ratio).srgb * 255
          let index = (y * width + x) * 4
          pixels[index] = UInt8(rgb.x.rounded())
          pixels[index + 1] = UInt8(rgb.y.rounded())
          pixels[index + 2] = UInt8(rgb.z.rounded())
        }
      }
      if width * height > 20000 {
        DispatchQueue.concurrentPerform(iterations: height, execute: rows)
      } else {
        for y in 0 ..< height { rows(y) }
      }
    }
    guard let provider = CGDataProvider(data: Data(pixels) as CFData) else { return nil }
    return CGImage(
      width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4,
      space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
      provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent
    )
  }

  /// `point` goes from 0 to 1 across and down the chat, `aspect` is its width over its height.
  typealias Sampler = @Sendable (_ point: SIMD2<Float>, _ aspect: Float) -> OKLab

  /// `pixel` is one pixel's height, which softens the edge of a ridge.
  static func sampler(_ look: ChatBackgroundLook, pixel: Float = 0.004) -> Sampler {
    let colors = look.colors
    switch look.shape {
    case .flat:
      let color = colors[0]
      return { _, _ in color }
    case .blend: return blend(colors)
    case .fall: return fall(colors)
    case .ridges: return ridges(colors, seed: look.paint.recipe?.seed ?? 0, pixel: pixel)
    }
  }

  // MARK: - Shapes

  /// Four colors poured into each other, each on its own way around the chat.
  private static func blend(_ colors: [OKLab]) -> Sampler {
    let points = colors.indices.map { index -> SIMD2<Float> in
      let angle = Float(index) * 2 * .pi / Float(colors.count)
      return SIMD2(0.5 + 0.48 * cos(angle - 2.2), 0.5 + 0.46 * sin(angle - 2.2 + 0.35 * sin(angle)))
    }
    return { point, aspect in
      // A little swirl, so the borders between colors curve.
      let bend = SIMD2(
        point.x + 0.09 * sin(point.y * 5.2), point.y + 0.07 * sin(point.x * 4.6 + 1.3)
      )
      var total: Float = 0
      var sum = SIMD3<Float>.zero
      for index in colors.indices {
        var delta = bend - points[index]
        delta.x *= min(max(aspect, 0.7), 1.3)
        let weight = 1 / pow(simd_length_squared(delta) + 0.05, 1.8)
        sum += colors[index].value * weight
        total += weight
      }
      return OKLab(sum / total)
    }
  }

  /// Colors from top to bottom, leaning a little.
  private static func fall(_ colors: [OKLab]) -> Sampler {
    { point, aspect in
      let place = min(max(point.y + (point.x - 0.5) * 0.16, 0), 1) * Float(colors.count - 1)
      let index = min(Int(place), colors.count - 2)
      return colors[index].mixed(with: colors[index + 1], place - Float(index))
    }
  }

  /// Ridges in front of each other, each lit along its edge and dropping a soft shadow on the one behind.
  private static func ridges(_ colors: [OKLab], seed: Float, pixel: Float) -> Sampler {
    struct Ridge {
      let edge: OKLab, body: OKLab
      let y: Float, slope: Float, wave: SIMD2<Float>, turn: SIMD2<Float>, depth: Float
    }
    let count = (colors.count - 2) / 2
    let ridges = (0 ..< count).map { index -> Ridge in
      let i = Float(index), side: Float = index.isMultiple(of: 2) ? 1 : -1
      return Ridge(
        edge: colors[2 + index * 2], body: colors[3 + index * 2],
        y: 0.27 + 0.21 * i, slope: side * (0.24 + 0.07 * sin(seed * 3 + i)),
        wave: SIMD2(0.055 + 0.022 * sin(seed + i * 2.1), 0.020 + 0.008 * cos(seed * 2 + i)),
        turn: SIMD2(seed + i * 2.4, seed * 2.3 + i * 1.3), depth: 0.20 + 0.03 * i
      )
    }
    return { point, aspect in
      // Sideways in the same unit as down, so a wide window shows more of the ridges and doesn't stretch them.
      let x = (point.x - 0.5) * aspect
      var color = colors[0].mixed(with: colors[1], min(1, point.y / 0.5))
      for ridge in ridges {
        let edge = ridge.y + ridge.slope * x + ridge.wave.x * sin(x * 3.6 + ridge.turn.x)
          + ridge.wave.y * sin(x * 8.3 + ridge.turn.y)
        let below = point.y - edge
        if below < -0.12 { continue }
        if below < pixel {
          let shade = exp(min(below, 0) / 0.035) * 0.05
          color.value.x -= shade
        }
        guard below > -pixel else { continue }
        // Lit at the edge, then falling into the body's color.
        let fall = 1 - exp(-max(below, 0) / ridge.depth * 2.2)
        color = color.mixed(with: ridge.edge.mixed(with: ridge.body, fall), smoothstep(-pixel, pixel, below))
      }
      return color
    }
  }
}

extension ChatBackgroundLook {
  var shape: ChatBackgroundRecipe.Shape {
    if photo != nil { return .fall }
    if let recipe = paint.recipe { return recipe.shape }
    return paint == .accent ? .blend : .flat
  }

  /// The paint's colors in this appearance.
  var colors: [OKLab] {
    if let photo { return [photo.top, photo.average, photo.bottom].map { isDark ? OKLab($0).dimmed : OKLab($0) } }
    if let recipe = paint.recipe {
      return (isDark ? recipe.dark : recipe.light).map { OKLab(lightness: $0.0, chroma: $0.1, hue: $0.2 * .pi / 180) }
    }
    switch paint {
    case .custom:
      let color = OKLab(custom ?? canvas)
      // The color as picked; at night the same hue, dark.
      return [isDark ? OKLab(lightness: min(color.lightness, 0.16 + 0.17 * color.lightness), chroma: color.chroma * 0.6, hue: color.hue) : color]
    case .accent:
      return [
        accentTone(-34, light: (0.87, 0.095), dark: (0.36, 0.090)), accentTone(4, light: (0.77, 0.120), dark: (0.28, 0.100)),
        accentTone(30, light: (0.85, 0.090), dark: (0.33, 0.095)), accentTone(-12, light: (0.74, 0.125), dark: (0.21, 0.075)),
      ]
    default: return [OKLab(canvas)]
    }
  }

  /// A tone around the theme's accent; a gray accent (Ash) gives grays.
  private func accentTone(_ shift: Float, light: (Float, Float), dark: (Float, Float)) -> OKLab {
    let accent = OKLab(accent), tone = isDark ? dark : light
    return OKLab(
      lightness: tone.0, chroma: tone.1 * min(1, accent.chroma / 0.13), hue: accent.hue + shift * .pi / 180
    )
  }
}
