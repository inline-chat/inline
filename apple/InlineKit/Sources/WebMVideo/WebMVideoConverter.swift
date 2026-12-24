import AVFoundation
import CWebM
import Foundation

public enum WebMVideoConversionError: Error, Equatable {
  /// Not a WebM or Matroska file, or too damaged to read.
  case unreadable
  /// Video other than VP8 or 8-bit VP9.
  case unsupportedVideo
  /// Sound other than mono or stereo Opus. The video isn't converted without its sound.
  case unsupportedAudio
  /// A larger picture than `maxSourcePixels` allows.
  case tooLarge
  /// The MP4 would come out larger than `maxOutputBytes`.
  case outputTooLarge
  case writerFailed
}

public struct WebMVideoConversionOptions: Sendable, Equatable {
  /// Longest edge of the output.
  public var maxDimension: Int
  /// The most the video may use. A source that needs less gets less.
  public var maxVideoBitrateKbps: Int
  public var audioBitrateKbps: Int
  /// Refuses larger source pictures. The decoder's memory grows with them, and the share
  /// extension has little. Nil: the most this build decodes, 5120 x 5120.
  public var maxSourcePixels: Int?
  /// Refuses, before converting, a source whose MP4 would come out larger: its length at the
  /// bitrates used. Nil: no limit.
  public var maxOutputBytes: Int64?

  public init(
    maxDimension: Int = 1_920,
    maxVideoBitrateKbps: Int = 5_000,
    audioBitrateKbps: Int = 128,
    maxSourcePixels: Int? = nil,
    maxOutputBytes: Int64? = nil
  ) {
    self.maxDimension = maxDimension
    self.maxVideoBitrateKbps = maxVideoBitrateKbps
    self.audioBitrateKbps = audioBitrateKbps
    self.maxSourcePixels = maxSourcePixels
    self.maxOutputBytes = maxOutputBytes
  }
}

/// Turns WebM (and Matroska) files with VP8 or VP9 video into H.264 and AAC in an MP4, which every
/// client can play. Apple's frameworks can't open these files at all.
public enum WebMVideoConverter {
  /// The most pixels a picture may have when no limit is given: VP9's own limit in this build of
  /// libvpx. VP8 has none of its own.
  public static let defaultMaxSourcePixels = 5_120 * 5_120

  /// Whether the file is WebM or Matroska, by its first bytes rather than its name.
  public static func isWebM(_ url: URL) -> Bool {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return false }
    defer { try? handle.close() }
    return (try? handle.read(upToCount: 4)) == Data([0x1A, 0x45, 0xDF, 0xA3])
  }

  /// Writes a new MP4 to `destinationURL`, or in the temporary directory, which the caller owns.
  /// Nothing of the source's own metadata is carried over.
  public static func convertToMP4(
    at sourceURL: URL,
    to destinationURL: URL? = nil,
    options: WebMVideoConversionOptions = WebMVideoConversionOptions()
  ) async throws -> URL {
    // Measuring reads no packets.
    let info = try WebMFile(sourceURL, measure: true, maxPacketBytes: 0).info
    guard info.video_codec != CWebMVideoCodecUnsupported else { throw WebMVideoConversionError.unsupportedVideo }
    guard info.audio_codec != CWebMAudioCodecUnsupported else { throw WebMVideoConversionError.unsupportedAudio }
    if info.audio_codec == CWebMAudioCodecOpus, !(1 ... 2).contains(info.audio_channels) {
      throw WebMVideoConversionError.unsupportedAudio
    }
    guard (1 ... 16_384).contains(info.width), (1 ... 16_384).contains(info.height) else {
      throw WebMVideoConversionError.unreadable
    }
    // The decoder checks each picture too: the container's size needn't be the pictures'.
    if Int(info.width * info.height) > options.maxSourcePixels ?? defaultMaxSourcePixels {
      throw WebMVideoConversionError.tooLarge
    }
    if let maxOutputBytes = options.maxOutputBytes {
      let seconds = Double(info.end_ns - info.start_ns) / 1_000_000_000
      let bitsPerSecond = WebMConversion.videoBitrate(of: sourceURL, info: info, options: options)
        + WebMConversion.audioBitrate(info: info, options: options)
      if Double(bitsPerSecond) * seconds / 8 > Double(maxOutputBytes) {
        throw WebMVideoConversionError.outputTooLarge
      }
    }

    let outputURL = destinationURL
      ?? FileManager.default.temporaryDirectory.appendingPathComponent("webm-\(UUID().uuidString).mp4")
    var finished = false
    defer { if !finished { try? FileManager.default.removeItem(at: outputURL) } }
    let conversion = try WebMConversion(source: sourceURL, info: info, output: outputURL, options: options)
    try await conversion.run()
    finished = true
    return outputURL
  }
}

/// One conversion. The video and the sound are read and written by two tasks, each with its own
/// reader on the file, so neither waits for the other: the writer holds one track back until the
/// other catches up, and a single reader would then stop forever at a stretch without sound.
///
/// Unchecked because AVFoundation's writer types aren't Sendable: the video task is the only user
/// of `video` and `adaptor`, the audio task of `audio`, and both only read the writer's status.
/// `progress` is locked.
private final class WebMConversion: @unchecked Sendable {
  private static let nanosecondsPerSecond: Int32 = 1_000_000_000

  private let source: URL
  private let info: CWebMInfo
  private let writer: AVAssetWriter
  private let video: AVAssetWriterInput
  private let adaptor: AVAssetWriterInputPixelBufferAdaptor
  private let audio: AVAssetWriterInput?
  private let progress = WriterProgress()
  private let size: (width: Int, height: Int)
  private let maxSourcePixels: Int

  init(source: URL, info: CWebMInfo, output: URL, options: WebMVideoConversionOptions) throws {
    size = Self.outputSize(for: info, maxDimension: options.maxDimension)
    maxSourcePixels = options.maxSourcePixels ?? WebMVideoConverter.defaultMaxSourcePixels
    self.source = source
    self.info = info

    writer = try AVAssetWriter(outputURL: output, fileType: .mp4)
    writer.shouldOptimizeForNetworkUse = true

    video = AVAssetWriterInput(mediaType: .video, outputSettings: [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: size.width,
      AVVideoHeightKey: size.height,
      AVVideoColorPropertiesKey: [
        AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
        AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
        AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
      ],
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: Self.videoBitrate(of: source, info: info, options: options),
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
      ],
    ])
    video.expectsMediaDataInRealTime = false
    video.mediaTimeScale = 90_000
    adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: video, sourcePixelBufferAttributes: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      kCVPixelBufferWidthKey as String: size.width,
      kCVPixelBufferHeightKey as String: size.height,
      kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ])
    guard writer.canAdd(video) else { throw WebMVideoConversionError.writerFailed }
    writer.add(video)

    if info.audio_codec == CWebMAudioCodecOpus {
      let input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: OpusPacketDecoder.sampleRate,
        AVNumberOfChannelsKey: Int(info.audio_channels),
        AVEncoderBitRateKey: Self.audioBitrate(info: info, options: options),
      ])
      input.expectsMediaDataInRealTime = false
      guard writer.canAdd(input) else { throw WebMVideoConversionError.writerFailed }
      writer.add(input)
      audio = input
    } else {
      audio = nil
    }
  }

  func run() async throws {
    guard writer.startWriting() else { throw writer.error ?? WebMVideoConversionError.writerFailed }
    var finished = false
    defer { if !finished { writer.cancelWriting() } }
    writer.startSession(atSourceTime: .zero)

    let end = try await withThrowingTaskGroup(of: CMTime.self) { group in
      group.addTask { try await self.writeVideo() }
      if let audio { group.addTask { try await self.writeAudio(to: audio) } }
      // The file's own length keeps the last picture on screen as long as the recording did.
      var end = CMTime(value: info.end_ns - info.start_ns, timescale: Self.nanosecondsPerSecond)
      for try await trackEnd in group { end = max(end, trackEnd) }
      return end
    }

    writer.endSession(atSourceTime: end)
    await writer.finishWriting()
    guard writer.status == .completed else { throw writer.error ?? WebMVideoConversionError.writerFailed }
    finished = true
  }

  private func writeVideo() async throws -> CMTime {
    let file = try WebMFile(source, measure: false, maxPacketBytes: WebMFile.videoPacketLimit(pixels: maxSourcePixels))
    let decoder = try VideoPacketDecoder(codec: info.video_codec, maxPixels: maxSourcePixels)
    let renderer = PictureRenderer(
      width: size.width, height: size.height,
      sourceWidth: Int(info.width), sourceHeight: Int(info.height),
      containerMatrix: info.matrix_coefficients
    )
    var last: Int64?
    var spacing: Int64 = 33_000_000

    while let packet = try file.next(CWebMTrackVideo) {
      try Task.checkCancellation()
      // Decoding takes most of the time and never waits: this lets other work have the thread.
      await Task.yield()
      guard let picture = try decoder.decode(packet) else { continue }
      let time = max(0, packet.time_ns - info.start_ns)
      if let last {
        guard time > last else { continue }
        spacing = time - last
      }
      try await waitUntilReady(video)
      try autoreleasepool {
        let buffer = try renderer.render(picture, from: adaptor.pixelBufferPool)
        guard adaptor.append(buffer, withPresentationTime: CMTime(value: time, timescale: Self.nanosecondsPerSecond)) else {
          throw writer.error ?? WebMVideoConversionError.writerFailed
        }
      }
      progress.record()
      last = time
    }
    guard let last else { throw WebMVideoConversionError.unreadable }
    video.markAsFinished()
    return CMTime(value: last + min(spacing, 1_000_000_000), timescale: Self.nanosecondsPerSecond)
  }

  /// Sound goes where its packets' times say: a stretch without packets becomes silence. Packets
  /// laced into one block share its time and follow each other, so sound that runs on more than a
  /// second past the file's end is a file made to grow, and refused.
  private func writeAudio(to input: AVAssetWriterInput) async throws -> CMTime {
    let file = try WebMFile(source, measure: false, maxPacketBytes: WebMFile.audioPacketLimit)
    let decoder = try OpusPacketDecoder(channels: Int(info.audio_channels))
    let tolerance: Int64 = 2_400 // 50 ms: below what anyone notices, above recorders' jitter.
    let rate = Int64(OpusPacketDecoder.sampleRate)
    let limit = (info.end_ns - info.start_ns) * rate / Int64(Self.nanosecondsPerSecond) + rate
    var position: Int64 = 0

    while let packet = try file.next(CWebMTrackAudio) {
      try Task.checkCancellation()
      await Task.yield()
      let start = packet.time_ns - info.start_ns - info.audio_codec_delay_ns
      let target = start * Int64(OpusPacketDecoder.sampleRate) / Int64(Self.nanosecondsPerSecond)
      let samples = try autoreleasepool { try decoder.decode(packet) }
      guard samples.frameCount > 0 else { continue }

      let gap = packet.continues ? 0 : target - position
      if gap > (position == 0 ? 0 : tolerance) {
        try await writeSilence(frames: gap, at: &position, decoder: decoder, to: input)
      }
      // What lies before the start only primed the decoder; what lies well before the position
      // has been written already.
      let skipped = position == 0 ? max(0, -target) : gap < -tolerance ? Int64(samples.frameCount) : 0
      try await write(samples.dropping(frames: Int(min(skipped, Int64(samples.frameCount)))), at: &position, to: input)
      guard position <= limit else { throw WebMVideoConversionError.unreadable }
    }
    input.markAsFinished()
    return CMTime(value: position, timescale: Int32(OpusPacketDecoder.sampleRate))
  }

  private func writeSilence(
    frames: Int64,
    at position: inout Int64,
    decoder: OpusPacketDecoder,
    to input: AVAssetWriterInput
  ) async throws {
    var remaining = frames
    while remaining > 0 {
      try Task.checkCancellation()
      let count = min(remaining, 4_800)
      try await write(.silence(frames: Int(count), channels: decoder.channels), at: &position, to: input)
      remaining -= count
    }
  }

  private func write(_ samples: SoundSamples, at position: inout Int64, to input: AVAssetWriterInput) async throws {
    guard samples.frameCount > 0 else { return }
    try await waitUntilReady(input)
    let time = CMTime(value: position, timescale: Int32(OpusPacketDecoder.sampleRate))
    try autoreleasepool {
      guard input.append(try samples.sampleBuffer(at: time)) else {
        throw writer.error ?? WebMVideoConversionError.writerFailed
      }
    }
    progress.record()
    position += Int64(samples.frameCount)
  }

  /// Checks every 2 ms for the first 100 ms, since the writer is usually ready again within a frame,
  /// then every 20 ms: a track the writer holds back for the other can wait for seconds.
  private func waitUntilReady(_ input: AVAssetWriterInput) async throws {
    var stall = WriterStall(at: progress.count)
    var waited = 0.0
    while !input.isReadyForMoreMediaData {
      guard writer.status == .writing, !stall.isStuck else {
        throw writer.error ?? WebMVideoConversionError.writerFailed
      }
      let interval = waited < 0.1 ? 0.002 : 0.02
      try await Task.sleep(for: .seconds(interval))
      waited += interval
      stall.waited(interval, progress: progress.count)
    }
  }

  /// The width of a pixel for its height, when the file asks to be shown in another shape than
  /// its picture has. Differences under 1% are rounding, not a different shape.
  private static func pixelAspect(of info: CWebMInfo) -> Double {
    guard info.display_width > 0, info.display_height > 0 else { return 1 }
    let shown = Double(info.display_width) / Double(info.display_height)
    let aspect = shown * Double(info.height) / Double(info.width)
    return abs(aspect - 1) > 0.01 && (0.1 ... 10).contains(aspect) ? aspect : 1
  }

  /// The picture's size on screen, no larger than `maxDimension`, with the even sides H.264 needs.
  private static func outputSize(for info: CWebMInfo, maxDimension: Int) -> (width: Int, height: Int) {
    let width = Double(info.width) * pixelAspect(of: info)
    let height = Double(info.height)
    let scale = min(1, Double(maxDimension) / max(width, height))
    let even = { (side: Double) in max(2, Int((side * scale).rounded()) & ~1) }
    return (even(width), even(height))
  }

  /// Half again the source's own rate, because H.264 needs more bits than VP9 for the same picture,
  /// and at least the 100 kbps any video gets.
  fileprivate static func videoBitrate(of source: URL, info: CWebMInfo, options: WebMVideoConversionOptions) -> Int {
    let most = options.maxVideoBitrateKbps * 1_000
    let seconds = Double(info.end_ns - info.start_ns) / Double(nanosecondsPerSecond)
    let bytes = (try? source.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
    guard seconds > 0, bytes > 0 else { return most }
    return min(most, max(100_000, Int(min(Double(bytes) * 8 / seconds * 1.5, Double(most)))))
  }

  fileprivate static func audioBitrate(info: CWebMInfo, options: WebMVideoConversionOptions) -> Int {
    guard info.audio_codec == CWebMAudioCodecOpus else { return 0 }
    return min(options.audioBitrateKbps, 64 * Int(info.audio_channels)) * 1_000
  }
}
