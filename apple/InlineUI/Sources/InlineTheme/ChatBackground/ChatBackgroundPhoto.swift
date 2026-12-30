import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The person's own picture behind their chats. The file stays on this device; the colors measured from it when it was
/// picked are here, so bars and labels fit before it is read.
public struct ChatBackgroundPhoto: Codable, Hashable, Sendable {
  public let id: UUID
  let average: ThemeColorValue
  let top: ThemeColorValue
  let bottom: ThemeColorValue
}

/// Where the picked photo is kept: one at a time.
public enum ChatBackgroundPhotos {
  /// Enough for the largest phone and a sharp Mac window.
  private static let longSide = 2560

  /// Under the app's own name: the direct Mac build is not sandboxed and shares Application Support with other apps.
  static let directory = URL.applicationSupportDirectory
    .appending(path: Bundle.main.bundleIdentifier ?? "chat.inline", directoryHint: .isDirectory)
    .appending(path: "ChatBackground", directoryHint: .isDirectory)

  static func name(_ photo: ChatBackgroundPhoto) -> String { "\(photo.id.uuidString).jpg" }

  /// Keeps a scaled copy of the picture and drops the one before it. Reads and writes files: call it off the main
  /// thread. nil when the data is no picture or can't be kept.
  public static func keep(_ data: Data) -> ChatBackgroundPhoto? { keep(data, in: directory) }

  static func keep(_ data: Data, in directory: URL) -> ChatBackgroundPhoto? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil), let picture = scaled(source, to: longSide),
          let photo = measured(picture)
    else { return nil }
    let files = FileManager.default
    do {
      try files.createDirectory(at: directory, withIntermediateDirectories: true)
      let old = try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      guard let target = CGImageDestinationCreateWithURL(
        directory.appending(path: name(photo)) as CFURL, UTType.jpeg.identifier as CFString, 1, nil
      ) else { return nil }
      CGImageDestinationAddImage(target, picture, [kCGImageDestinationLossyCompressionQuality: 0.88] as CFDictionary)
      guard CGImageDestinationFinalize(target) else { return nil }
      for file in old where file.pathExtension == "jpg" { try? files.removeItem(at: file) }
      return photo
    } catch { return nil }
  }

  /// Deletes the kept photo, for signing out.
  public static func removeAll() { removeAll(in: directory) }

  static func removeAll(in directory: URL) { try? FileManager.default.removeItem(at: directory) }

  /// The photo filling a chat of this shape. `length` nil gives a tiny one, quick enough for a first frame.
  static func picture(
    _ photo: ChatBackgroundPhoto, in directory: URL = directory, dims: Bool, aspect: CGFloat, length: Int?
  ) -> CGImage? {
    guard let source = CGImageSourceCreateWithURL(directory.appending(path: name(photo)) as CFURL, nil),
          let full = scaled(source, to: length.map { min($0 * 2, longSide) } ?? 64)
    else { return nil }
    // The middle, as large as fits.
    let width = CGFloat(full.width), height = CGFloat(full.height)
    let size = width / height > aspect
      ? CGSize(width: height * aspect, height: height) : CGSize(width: width, height: width / aspect)
    guard let part = full.cropping(to: CGRect(
      x: (width - size.width) / 2, y: (height - size.height) / 2, width: size.width, height: size.height
    ).integral) else { return nil }
    let target = min(CGFloat(length ?? 64) / max(size.width, size.height), 1)
    let bounds = CGRect(x: 0, y: 0, width: (size.width * target).rounded(), height: (size.height * target).rounded())
    guard bounds.width > 0, bounds.height > 0, let context = CGContext(
      data: nil, width: Int(bounds.width), height: Int(bounds.height), bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.displayP3)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else { return nil }
    context.interpolationQuality = .high
    context.draw(part, in: bounds)
    if dims {
      context.setFillColor(CGColor(gray: 0, alpha: 0.3))
      context.fill(bounds)
    }
    return context.makeImage()
  }

  // MARK: - Pixels

  /// Upright, whatever way the camera was held.
  private static func scaled(_ source: CGImageSource, to length: Int) -> CGImage? {
    CGImageSourceCreateThumbnailAtIndex(source, 0, [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: length,
    ] as CFDictionary)
  }

  static func measured(_ picture: CGImage) -> ChatBackgroundPhoto? {
    let columns = 24, rows = 24
    var pixels = [UInt8](repeating: 0, count: columns * rows * 4)
    let drawn = pixels.withUnsafeMutableBytes { bytes -> Bool in
      guard let context = CGContext(
        data: bytes.baseAddress, width: columns, height: rows, bitsPerComponent: 8, bytesPerRow: columns * 4,
        space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
      ) else { return false }
      context.interpolationQuality = .high
      context.draw(picture, in: CGRect(x: 0, y: 0, width: columns, height: rows))
      return true
    }
    guard drawn else { return nil }
    let colors = (0 ..< columns * rows).map { index in
      OKLab(ThemeColorValue(
        red: Double(pixels[index * 4]) / 255, green: Double(pixels[index * 4 + 1]) / 255,
        blue: Double(pixels[index * 4 + 2]) / 255
      ))
    }
    func average(_ colors: ArraySlice<OKLab>) -> ThemeColorValue {
      OKLab(colors.reduce(SIMD3<Float>.zero) { $0 + $1.value } / Float(colors.count)).themeColor
    }
    return ChatBackgroundPhoto(
      id: UUID(), average: average(colors[...]), top: average(colors.prefix(columns * 3)),
      bottom: average(colors.suffix(columns * 3))
    )
  }
}
