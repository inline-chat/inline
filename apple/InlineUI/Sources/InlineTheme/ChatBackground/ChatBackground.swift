import CoreGraphics
import Foundation

/// The person's choices, kept on this device as one JSON string.
public struct ChatBackgroundOptions: Codable, Hashable, Sendable {
  public static let defaultsKey = "chatBackground"

  public var paint = ChatBackgroundPaint.none
  /// For `.custom`.
  public var customColor = ThemeColorValue(rgb: 0x9CC8F5)
  /// For `.photo`.
  public var photo: ChatBackgroundPhoto?
  /// Drawn over the paint, or over the plain chat; not over a photo.
  public var symbols = ChatBackgroundSymbols.none

  public init() {}

  /// Reads what it knows and keeps defaults for the rest: a choice that a later version drops falls back to none.
  public init(from decoder: any Decoder) throws {
    self.init()
    let values = try decoder.container(keyedBy: CodingKeys.self)
    func read<Value: Decodable>(_ key: CodingKeys, _ value: inout Value) {
      if let stored = try? values.decode(Value.self, forKey: key) { value = stored }
    }
    read(.paint, &paint)
    read(.customColor, &customColor)
    photo = try? values.decode(ChatBackgroundPhoto.self, forKey: .photo)
    read(.symbols, &symbols)
  }

  public static func stored(in defaults: UserDefaults = .standard) -> Self {
    guard let data = defaults.string(forKey: defaultsKey)?.data(using: .utf8),
          let options = try? JSONDecoder().decode(Self.self, from: data)
    else { return Self() }
    return options
  }

  public func store(in defaults: UserDefaults = .standard) {
    guard let data = try? JSONEncoder().encode(self) else { return }
    defaults.set(String(decoding: data, as: UTF8.self), forKey: Self.defaultsKey)
  }

  /// Whether the chat shows anything but its plain color.
  public var isOn: Bool {
    switch paint {
    case .none: symbols != .none
    case .photo: photo != nil
    default: true
    }
  }

  /// Without the person's photo, for signing out; the rest is as impersonal as the theme and stays.
  public var withoutPhoto: Self {
    var options = self
    options.photo = nil
    if paint == .photo { options.paint = .none }
    return options
  }

  /// How it looks on a theme's colors; nil when there is nothing to draw.
  public func look(
    canvas: ThemeColorValue, accent: ThemeColorValue, variant: ThemeAppearanceVariant
  ) -> ChatBackgroundLook? {
    guard isOn else { return nil }
    let hasSymbols = paint != .photo && symbols != .none
    return ChatBackgroundLook(
      paint: paint, custom: paint == .custom ? customColor : nil, photo: paint == .photo ? photo : nil,
      symbols: hasSymbols ? symbols : .none, variant: variant, canvas: canvas, accent: accent
    )
  }
}

/// A background on one theme and appearance: everything its pixels depend on.
public struct ChatBackgroundLook: Hashable, Sendable {
  public let paint: ChatBackgroundPaint
  let custom: ThemeColorValue?
  let photo: ChatBackgroundPhoto?
  public let symbols: ChatBackgroundSymbols
  public let variant: ThemeAppearanceVariant
  let canvas: ThemeColorValue
  let accent: ThemeColorValue

  var isDark: Bool { variant == .dark }

  /// A photo in a dark chat is a quarter darker, so it doesn't glare.
  var dimsPhoto: Bool { photo != nil && isDark }

  /// The same paint without symbols: everything its picture depends on.
  var paintOnly: Self {
    Self(paint: paint, custom: custom, photo: photo, symbols: .none, variant: variant, canvas: canvas, accent: accent)
  }

  // MARK: - Colors for what stands on it

  /// Its average color, and that of the strips under a chat's bars.
  public var averageColor: ThemeColorValue { average(rows: 0 ... 1) }
  public var topColor: ThemeColorValue { average(rows: 0 ... 0.12) }
  public var bottomColor: ThemeColorValue { average(rows: 0.88 ... 1) }

  /// For names and other small text right on it: dark on a light background, light on a dark one, whatever the
  /// appearance, since a photo can be either.
  public var labelColor: ThemeColorValue {
    isLight ? ThemeColorValue(rgb: 0x000000, alpha: 0.62) : ThemeColorValue(rgb: 0xFFFFFF, alpha: 0.78)
  }

  var isLight: Bool { OKLab(averageColor).lightness > 0.6 }

  /// Behind dates and notices, so nothing runs through them; `labelColor` doesn't apply there, the usual text does.
  public var capsuleColor: ThemeColorValue {
    isDark ? ThemeColorValue(rgb: 0x000000, alpha: 0.42) : ThemeColorValue(rgb: 0xFFFFFF, alpha: 0.72)
  }

  /// Incoming bubbles look dirty on color in the usual gray, so there they are white, or nearly black in the dark.
  /// nil keeps the usual one: on a chat that is white itself, or that only has symbols, these would vanish.
  public var incomingBubble: ThemeColorValue? {
    if isDark { return paint == .none ? nil : ThemeColorValue(rgb: 0x24262A) }
    return OKLab(averageColor).lightness < 0.95 ? ThemeColorValue(rgb: 0xFFFFFF) : nil
  }

  /// Outgoing bubbles on it.
  public var bubble: ThemeBubbleColors {
    ThemeBubbleColors.vivid(bubbleBase, variant: variant)
  }

  private var bubbleBase: ThemeColorValue {
    guard let hue = bubbleHue else { return accent }
    return OKLab.richest(lightness: 0.61, chroma: 0.2, hue: hue).themeColor
  }

  /// nil where the theme's own color fits best: on its own paints, on gray, on the plain chat, and on a photo, where a
  /// bubble in the photo's color would sink into it.
  private var bubbleHue: Float? {
    if let recipe = paint.recipe { return recipe.bubble * .pi / 180 }
    guard let color = custom.map({ OKLab($0) }), color.chroma > 0.03 else { return nil }
    return color.hue
  }

  private func average(rows: ClosedRange<Float>) -> ThemeColorValue {
    if let photo {
      let color = rows.lowerBound > 0.5 ? photo.bottom : rows.upperBound < 0.5 ? photo.top : photo.average
      return dimsPhoto ? OKLab(color).dimmed.themeColor : color
    }
    let color = ChatBackgroundField.sampler(self)
    var sum = SIMD3<Float>.zero
    for row in 0 ..< 6 {
      for column in 0 ..< 4 {
        let y = rows.lowerBound + (rows.upperBound - rows.lowerBound) * (Float(row) + 0.5) / 6
        sum += color(SIMD2((Float(column) + 0.5) / 4, y), 0.6).value
      }
    }
    return OKLab(sum / 24).themeColor
  }

  // MARK: - Pictures

  /// A small still picture for a picker.
  public func thumbnail(size: CGSize, scale: CGFloat) -> CGImage? {
    let width = Int(size.width * scale), height = Int(size.height * scale)
    guard width > 0, height > 0, let context = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else { return nil }
    let bounds = CGRect(x: 0, y: 0, width: width, height: height)
    context.interpolationQuality = .high
    if let picture = ChatBackgroundField.image(self, aspect: size.width / size.height, length: max(width, height)) {
      context.draw(picture, in: bounds)
    }
    // Zoomed out, so a small picture still shows several symbols.
    let zoom = min(size.width / 150, 1)
    if symbols != .none, let tile = ChatBackgroundTile.image(
      self, scale: scale * zoom, crop: CGSize(width: size.width / zoom, height: size.height / zoom)
    ) {
      context.draw(tile, in: bounds)
    }
    return context.makeImage()
  }
}

extension OKLab {
  /// A photo in a dark chat, a quarter darker.
  var dimmed: OKLab { OKLab(value * 0.75) }
}
