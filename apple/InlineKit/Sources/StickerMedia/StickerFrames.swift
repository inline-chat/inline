import CLottie
import CoreGraphics
import CWebM
import Foundation
import ImageIO
import zlib

/// How a sticker's file is made.
public enum StickerFileFormat: String, Codable, Sendable {
  case still, animatedWebP, lottie, webM

  public var isAnimated: Bool { self != .still }

  public var fileExtension: String {
    switch self {
    case .still, .animatedWebP: "webp"
    case .lottie: "tgs"
    case .webM: "webm"
    }
  }
}

/// Where a frame is drawn: premultiplied BGRA.
struct StickerCanvas {
  let pixels: UnsafeMutableRawPointer
  let width: Int
  let height: Int
  let bytesPerRow: Int

  /// How much of it is drawn on, from a sample of its pixels.
  fileprivate var coverage: Int {
    var sum = 0
    for row in stride(from: 0, to: height, by: 4) {
      for column in stride(from: 0, to: width, by: 4) {
        sum += Int(pixels.load(fromByteOffset: row * bytesPerRow + column * 4 + 3, as: UInt8.self))
      }
    }
    return sum
  }
}

/// The frames of one sticker file. Not thread-safe: one thread at a time.
class StickerFrames {
  let width: Int
  let height: Int
  /// When each frame starts, in seconds. The first is 0.
  let starts: [TimeInterval]
  let duration: TimeInterval

  fileprivate init(width: Int, height: Int, starts: [TimeInterval], duration: TimeInterval) {
    self.width = width
    self.height = height
    self.starts = starts
    self.duration = duration
  }

  func draw(_: Int, on _: StickerCanvas) -> Bool { false }

  /// The frame shown at a time, looping.
  func frame(at time: TimeInterval) -> Int {
    guard duration > 0, starts.count > 1 else { return 0 }
    let position = time.truncatingRemainder(dividingBy: duration)
    var low = 0
    var high = starts.count
    while high - low > 1 {
      let middle = (low + high) / 2
      if starts[middle] <= position { low = middle } else { high = middle }
    }
    return low
  }

  /// Draws the frame that stands for the whole sticker, and returns its index. Many begin empty and
  /// grow, so this is the first of a few spread over it that is nearly as full as the fullest.
  func drawStill(on canvas: StickerCanvas) -> Int? {
    guard starts.count > 1 else { return draw(0, on: canvas) ? 0 : nil }
    let count = min(starts.count, 8)
    let candidates = (0 ..< count).map { $0 * starts.count / count }
    let coverages = candidates.map { draw($0, on: canvas) ? canvas.coverage : 0 }
    let enough = coverages.max()! * 9 / 10
    let still = candidates[coverages.firstIndex { $0 >= enough }!]
    return draw(still, on: canvas) ? still : nil
  }

  /// Opens a file to be shown at up to `side` pixels. Nil when it can't be drawn.
  static func open(_ data: Data, format: StickerFileFormat, side: Int) -> StickerFrames? {
    guard side > 0 else { return nil }
    return switch format {
    case .still, .animatedWebP: PictureFrames(data, side: side)
    case .lottie: LottieFrames(data, side: side)
    case .webM: VideoFrames(data, side: side)
    }
  }
}

private func fitted(width: Int, height: Int, side: Int) -> (width: Int, height: Int) {
  let scale = Double(side) / Double(max(width, height))
  return (max(1, Int((Double(width) * scale).rounded())), max(1, Int((Double(height) * scale).rounded())))
}

private final class LottieFrames: StickerFrames {
  private let animation: OpaquePointer
  private var packed: [UInt32] = []

  init?(_ data: Data, side: Int) {
    var info = CLottieInfo()
    guard let json = unzipped(data, limit: 8 << 20),
          let animation = json.withUnsafeBufferPointer({ clottie_create($0.baseAddress, $0.count, &info) })
    else { return nil }
    guard info.width > 0, info.height > 0, info.width <= 4_096, info.height <= 4_096,
          (1 ... 1_200).contains(info.frame_count), info.frame_rate >= 1, info.frame_rate <= 240
    else {
      clottie_destroy(animation)
      return nil
    }
    self.animation = animation
    let size = fitted(width: Int(info.width), height: Int(info.height), side: side)
    let rate = Double(info.frame_rate)
    super.init(
      width: size.width, height: size.height,
      starts: (0 ..< Int(info.frame_count)).map { Double($0) / rate }, duration: Double(info.frame_count) / rate
    )
  }

  deinit { clottie_destroy(animation) }

  override func draw(_ frame: Int, on canvas: StickerCanvas) -> Bool {
    let (columns, rows) = (UInt32(canvas.width), UInt32(canvas.height))
    if canvas.bytesPerRow == canvas.width * 4 {
      return clottie_draw(animation, UInt32(frame), columns, rows, canvas.pixels.assumingMemoryBound(to: UInt32.self))
    }
    // tlottie packs its rows; surfaces may pad theirs.
    if packed.isEmpty { packed = Array(repeating: 0, count: canvas.width * canvas.height) }
    return packed.withUnsafeMutableBufferPointer { buffer in
      guard clottie_draw(animation, UInt32(frame), columns, rows, buffer.baseAddress) else { return false }
      for row in 0 ..< canvas.height {
        (canvas.pixels + row * canvas.bytesPerRow)
          .copyMemory(from: buffer.baseAddress! + row * canvas.width, byteCount: canvas.width * 4)
      }
      return true
    }
  }
}

/// A gzip file's contents, or nil when it is damaged or holds more than `limit`.
private func unzipped(_ data: Data, limit: Int) -> [UInt8]? {
  var stream = z_stream()
  // 31: the largest window, with a gzip header.
  guard !data.isEmpty, data.count < limit,
        inflateInit2_(&stream, 31, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK
  else { return nil }
  defer { inflateEnd(&stream) }
  var output = [UInt8](repeating: 0, count: min(limit, max(64 << 10, data.count * 12)))
  var written = 0
  let isDone = data.withUnsafeBytes { input -> Bool in
    stream.next_in = UnsafeMutablePointer(mutating: input.bindMemory(to: Bytef.self).baseAddress)
    stream.avail_in = uInt(input.count)
    while true {
      let capacity = output.count
      let status = output.withUnsafeMutableBufferPointer { buffer in
        stream.next_out = buffer.baseAddress! + written
        stream.avail_out = uInt(capacity - written)
        return inflate(&stream, Z_NO_FLUSH)
      }
      written = capacity - Int(stream.avail_out)
      if status == Z_STREAM_END { return true }
      guard status == Z_OK, stream.avail_out == 0, capacity < limit else { return false }
      output.append(contentsOf: repeatElement(0, count: min(capacity, limit - capacity)))
    }
  }
  guard isDone else { return nil }
  output.removeSubrange(written...)
  return output
}

private final class VideoFrames: StickerFrames {
  private let data: Data
  private let frames: [WebMAlphaReader.Frame]
  private let shrink: Int32
  private var color: OpaquePointer?
  private var alpha: OpaquePointer?
  /// The packet decoded next. A VP9 picture builds on the ones before it, so none can be skipped.
  private var next = 0

  init?(_ data: Data, side: Int) {
    guard let video = data.withUnsafeBytes({ WebMAlphaReader($0) }), video.width <= 1_024, video.height <= 1_024 else { return nil }
    self.data = data
    frames = video.frames
    let shrink = max(1, max(video.width, video.height) / side)
    self.shrink = Int32(shrink)
    super.init(
      width: max(1, video.width / shrink), height: max(1, video.height / shrink),
      starts: video.frames.map(\.start), duration: video.duration
    )
    guard restart() else { return nil }
  }

  deinit {
    cwebm_decoder_destroy(color)
    cwebm_decoder_destroy(alpha)
  }

  private func restart() -> Bool {
    cwebm_decoder_destroy(color)
    cwebm_decoder_destroy(alpha)
    let pixels = UInt64((width + 1) * (height + 1)) * UInt64(shrink * shrink)
    color = cwebm_decoder_create(CWebMVideoCodecVP9, 1, pixels)
    alpha = frames.contains { $0.alpha != nil } ? cwebm_decoder_create(CWebMVideoCodecVP9, 1, pixels) : nil
    next = 0
    return color != nil
  }

  override func draw(_ frame: Int, on canvas: StickerCanvas) -> Bool {
    // The first picture of a loop is a key frame, so going back needs no new decoder.
    if frame < next { next = 0 }
    return data.withUnsafeBytes { bytes in
      var picture = CWebMPicture()
      var transparency = CWebMPicture()
      var hasPicture = false
      var hasTransparency = false
      while next <= frame {
        let packets = frames[next]
        next += 1
        guard let result = decode(packets.color, in: bytes, with: color, &picture) else { return false }
        hasPicture = result
        if let range = packets.alpha {
          guard let result = decode(range, in: bytes, with: alpha, &transparency) else { return false }
          hasTransparency = result
        } else {
          hasTransparency = false
        }
      }
      // The stream has sizes of its own, and only the file's header was checked.
      guard hasPicture, Int(picture.width / shrink) == canvas.width, Int(picture.height / shrink) == canvas.height
      else { return false }
      return withUnsafePointer(to: transparency) { transparency in
        cwebm_picture_copy_bgra(
          &picture, hasTransparency ? transparency : nil, shrink,
          canvas.pixels.assumingMemoryBound(to: UInt8.self), canvas.bytesPerRow
        )
      }
    }
  }

  /// Whether the packet shows a picture; nil when it is damaged.
  private func decode(
    _ range: Range<Int>, in bytes: UnsafeRawBufferPointer, with decoder: OpaquePointer?, _ picture: inout CWebMPicture
  ) -> Bool? {
    var packet = CWebMPacket()
    packet.data = bytes.bindMemory(to: UInt8.self).baseAddress! + range.lowerBound
    packet.size = range.count
    switch cwebm_decoder_decode(decoder, &packet, &picture) {
    case 1: return true
    case 0: return false
    default: return nil
    }
  }
}

private final class PictureFrames: StickerFrames {
  private let source: CGImageSource
  private let options: CFDictionary
  /// A photo someone chose, read at the size it is shown and the way it was held.
  private let isPhoto: Bool

  init?(_ data: Data, side: Int) {
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int,
          let height = properties[kCGImagePropertyPixelHeight] as? Int,
          width > 0, height > 0
    else { return nil }
    let count = CGImageSourceGetCount(source)
    let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
    isPhoto = count == 1 && (max(width, height) > 2_048 || orientation > 1)
    guard (1 ... 1_200).contains(count), max(width, height) <= (isPhoto ? 20_000 : 2_048) else { return nil }
    self.source = source
    options = [kCGImageSourceShouldCache: false] as CFDictionary
    var starts: [TimeInterval] = []
    var time: TimeInterval = 0
    for index in 0 ..< count {
      starts.append(time)
      if count > 1 { time += Self.delay(of: index, in: source) }
    }
    // From 5 on, the picture lies on its side.
    let isTurned = orientation > 4
    let size = fitted(
      width: isTurned ? height : width, height: isTurned ? width : height, side: min(side, max(width, height))
    )
    super.init(width: size.width, height: size.height, starts: starts, duration: time)
  }

  private static func delay(of index: Int, in source: CGImageSource) -> TimeInterval {
    let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any]
    // The last two are only seen before a chosen file is uploaded.
    let delay = [
      (kCGImagePropertyWebPDictionary, kCGImagePropertyWebPUnclampedDelayTime),
      (kCGImagePropertyGIFDictionary, kCGImagePropertyGIFUnclampedDelayTime),
      (kCGImagePropertyPNGDictionary, kCGImagePropertyAPNGUnclampedDelayTime),
    ].lazy.compactMap { (properties?[$0] as? [CFString: Any])?[$1] as? Double }.first ?? 0.1
    // As browsers do: files with no real delay were made for the old 100 ms.
    return delay.isFinite && delay > 0.01 ? min(delay, 10) : 0.1
  }

  private func image(_ frame: Int, side: Int) -> CGImage? {
    guard isPhoto else { return CGImageSourceCreateImageAtIndex(source, frame, options) }
    return CGImageSourceCreateThumbnailAtIndex(source, 0, [
      kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: side, kCGImageSourceShouldCache: false,
    ] as CFDictionary)
  }

  override func draw(_ frame: Int, on canvas: StickerCanvas) -> Bool {
    guard let image = image(frame, side: max(canvas.width, canvas.height)),
          let context = CGContext(
            data: canvas.pixels, width: canvas.width, height: canvas.height, bitsPerComponent: 8,
            bytesPerRow: canvas.bytesPerRow, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
          )
    else { return false }
    let bounds = CGRect(x: 0, y: 0, width: canvas.width, height: canvas.height)
    context.setBlendMode(.copy)
    context.interpolationQuality = .high
    context.draw(image, in: bounds)
    return true
  }
}
