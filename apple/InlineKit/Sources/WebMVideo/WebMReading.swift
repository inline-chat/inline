import AVFoundation
import CWebM
import Foundation

/// An open WebM file, read one track at a time.
final class WebMFile {
  let info: CWebMInfo
  private let file: OpaquePointer

  /// Opus packets are at most 61 KB.
  static let audioPacketLimit = 1 << 20

  /// The largest compressed picture taken for one of `pixels`: a little over the picture itself,
  /// uncompressed. Each reader holds its largest packet, and the share extension has little memory.
  static func videoPacketLimit(pixels: Int) -> Int {
    min(16 << 20, max(1 << 20, 4 * pixels))
  }

  /// With `measure`, reads every block's time first, for `info.end_ns`, and refuses a file the
  /// conversion would fail on later. Readers that only follow a track can skip it. A packet over
  /// `maxPacketBytes` is damage.
  init(_ url: URL, measure: Bool, maxPacketBytes: Int) throws {
    var info = CWebMInfo()
    guard let file = url.withUnsafeFileSystemRepresentation({ path in
      path.flatMap { cwebm_open($0, measure, maxPacketBytes, &info) }
    }) else {
      throw WebMVideoConversionError.unreadable
    }
    self.file = file
    self.info = info
  }

  deinit { cwebm_close(file) }

  /// The track's next packet, valid until the next call, or nil at the end.
  func next(_ track: CWebMTrack) throws -> CWebMPacket? {
    var packet = CWebMPacket()
    switch cwebm_next(file, track, &packet) {
    case 1: return packet
    case 0: return nil
    default: throw WebMVideoConversionError.unreadable
    }
  }
}

final class VideoPacketDecoder {
  private let decoder: OpaquePointer

  init(codec: CWebMVideoCodec, maxPixels: Int) throws {
    let threads = UInt32(min(4, ProcessInfo.processInfo.activeProcessorCount))
    guard let decoder = cwebm_decoder_create(codec, threads, UInt64(maxPixels)) else {
      throw WebMVideoConversionError.unsupportedVideo
    }
    self.decoder = decoder
  }

  deinit { cwebm_decoder_destroy(decoder) }

  /// The picture a packet shows, valid until the next call. Any error ends the conversion: the
  /// whole file is sent instead of a video with parts missing.
  func decode(_ packet: CWebMPacket) throws -> CWebMPicture? {
    var packet = packet
    var picture = CWebMPicture()
    switch cwebm_decoder_decode(decoder, &packet, &picture) {
    case 1: return picture
    case 0: return nil
    case -2: throw WebMVideoConversionError.tooLarge
    default: throw WebMVideoConversionError.unsupportedVideo
    }
  }
}

/// Decoded sound: interleaved 16-bit samples at 48 kHz.
struct SoundSamples {
  let channels: Int
  let data: Data

  var frameCount: Int { data.count / (2 * channels) }

  static func silence(frames: Int, channels: Int) -> SoundSamples {
    SoundSamples(channels: channels, data: Data(count: frames * 2 * channels))
  }

  func dropping(frames: Int) -> SoundSamples {
    frames == 0 ? self : SoundSamples(channels: channels, data: Data(data.dropFirst(frames * 2 * channels)))
  }

  func sampleBuffer(at time: CMTime) throws -> CMSampleBuffer {
    var block: CMBlockBuffer?
    guard CMBlockBufferCreateWithMemoryBlock(
      allocator: nil, memoryBlock: nil, blockLength: data.count, blockAllocator: nil, customBlockSource: nil,
      offsetToData: 0, dataLength: data.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block
    ) == noErr, let block,
      data.withUnsafeBytes({
        CMBlockBufferReplaceDataBytes(
          with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: data.count
        )
      }) == noErr,
      let format = OpusPacketDecoder.soundFormat(channels: channels)
    else {
      throw WebMVideoConversionError.writerFailed
    }
    var sample: CMSampleBuffer?
    guard CMAudioSampleBufferCreateReadyWithPacketDescriptions(
      allocator: nil, dataBuffer: block, formatDescription: format.formatDescription, sampleCount: frameCount,
      presentationTimeStamp: time, packetDescriptions: nil, sampleBufferOut: &sample
    ) == noErr, let sample else {
      throw WebMVideoConversionError.writerFailed
    }
    return sample
  }
}

/// Decodes Opus packets with the system's own decoder.
final class OpusPacketDecoder {
  /// Opus always decodes at 48 kHz, whatever rate it was recorded at.
  static let sampleRate = 48_000

  let channels: Int
  private let output: AVAudioFormat
  /// One for the whole track: a new one would start its sound over, losing the first 2.5 ms.
  private let converter: AVAudioConverter

  init(channels: Int) throws {
    guard let output = Self.soundFormat(channels: channels) else { throw WebMVideoConversionError.unsupportedAudio }
    // No fixed packet length (0): recorders may change it partway, between 20 and 60 ms.
    var description = AudioStreamBasicDescription()
    description.mFormatID = kAudioFormatOpus
    description.mSampleRate = Double(Self.sampleRate)
    description.mChannelsPerFrame = UInt32(channels)
    description.mFramesPerPacket = 0
    guard let input = AVAudioFormat(streamDescription: &description),
          let converter = AVAudioConverter(from: input, to: output)
    else {
      throw WebMVideoConversionError.unsupportedAudio
    }
    self.channels = channels
    self.output = output
    self.converter = converter
  }

  static func soundFormat(channels: Int) -> AVAudioFormat? {
    AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: Double(sampleRate),
      channels: AVAudioChannelCount(channels), interleaved: true
    )
  }

  func decode(_ packet: CWebMPacket) throws -> SoundSamples {
    let bytes = UnsafeBufferPointer(start: packet.data, count: packet.size)
    guard let frames = Self.frameCount(of: bytes), frames > 0 else { throw WebMVideoConversionError.unreadable }
    guard let decoded = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: AVAudioFrameCount(frames)) else {
      throw WebMVideoConversionError.unsupportedAudio
    }
    let compressed = AVAudioCompressedBuffer(
      format: converter.inputFormat, packetCapacity: 1, maximumPacketSize: packet.size
    )
    compressed.data.copyMemory(from: packet.data, byteCount: packet.size)
    compressed.byteLength = UInt32(packet.size)
    compressed.packetCount = 1
    compressed.packetDescriptions?.pointee = AudioStreamPacketDescription(
      mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(packet.size)
    )

    let feed = SinglePacketFeed(compressed)
    var failure: NSError?
    let status = converter.convert(to: decoded, error: &failure) { _, status in feed.take(status) }
    guard status != .error, failure == nil else { throw WebMVideoConversionError.unreadable }
    guard decoded.frameLength > 0, let samples = decoded.int16ChannelData else {
      return SoundSamples(channels: channels, data: Data())
    }
    return SoundSamples(
      channels: channels,
      data: Data(bytes: samples[0], count: Int(decoded.frameLength) * 2 * channels)
    )
  }

  /// How many 48 kHz frames a packet holds, from its first bytes (RFC 6716, section 3).
  static func frameCount(of packet: UnsafeBufferPointer<UInt8>) -> Int? {
    guard let header = packet.first else { return nil }
    let mode = Int(header >> 3)
    let frames = switch mode {
    case 0 ..< 12: [480, 960, 1_920, 2_880][mode & 3]
    case 12 ..< 16: [480, 960][mode & 1]
    default: [120, 240, 480, 960][mode & 3]
    }
    switch header & 3 {
    case 0: return frames
    case 1, 2: return frames * 2
    default:
      guard packet.count > 1 else { return nil }
      let total = frames * Int(packet[1] & 63)
      return total <= 5_760 ? total : nil
    }
  }
}

/// Hands the audio converter one packet, then nothing. The converter calls back on the caller's
/// thread before `convert` returns.
private final class SinglePacketFeed: @unchecked Sendable {
  private var packet: AVAudioCompressedBuffer?

  init(_ packet: AVAudioCompressedBuffer) { self.packet = packet }

  func take(_ status: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
    defer { packet = nil }
    status.pointee = packet == nil ? .noDataNow : .haveData
    return packet
  }
}
