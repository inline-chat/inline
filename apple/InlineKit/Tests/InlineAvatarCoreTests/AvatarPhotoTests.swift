import CoreGraphics
import Foundation
import ImageIO
import Testing

@testable import InlineAvatarCore

@Suite("Avatar photo")
struct AvatarPhotoTests {
  @Test("a photo without an alpha channel is a circle")
  func opaquePhoto() throws {
    let photo = try image(hasAlpha: false) { $0.fill(CGRect(x: 0, y: 0, width: 200, height: 200)) }
    #expect(AvatarPhotoShape(photo) == .circle)
    #expect(AvatarPhoto.encodeSquare(photo, maximumSide: 100)?.isPNG == false)
  }

  @Test("an opaque photo saved with an alpha channel is a circle and uploads as JPEG")
  func opaquePhotoWithAlphaChannel() throws {
    let photo = try image { $0.fill(CGRect(x: 0, y: 0, width: 200, height: 200)) }
    #expect(AvatarPhotoShape(photo) == .circle)
    #expect(AvatarPhoto.encode(photo)?.isPNG == false)
  }

  @Test("a character on a transparent background is a cutout and uploads as PNG")
  func character() throws {
    let photo = try triangle()
    #expect(AvatarPhotoShape(photo) == .cutout)
    #expect(AvatarPhoto.encode(photo)?.isPNG == true)
    #expect(AvatarPhoto.encodeSquare(photo, maximumSide: 100)?.isPNG == true)
  }

  @Test("a photo already cropped to a circle or a rounded square is transparent, so it shows whole")
  func croppedPhotos() throws {
    let bounds = CGRect(x: 0, y: 0, width: 200, height: 200)
    let circle = try image { $0.fillEllipse(in: bounds) }
    let icon = try image { context in
      context.addPath(CGPath(roundedRect: bounds, cornerWidth: 45, cornerHeight: 45, transform: nil))
      context.fillPath()
    }
    for photo in [circle, icon] {
      #expect(AvatarPhoto.isTransparent(photo))
      #expect(AvatarPhotoShape(photo) == .cutout)
      #expect(AvatarPhoto.encode(photo)?.isPNG == true)
    }
  }

  @Test("clear areas at the ends of a wide photo count")
  func wideTransparentEnds() throws {
    let photo = try image(width: 400, height: 100) { $0.fill(CGRect(x: 100, y: 0, width: 200, height: 100)) }
    #expect(AvatarPhoto.isTransparent(photo))
  }

  @Test("stray pixels, a hairline edge and faint transparency leave a photo opaque")
  func nearlyOpaquePhotos() throws {
    let bounds = CGRect(x: 0, y: 0, width: 200, height: 200)
    let stray = try image { context in
      context.fill(bounds)
      context.clear(CGRect(x: 100, y: 100, width: 1, height: 1))
    }
    let hairline = try image { $0.fill(bounds.insetBy(dx: 1, dy: 1)) }
    let faint = try image { context in
      context.setAlpha(0.8)
      context.fill(bounds)
    }
    for photo in [stray, hairline, faint] {
      #expect(AvatarPhotoShape(photo) == .circle)
    }
    // Faint transparency still needs a file that can hold it.
    #expect(AvatarPhoto.encode(faint)?.isPNG == true)
  }

  @Test("a wide cutout is padded to a square instead of cropped")
  func wideCutout() throws {
    let logo = try image(width: 400, height: 100) { context in
      context.fill(CGRect(x: 0, y: 0, width: 60, height: 100))
      context.fill(CGRect(x: 340, y: 0, width: 60, height: 100))
    }
    let encoded = try #require(AvatarPhoto.encodeSquare(logo, maximumSide: 200))
    let square = try decode(encoded.data)
    #expect(square.width == 200)
    #expect(square.height == 200)
    // Both ends of the logo are still there, and the padding above it is clear.
    #expect(try alpha(of: square, x: 10, y: 100) > 250)
    #expect(try alpha(of: square, x: 190, y: 100) > 250)
    #expect(try alpha(of: square, x: 10, y: 10) == 0)
  }

  @Test("a wide photo is still center-cropped")
  func widePhoto() throws {
    let photo = try image(width: 400, height: 100, hasAlpha: false) {
      $0.fill(CGRect(x: 0, y: 0, width: 400, height: 100))
    }
    let square = try decode(try #require(AvatarPhoto.encodeSquare(photo, maximumSide: 200)).data)
    #expect(square.width == 100)
    #expect(square.height == 100)
  }

  @Test("drawing clips a photo to its circle and leaves a cutout whole")
  func draw() throws {
    let bounds = CGRect(x: 0, y: 0, width: 100, height: 100)
    let photo = try image { $0.fill(CGRect(x: 0, y: 0, width: 200, height: 200)) }
    let drawnPhoto = try image(width: 100, height: 100) { AvatarPhoto.draw(photo, in: $0, bounds: bounds) }
    #expect(try alpha(of: drawnPhoto, x: 2, y: 97) == 0)
    #expect(try alpha(of: drawnPhoto, x: 50, y: 50) == 255)

    let cutout = try triangle()
    let drawnCutout = try image(width: 100, height: 100) { AvatarPhoto.draw(cutout, in: $0, bounds: bounds) }
    // The triangle's foot reaches the square's corner, outside the circle.
    #expect(try alpha(of: drawnCutout, x: 4, y: 98) > 250)
    #expect(try alpha(of: drawnCutout, x: 5, y: 5) == 0)
  }

  /// Point up, filling the square's width at its foot.
  private func triangle() throws -> CGImage {
    try image { context in
      context.move(to: CGPoint(x: 0, y: 0))
      context.addLine(to: CGPoint(x: 200, y: 0))
      context.addLine(to: CGPoint(x: 100, y: 200))
      context.closePath()
      context.fillPath()
    }
  }

  private func image(
    width: Int = 200,
    height: Int = 200,
    hasAlpha: Bool = true,
    draw: (CGContext) -> Void
  ) throws -> CGImage {
    let alphaInfo: CGImageAlphaInfo = hasAlpha ? .premultipliedLast : .noneSkipLast
    let context = try #require(CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: alphaInfo.rawValue
    ))
    context.setFillColor(CGColor(red: 1, green: 0.8, blue: 0.1, alpha: 1))
    draw(context)
    return try #require(context.makeImage())
  }

  private func decode(_ data: Data) throws -> CGImage {
    let source = try #require(CGImageSourceCreateWithData(data as CFData, nil))
    return try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
  }

  /// `y` counts down from the top row.
  private func alpha(of image: CGImage, x: Int, y: Int) throws -> UInt8 {
    let context = try #require(AvatarPhoto.bitmapContext(width: image.width, height: image.height))
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    let pixels = try #require(context.data).assumingMemoryBound(to: UInt8.self)
    return pixels[y * context.bytesPerRow + x * 4 + 3]
  }
}
