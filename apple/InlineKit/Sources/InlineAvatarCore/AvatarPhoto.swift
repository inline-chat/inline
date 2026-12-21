import CoreGraphics
import Foundation
import ImageIO

/// How a profile photo is drawn in its square.
///
/// An opaque photo is a circle. A transparent one, such as a character, a logo or a rounded icon, is
/// shown whole with nothing behind it: cropping it to the circle would cut the drawing and leave the
/// empty parts to be filled with a color.
public enum AvatarPhotoShape: Sendable, Equatable {
  /// Fills the square, cropped to its circle.
  case circle
  /// Fits the square, uncropped and without a background.
  case cutout

  public init(transparent: Bool) {
    self = transparent ? .cutout : .circle
  }

  /// Reads the pixels. For photos the server says nothing about: one just picked, or one it hasn't
  /// checked.
  public init(_ image: CGImage) {
    self.init(transparent: AvatarPhoto.isTransparent(image))
  }

  /// Where a photo of `imageSize` goes in `bounds`: filling it, or for a cutout fitting inside it.
  public func rect(for imageSize: CGSize, in bounds: CGRect) -> CGRect {
    guard imageSize.width > 0, imageSize.height > 0 else { return bounds }
    let horizontal = bounds.width / imageSize.width
    let vertical = bounds.height / imageSize.height
    let scale = self == .cutout ? min(horizontal, vertical) : max(horizontal, vertical)
    let size = CGSize(width: imageSize.width * scale, height: imageSize.height * scale)
    return CGRect(
      x: bounds.midX - size.width / 2,
      y: bounds.midY - size.height / 2,
      width: size.width,
      height: size.height
    )
  }
}

public enum AvatarPhoto {
  /// Whether some part of `image` is see-through, from its pixels.
  public static func isTransparent(_ image: CGImage) -> Bool {
    AvatarAlphaSample(image)?.isTransparent == true
  }

  /// Draws `image` in its shape into `bounds`. For bitmaps the system shows as they are:
  /// notification attachments, menus and Spotlight results.
  public static func draw(_ image: CGImage, in context: CGContext, bounds: CGRect) {
    let shape = AvatarPhotoShape(image)
    context.saveGState()
    if shape == .circle {
      context.addEllipse(in: bounds)
      context.clip()
    }
    context.interpolationQuality = .high
    context.draw(image, in: shape.rect(for: CGSize(width: image.width, height: image.height), in: bounds))
    context.restoreGState()
  }

  /// A photo ready to upload.
  public struct Encoded: Sendable {
    public let data: Data
    /// PNG when the photo has transparency to keep, else JPEG.
    public let isPNG: Bool
  }

  /// Center-crops `image` to a square, or pads a cutout into one so none of it is lost, and encodes
  /// its pixels only, without the original's location or camera metadata.
  public static func encodeSquare(_ image: CGImage, maximumSide: Int, jpegQuality: CGFloat = 0.86) -> Encoded? {
    let sample = AvatarAlphaSample(image)
    let shape = AvatarPhotoShape(transparent: sample?.isTransparent == true)
    let longestSide = shape == .cutout ? max(image.width, image.height) : min(image.width, image.height)
    let side = min(longestSide, maximumSide)
    guard side > 0, let context = bitmapContext(width: side, height: side) else { return nil }
    context.interpolationQuality = .high
    context.draw(image, in: shape.rect(
      for: CGSize(width: image.width, height: image.height),
      in: CGRect(x: 0, y: 0, width: side, height: side)
    ))
    guard let output = context.makeImage() else { return nil }
    return encode(output, keepsTransparency: sample?.needsAlphaChannel == true, jpegQuality: jpegQuality)
  }

  /// Encodes `image` as it is.
  public static func encode(_ image: CGImage, jpegQuality: CGFloat = 0.86) -> Encoded? {
    encode(image, keepsTransparency: AvatarAlphaSample(image)?.needsAlphaChannel == true, jpegQuality: jpegQuality)
  }

  private static func encode(_ image: CGImage, keepsTransparency: Bool, jpegQuality: CGFloat) -> Encoded? {
    let data = NSMutableData()
    let type = (keepsTransparency ? "public.png" : "public.jpeg") as CFString
    guard let destination = CGImageDestinationCreateWithData(data, type, 1, nil) else { return nil }
    let properties: [CFString: Any] = keepsTransparency ? [:] : [kCGImageDestinationLossyCompressionQuality: jpegQuality]
    CGImageDestinationAddImage(destination, image, properties as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return nil }
    return Encoded(data: data as Data, isPNG: keepsTransparency)
  }

  static func bitmapContext(width: Int, height: Int) -> CGContext? {
    CGContext(
      data: nil,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )
  }
}

/// A photo's opacity, sampled on a small grid over all of it. Nil for photos without an alpha
/// channel, which is nearly all of them, so those cost nothing to check.
///
/// The server decides `transparent` the same way (`photoTransparency.ts`), as does the web app.
struct AvatarAlphaSample {
  private static let side = 32

  private let minimumAlpha: UInt8

  /// Some part of the photo is see-through. Stray pixels and hairline edges, which the grid averages
  /// away, don't count.
  var isTransparent: Bool { minimumAlpha < 128 }
  /// Some part is even faintly see-through, so the photo needs a format with an alpha channel.
  var needsAlphaChannel: Bool { minimumAlpha < 250 }

  init?(_ image: CGImage) {
    switch image.alphaInfo {
    case .none, .noneSkipFirst, .noneSkipLast: return nil
    default: break
    }
    let side = Self.side
    guard let context = AvatarPhoto.bitmapContext(width: side, height: side) else { return nil }
    context.interpolationQuality = .medium
    context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
    guard let pixels = context.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
    var minimumAlpha = UInt8.max
    for y in 0 ..< side {
      for x in 0 ..< side {
        minimumAlpha = min(minimumAlpha, pixels[y * context.bytesPerRow + x * 4 + 3])
      }
    }
    self.minimumAlpha = minimumAlpha
  }
}
