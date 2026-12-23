import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import StickerMedia

@Suite struct StickerFramesTests {
  private func sample(_ name: String) throws -> Data {
    try Data(contentsOf: #require(Bundle.module.url(forResource: name, withExtension: nil, subdirectory: "Samples")))
  }

  private func shape(_ frames: StickerFrames) -> [Int] { [frames.width, frames.height, frames.starts.count] }

  /// A frame's pixels as [blue, green, red, alpha], drawn with some padding after each row.
  private func pixels(_ frames: StickerFrames, frame: Int, padding: Int = 64) throws -> (Int, Int) -> [UInt8] {
    let bytesPerRow = frames.width * 4 + padding
    var bytes = [UInt8](repeating: 0xAB, count: bytesPerRow * frames.height)
    let isDrawn = bytes.withUnsafeMutableBytes {
      frames.draw(frame, on: StickerCanvas(
        pixels: $0.baseAddress!, width: frames.width, height: frames.height, bytesPerRow: bytesPerRow
      ))
    }
    try #require(isDrawn)
    let drawn = bytes
    return { x, y in (0 ..< 4).map { drawn[y * bytesPerRow + x * 4 + $0] } }
  }

  @Test func webMKeepsItsTransparencyAndTiming() throws {
    let frames = try #require(StickerFrames.open(sample("alpha.webm"), format: .webM, side: 512))
    #expect(shape(frames) == [512, 512, 90])
    #expect(abs(frames.duration - 3) < 0.05)
    let pixel = try pixels(frames, frame: 0)
    #expect(pixel(0, 0) == [0, 0, 0, 0])
    #expect(pixel(256, 256)[3] > 200)
  }

  @Test func webMIsDrawnSmallerWhenShownSmaller() throws {
    let frames = try #require(StickerFrames.open(sample("alpha.webm"), format: .webM, side: 160))
    #expect(frames.width == 170)
    let pixel = try pixels(frames, frame: 10)
    #expect(pixel(0, 0) == [0, 0, 0, 0])
    #expect(pixel(85, 85)[3] > 200)
  }

  @Test func webMFramesAreTheSameAfterSkippingAndLooping() throws {
    let data = try sample("alpha.webm")
    let frames = try #require(StickerFrames.open(data, format: .webM, side: 512))
    let first = try pixels(frames, frame: 5)
    _ = try pixels(frames, frame: 80)
    let again = try pixels(frames, frame: 5)
    #expect(again(256, 140) == first(256, 140))
  }

  @Test func webMWhosePicturesAreNotTheSizeItSaysIsRefused() throws {
    var data = try sample("alpha.webm")
    // The header's PixelWidth and PixelHeight, 512, made 128. The pictures stay 512.
    for element in [[0xB0, 0x82, 2, 0], [0xBA, 0x82, 2, 0]] as [[UInt8]] {
      let place = try #require(data.firstRange(of: Data(element)))
      data[place.lowerBound + 2] = 0
      data[place.lowerBound + 3] = 128
    }
    let frames = try #require(StickerFrames.open(data, format: .webM, side: 512))
    #expect(shape(frames).prefix(2) == [128, 128])
    // Room for what would be written without the check, so a failure here is a failure and not a crash.
    let bytesPerRow = 512 * 4
    var bytes = [UInt8](repeating: 0xAB, count: bytesPerRow * 512)
    let isDrawn = bytes.withUnsafeMutableBytes {
      frames.draw(0, on: StickerCanvas(pixels: $0.baseAddress!, width: 128, height: 128, bytesPerRow: bytesPerRow))
    }
    #expect(!isDrawn)
    #expect(bytes.allSatisfy { $0 == 0xAB })
  }

  @Test func stillSkipsAnEmptyBeginning() throws {
    let frames = try #require(StickerFrames.open(sample("circle.tgs"), format: .lottie, side: 64))
    var bytes = [UInt8](repeating: 0, count: 64 * 64 * 4)
    let still = bytes.withUnsafeMutableBytes {
      frames.drawStill(on: StickerCanvas(pixels: $0.baseAddress!, width: 64, height: 64, bytesPerRow: 64 * 4))
    }
    #expect(try #require(still) > 0)
    #expect(bytes[(32 * 64 + 32) * 4 + 3] == 255)
  }

  @Test func lottieIsDrawnAtAnySize() throws {
    let frames = try #require(StickerFrames.open(sample("circle.tgs"), format: .lottie, side: 100))
    #expect(shape(frames) == [100, 100, 30])
    #expect(frames.duration == 1)
    let empty = try pixels(frames, frame: 0)
    #expect(empty(50, 50)[3] == 0)
    let last = try pixels(frames, frame: 29)
    #expect(last(50, 50) == [0, 0, 255, 255])
    #expect(last(1, 1) == [0, 0, 0, 0])
    let packed = try pixels(frames, frame: 29, padding: 0)
    #expect(packed(50, 50) == [0, 0, 255, 255])
  }

  @Test func picturesAreFittedAndNotEnlarged() throws {
    let context = try #require(CGContext(
      data: nil, width: 60, height: 30, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ))
    context.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: 30, height: 30))
    let data = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(destination, try #require(context.makeImage()), nil)
    CGImageDestinationFinalize(destination)

    let whole = try #require(StickerFrames.open(data as Data, format: .still, side: 512))
    #expect(shape(whole) == [60, 30, 1])
    let small = try #require(StickerFrames.open(data as Data, format: .still, side: 20))
    #expect(shape(small) == [20, 10, 1])
    let pixel = try pixels(small, frame: 0)
    #expect(pixel(3, 5) == [255, 0, 0, 255])
    #expect(pixel(17, 5) == [0, 0, 0, 0])
  }

  @Test func framesFollowTheClockAndLoop() throws {
    let frames = try #require(StickerFrames.open(sample("circle.tgs"), format: .lottie, side: 32))
    let times: [TimeInterval] = [0, 0.034, 0.5, 0.999, 1, 1.5]
    let shown: [Int] = times.map { frames.frame(at: $0) }
    #expect(shown == [0, 1, 15, 29, 0, 15])
  }

  @Test func damagedFilesAreRefused() throws {
    let video = try sample("alpha.webm")
    #expect(StickerFrames.open(video.prefix(5_000), format: .webM, side: 512) == nil)
    #expect(StickerFrames.open(Data("hello".utf8), format: .webM, side: 512) == nil)
    #expect(StickerFrames.open(Data(), format: .lottie, side: 512) == nil)
    let cut = try sample("circle.tgs").dropLast(20)
    #expect(StickerFrames.open(cut, format: .lottie, side: 512) == nil)
    #expect(StickerFrames.open(Data("hello".utf8), format: .still, side: 512) == nil)
    #expect(StickerFrames.open(video, format: .webM, side: 0) == nil)
  }

  @Test func bigPhotosAreReadSmallerAndUpright() throws {
    let context = try #require(CGContext(
      data: nil, width: 3_000, height: 1_500, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ))
    context.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: 1_500, height: 1_500))
    let data = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil))
    // Held on its side: the picture's left is the photo's top.
    CGImageDestinationAddImage(destination, try #require(context.makeImage()), [kCGImagePropertyOrientation: 6] as CFDictionary)
    #expect(CGImageDestinationFinalize(destination))
    let frames = try #require(StickerFrames.open(data as Data, format: .still, side: 100))
    #expect(shape(frames) == [50, 100, 1])
    let pixel = try pixels(frames, frame: 0)
    #expect(pixel(25, 20)[2] > 200)
    #expect(pixel(25, 80)[2] < 50)
  }
}
