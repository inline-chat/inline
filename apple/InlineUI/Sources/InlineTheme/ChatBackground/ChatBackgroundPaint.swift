import Foundation

/// The color under a chat: one color, a gradient, or the person's own photo. The names are stored, so they stay; how one
/// looks can change.
public enum ChatBackgroundPaint: String, CaseIterable, Codable, Identifiable, Sendable {
  case none
  // One color
  case sky, mint, sage, sand, peach, rose, lilac, slate, custom
  // Gradients
  case accent, dawn, lagoon, meadow, candy, nebula, ember, bay, dunes, hills, canyon, dusk
  case photo

  public var id: String { rawValue }

  public static let colors: [Self] = [.sky, .mint, .sage, .sand, .peach, .rose, .lilac, .slate]
  public static let gradients: [Self] = [
    .accent, .dawn, .lagoon, .meadow, .candy, .nebula, .ember, .dusk, .bay, .dunes, .hills, .canyon,
  ]
}

/// How a paint is made in light and dark. Every color is (lightness, chroma, hue in degrees) in OKLCH.
struct ChatBackgroundRecipe {
  typealias Tone = (Float, Float, Float)

  enum Shape {
    case flat
    /// Colors poured into each other.
    case blend
    /// Colors from top to bottom.
    case fall
    /// Lit ridges, one behind the other: the sky's two colors, then each ridge's edge and body from back to front.
    case ridges
  }

  let shape: Shape
  let light: [Tone]
  let dark: [Tone]
  /// The hue of an outgoing bubble that belongs on it.
  let bubble: Float
  /// Gives each picture of ridges its own lines.
  var seed: Float = 0
}

extension ChatBackgroundPaint {
  /// nil for what depends on something else: the theme, the person's color, a photo.
  var recipe: ChatBackgroundRecipe? {
    switch self {
    case .none, .custom, .accent, .photo: nil
    case .sky: .init(shape: .flat, light: [(0.83, 0.078, 235)], dark: [(0.30, 0.062, 245)], bubble: 252)
    case .mint: .init(shape: .flat, light: [(0.86, 0.082, 172)], dark: [(0.30, 0.050, 178)], bubble: 165)
    case .sage: .init(shape: .flat, light: [(0.82, 0.062, 138)], dark: [(0.29, 0.038, 142)], bubble: 148)
    case .sand: .init(shape: .flat, light: [(0.88, 0.050, 82)], dark: [(0.29, 0.030, 72)], bubble: 48)
    case .peach: .init(shape: .flat, light: [(0.85, 0.082, 52)], dark: [(0.31, 0.058, 42)], bubble: 38)
    case .rose: .init(shape: .flat, light: [(0.83, 0.082, 8)], dark: [(0.30, 0.066, 6)], bubble: 8)
    case .lilac: .init(shape: .flat, light: [(0.82, 0.080, 303)], dark: [(0.30, 0.074, 296)], bubble: 296)
    case .slate: .init(shape: .flat, light: [(0.80, 0.024, 255)], dark: [(0.27, 0.018, 258)], bubble: 256)

    case .dawn:
      .init(
        shape: .blend,
        light: [(0.88, 0.090, 62), (0.80, 0.120, 18), (0.78, 0.110, 318), (0.86, 0.075, 280)],
        dark: [(0.42, 0.100, 42), (0.34, 0.115, 10), (0.27, 0.105, 312), (0.22, 0.080, 278)],
        bubble: 352
      )
    case .lagoon:
      .init(
        shape: .blend,
        light: [(0.86, 0.100, 182), (0.76, 0.118, 226), (0.90, 0.085, 158), (0.72, 0.120, 252)],
        dark: [(0.38, 0.076, 186), (0.29, 0.085, 236), (0.34, 0.072, 164), (0.22, 0.088, 262)],
        bubble: 248
      )
    case .meadow:
      .init(
        shape: .blend,
        light: [(0.87, 0.105, 112), (0.75, 0.110, 152), (0.90, 0.110, 100), (0.79, 0.105, 140)],
        dark: [(0.35, 0.072, 140), (0.25, 0.058, 166), (0.38, 0.080, 128), (0.28, 0.066, 152)],
        bubble: 146
      )
    case .candy:
      .init(
        shape: .blend,
        light: [(0.84, 0.105, 352), (0.78, 0.115, 306), (0.90, 0.075, 42), (0.79, 0.105, 262)],
        dark: [(0.36, 0.115, 350), (0.28, 0.115, 304), (0.38, 0.088, 26), (0.25, 0.100, 270)],
        bubble: 330
      )
    case .nebula:
      .init(
        shape: .blend,
        light: [(0.72, 0.135, 286), (0.80, 0.115, 326), (0.77, 0.110, 238), (0.68, 0.145, 300)],
        dark: [(0.27, 0.130, 282), (0.35, 0.140, 330), (0.29, 0.105, 246), (0.19, 0.085, 290)],
        bubble: 290
      )
    case .ember:
      .init(
        shape: .blend,
        light: [(0.85, 0.120, 76), (0.76, 0.140, 38), (0.89, 0.095, 92), (0.74, 0.130, 14)],
        dark: [(0.42, 0.100, 62), (0.32, 0.115, 32), (0.28, 0.095, 8), (0.21, 0.060, 350)],
        bubble: 32
      )
    case .dusk:
      .init(
        shape: .fall,
        light: [(0.70, 0.120, 274), (0.78, 0.115, 322), (0.86, 0.105, 32), (0.91, 0.090, 78)],
        dark: [(0.19, 0.070, 276), (0.27, 0.105, 300), (0.38, 0.115, 2), (0.50, 0.110, 48)],
        bubble: 300
      )
    case .bay:
      .init(
        shape: .ridges,
        light: [
          (0.90, 0.050, 215), (0.94, 0.036, 200), (0.88, 0.085, 208), (0.80, 0.095, 224),
          (0.83, 0.105, 228), (0.71, 0.128, 246), (0.77, 0.120, 244), (0.60, 0.165, 262),
        ],
        dark: [
          (0.19, 0.045, 262), (0.27, 0.070, 254), (0.46, 0.095, 226), (0.25, 0.082, 254),
          (0.42, 0.120, 246), (0.21, 0.085, 266), (0.38, 0.140, 264), (0.14, 0.060, 274),
        ],
        bubble: 256, seed: 1.7
      )
    case .dunes:
      .init(
        shape: .ridges,
        light: [
          (0.90, 0.060, 72), (0.94, 0.045, 84), (0.90, 0.085, 70), (0.82, 0.105, 54),
          (0.86, 0.110, 56), (0.74, 0.130, 40), (0.80, 0.130, 40), (0.64, 0.145, 22),
        ],
        dark: [
          (0.20, 0.045, 330), (0.32, 0.080, 20), (0.56, 0.120, 50), (0.29, 0.090, 24),
          (0.48, 0.135, 34), (0.23, 0.082, 10), (0.40, 0.130, 18), (0.15, 0.050, 350),
        ],
        bubble: 36, seed: 4.2
      )
    case .hills:
      .init(
        shape: .ridges,
        light: [
          (0.84, 0.080, 232), (0.93, 0.045, 205), (0.88, 0.085, 178), (0.80, 0.095, 166),
          (0.88, 0.120, 136), (0.74, 0.130, 146), (0.90, 0.145, 118), (0.70, 0.150, 138),
        ],
        dark: [
          (0.20, 0.050, 254), (0.30, 0.060, 222), (0.42, 0.075, 186), (0.24, 0.055, 178),
          (0.44, 0.095, 148), (0.21, 0.056, 158), (0.46, 0.110, 126), (0.15, 0.040, 150),
        ],
        bubble: 158, seed: 7.9
      )
    case .canyon:
      .init(
        shape: .ridges,
        light: [
          (0.80, 0.105, 290), (0.90, 0.075, 330), (0.86, 0.105, 338), (0.76, 0.130, 318),
          (0.82, 0.130, 8), (0.69, 0.155, 326), (0.78, 0.140, 330), (0.58, 0.175, 298),
        ],
        dark: [
          (0.20, 0.090, 282), (0.34, 0.130, 306), (0.52, 0.160, 344), (0.25, 0.115, 306),
          (0.46, 0.165, 326), (0.21, 0.105, 296), (0.40, 0.165, 304), (0.13, 0.065, 288),
        ],
        bubble: 312, seed: 2.9
      )
    }
  }
}
