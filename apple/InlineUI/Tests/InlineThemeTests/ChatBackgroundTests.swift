import CoreGraphics
import Foundation
import ImageIO
@testable import InlineTheme
import Testing
#if canImport(AppKit)
import AppKit
#else
import UIKit
#endif

// One at a time: CoreGraphics smooths a few edge pixels differently while several drawings run at once.
@Suite("Chat backgrounds", .serialized)
struct ChatBackgroundTests {
  // MARK: Options

  @Test("choices survive being stored, and nothing stored means no background")
  func storage() throws {
    let name = "ChatBackgroundTests-\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: name))
    defer { defaults.removePersistentDomain(forName: name) }

    #expect(ChatBackgroundOptions.stored(in: defaults) == ChatBackgroundOptions())
    #expect(!ChatBackgroundOptions().isOn)

    var options = ChatBackgroundOptions()
    options.paint = .custom
    options.customColor = ThemeColorValue(rgb: 0x336699)
    options.symbols = .food
    options.store(in: defaults)
    #expect(ChatBackgroundOptions.stored(in: defaults) == options)
  }

  @Test("a choice that a later version drops falls back to its default and keeps the others")
  func removedChoice() throws {
    let json = #"{"paint":"lava","symbols":"food","photo":3,"later":true}"#
    let options = try JSONDecoder().decode(ChatBackgroundOptions.self, from: Data(json.utf8))
    #expect(options.paint == .none)
    #expect(options.symbols == .food)
    #expect(options.photo == nil)
  }

  @Test("names are stored on devices, so none may change or go")
  func storedNames() {
    #expect(ChatBackgroundPaint.allCases.map(\.rawValue).sorted() == [
      "accent", "bay", "candy", "canyon", "custom", "dawn", "dunes", "dusk", "ember", "hills", "lagoon", "lilac",
      "meadow", "mint", "nebula", "none", "peach", "photo", "rose", "sage", "sand", "sky", "slate",
    ])
    #expect(ChatBackgroundSymbols.allCases.map(\.rawValue).sorted() == [
      "code", "doodles", "food", "nature", "none", "play", "travel", "weather",
    ])
  }

  @Test("signing out takes the photo and leaves the rest")
  func signingOut() {
    var options = ChatBackgroundOptions()
    options.paint = .photo
    options.photo = ChatBackgroundPhoto(
      id: UUID(), average: ThemeColorValue(rgb: 0x808080), top: ThemeColorValue(rgb: 0xFFFFFF),
      bottom: ThemeColorValue(rgb: 0x000000)
    )
    #expect(options.withoutPhoto == ChatBackgroundOptions())
    options.paint = .lagoon
    options.symbols = .doodles
    #expect(options.withoutPhoto.photo == nil)
    #expect(options.withoutPhoto.paint == .lagoon && options.withoutPhoto.symbols == .doodles)
  }

  @Test("symbols go over colors and gradients, not over a photo")
  func symbolsOverPhoto() throws {
    let photo = ChatBackgroundPhoto(
      id: UUID(), average: ThemeColorValue(rgb: 0x808080), top: ThemeColorValue(rgb: 0xFFFFFF),
      bottom: ThemeColorValue(rgb: 0x000000)
    )
    #expect(try Self.look(.photo, symbols: .doodles) { $0.photo = photo }.symbols == .none)
    #expect(try Self.look(.sky, symbols: .doodles).symbols == .doodles)
    var withoutPhoto = ChatBackgroundOptions()
    withoutPhoto.paint = .photo
    #expect(!withoutPhoto.isOn)
  }

  // MARK: Drawing

  @Test("the same choice draws the same pixels", arguments: paints)
  func repeatable(paint: ChatBackgroundPaint) throws {
    let look = try Self.look(paint)
    let first = try Self.pixels(ChatBackgroundField.image(look, aspect: 0.5, length: 96))
    #expect(first == (try Self.pixels(ChatBackgroundField.image(look, aspect: 0.5, length: 96))))
  }

  @Test(
    "a pattern's edges meet: the step over a seam is no larger than the steps inside",
    arguments: ChatBackgroundSymbols.allCases.filter { $0 != .none }
  )
  func seamless(symbols: ChatBackgroundSymbols) throws {
    let image = try #require(ChatBackgroundTile.image(Self.look(.none, symbols: symbols), scale: 1))
    let side = image.width
    #expect(side == Int(ChatBackgroundTile.side) && image.height == side)
    let pixels = try Self.pixels(image)
    #expect(pixels.contains { $0 != 0 })
    func alpha(_ x: Int, _ y: Int) -> Int { Int(pixels[(y * side + x) * 4 + 3]) }
    func step(column x: Int) -> Int { (0 ..< side).reduce(0) { $0 + abs(alpha(x, $1) - alpha((x + 1) % side, $1)) } }
    func step(row y: Int) -> Int { (0 ..< side).reduce(0) { $0 + abs(alpha($1, y) - alpha($1, (y + 1) % side)) } }
    let columns = (0 ..< side - 1).map(step(column:)), rows = (0 ..< side - 1).map(step(row:))
    #expect(step(column: side - 1) <= columns.max() ?? 0)
    #expect(step(row: side - 1) <= rows.max() ?? 0)
  }

  @Test("every symbol exists on this system")
  func symbolNames() {
    for name in Set(ChatBackgroundSymbols.allCases.flatMap(\.systemNames)) {
      #expect(Self.hasSystemSymbol(name), "\(name)")
    }
  }

  // MARK: Photo

  @Test("a photo is kept smaller, replaces the one before, and is measured from top to bottom")
  func photo() throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: "ChatBackgroundTests-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    // Blue over orange, larger than what is kept.
    let first = try #require(ChatBackgroundPhotos.keep(Self.testPhoto(width: 3000, height: 2000), in: directory))
    #expect(first.top.blue > first.top.red)
    #expect(first.bottom.red > first.bottom.blue)

    let second = try #require(ChatBackgroundPhotos.keep(Self.testPhoto(width: 300, height: 200), in: directory))
    #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path) == [ChatBackgroundPhotos.name(second)])

    let picture = try #require(ChatBackgroundPhotos.picture(
      second, in: directory, dims: false, aspect: 0.5, length: nil
    ))
    #expect(abs(Double(picture.width) / Double(picture.height) - 0.5) < 0.02)
    #expect(ChatBackgroundPhotos.keep(Data("not a photo".utf8), in: directory) == nil)

    ChatBackgroundPhotos.removeAll(in: directory)
    #expect(!FileManager.default.fileExists(atPath: directory.path))
  }

  @Test("a photo whose file is gone leaves its colors behind the messages")
  func missingPhoto() throws {
    let photo = ChatBackgroundPhoto(
      id: UUID(), average: ThemeColorValue(rgb: 0x808080), top: ThemeColorValue(rgb: 0x2040C0),
      bottom: ThemeColorValue(rgb: 0xC06020)
    )
    let look = try Self.look(.photo) { $0.photo = photo }
    let colors = ChatBackgroundField.sampler(look)
    #expect(ChatBackgroundField.image(look, aspect: 0.5) != nil)
    #expect(colors(SIMD2(0.5, 0), 0.5).themeColor.blue > colors(SIMD2(0.5, 1), 0.5).themeColor.blue)
    // The full picture is not made up, so it is tried again.
    #expect(ChatBackgroundField.image(look, aspect: 0.5, length: 2000) == nil)
  }

  // MARK: Legibility

  @Test("names right on a background stay readable in every theme", arguments: ThemeAppearanceVariant.allCases)
  func labels(variant: ThemeAppearanceVariant) throws {
    for preset in AppThemePreset.allCases {
      for paint in Self.paints {
        let look = try Self.look(paint, preset: preset, variant)
        let label = look.labelColor
        let color = ChatBackgroundField.sampler(look)
        for step in 0 ..< 64 {
          let ground = color(SIMD2((Float(step % 8) + 0.5) / 8, (Float(step / 8) + 0.5) / 8), 0.5).srgb
          let ratio = Self.contrast(Self.over(ground, Float(label.red), alpha: Float(label.alpha)), ground)
          #expect(ratio >= 3, "\(preset) \(paint) \(variant): \(ratio)")
        }
      }
    }
  }

  @Test("bubbles on a background read at least as well as plain ones and have more color")
  func bubbles() throws {
    let white = SIMD3<Float>(repeating: 1)
    for preset in AppThemePreset.allCases {
      for variant in ThemeAppearanceVariant.allCases {
        let bubble = Self.theme(preset, variant).bubble
        let light = ThemeCatalog.messageBubbleGradientOverlayAlphas(variant: variant, outgoing: true)
        let vivid = try Self.look(.accent, preset: preset, variant).bubble
        let old = [light.top, light.bottom].map { Self.contrast(white, Self.over(OKLab(bubble).srgb, 1, alpha: Float($0))) }
        let new = [vivid.top, vivid.bottom].map { Self.contrast(white, OKLab($0).srgb) }
        #expect(new[0] + new[1] >= old[0] + old[1], "\(preset) \(variant): \(old) → \(new)")
        #expect(new[0] >= 2.4, "\(preset) \(variant): \(new)")
        if OKLab(bubble).chroma > 0.05 {
          let old = Self.over(OKLab(bubble).srgb, 1, alpha: Float(light.top))
          let oldColor = OKLab(ThemeColorValue(red: Double(old.x), green: Double(old.y), blue: Double(old.z)))
          #expect(OKLab(vivid.bottom).chroma > oldColor.chroma, "\(preset) \(variant)")
        }
      }
    }
  }

  // MARK: Helpers

  private static let paints = ChatBackgroundPaint.colors + ChatBackgroundPaint.gradients

  private static func look(
    _ paint: ChatBackgroundPaint, symbols: ChatBackgroundSymbols = .none, preset: AppThemePreset = .system,
    _ variant: ThemeAppearanceVariant = .light, change: (inout ChatBackgroundOptions) -> Void = { _ in }
  ) throws -> ChatBackgroundLook {
    var options = ChatBackgroundOptions()
    options.paint = paint
    options.symbols = symbols
    change(&options)
    let theme = theme(preset, variant)
    return try #require(options.look(canvas: theme.canvas, accent: theme.primary, variant: variant))
  }

  private static func theme(_ preset: AppThemePreset, _ variant: ThemeAppearanceVariant) -> ThemePalette {
    ThemeCatalog.palette(
      preset: preset, variant: variant, systemCanvas: ThemeColorValue(rgb: variant == .dark ? 0x1E1E1E : 0xFFFFFF)
    )
  }

  private static func pixels(_ image: CGImage?) throws -> Data {
    let image = try #require(image)
    let context = try #require(CGContext(
      data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ))
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    return Data(bytes: try #require(context.data), count: image.width * 4 * image.height)
  }

  private static func over(_ ground: SIMD3<Float>, _ value: Float, alpha: Float) -> SIMD3<Float> {
    ground * (1 - alpha) + SIMD3(repeating: value) * alpha
  }

  private static func contrast(_ a: SIMD3<Float>, _ b: SIMD3<Float>) -> Double {
    func luminance(_ color: SIMD3<Float>) -> Double {
      func linear(_ v: Float) -> Double { v <= 0.04045 ? Double(v) / 12.92 : pow((Double(v) + 0.055) / 1.055, 2.4) }
      return 0.2126 * linear(color.x) + 0.7152 * linear(color.y) + 0.0722 * linear(color.z)
    }
    let first = luminance(a), second = luminance(b)
    return (max(first, second) + 0.05) / (min(first, second) + 0.05)
  }

  private static func hasSystemSymbol(_ name: String) -> Bool {
    #if canImport(AppKit)
    NSImage(systemSymbolName: name, accessibilityDescription: nil) != nil
    #else
    UIImage(systemName: name) != nil
    #endif
  }

  private static func testPhoto(width: Int, height: Int) throws -> Data {
    let context = try #require(CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ))
    context.setFillColor(red: 1, green: 0.5, blue: 0.1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height / 2))
    context.setFillColor(red: 0.1, green: 0.3, blue: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: height / 2, width: width, height: height / 2))
    let data = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil))
    CGImageDestinationAddImage(destination, try #require(context.makeImage()), nil)
    #expect(CGImageDestinationFinalize(destination))
    return data as Data
  }
}
