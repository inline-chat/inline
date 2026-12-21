import AVFoundation
import CWebM
import Foundation
import Testing

@testable import WebMVideo

@Suite("WebM video converter")
struct WebMVideoConverterTests {
  struct Sample: Sendable, CustomTestStringConvertible {
    let name: String
    var width = 160
    var height = 120
    var frames = 30
    var seconds = 2.0
    var channels = 0

    var testDescription: String { name }
  }

  @Test("converts to an MP4 that keeps every picture, the shape on screen and the sound", arguments: [
    Sample(name: "vp8-opus", channels: 1),
    Sample(name: "vp9-opus-stereo", channels: 2),
    // Like a browser's recording: no duration in the file.
    Sample(name: "vp9-silent-live"),
    Sample(name: "vp9-444"),
    // 161 x 121: the last row and column are left out.
    Sample(name: "vp9-odd"),
    // 160 x 120 pixels shown twice as wide.
    Sample(name: "vp9-anamorphic", width: 320),
    // 320 x 180, then 120 x 240.
    Sample(name: "resized-midway", width: 320, height: 180, frames: 60, seconds: 4),
    // Three seconds before the sound starts, and four after it ends.
    Sample(name: "late-short-audio", frames: 120, seconds: 8, channels: 1),
    // Like a browser's recording: no cluster says how long it is, and each holds one picture.
    Sample(name: "open-sized-clusters", frames: 60, seconds: 4, channels: 1),
  ])
  func converts(sample: Sample) async throws {
    let output = try await WebMVideoConverter.convertToMP4(at: try url(sample.name))
    defer { try? FileManager.default.removeItem(at: output) }

    let asset = AVURLAsset(url: output)
    let video = try #require(try await asset.loadTracks(withMediaType: .video).first)
    let format = try #require(try await video.load(.formatDescriptions).first)
    #expect(format.mediaSubType == .h264)
    #expect(try await video.load(.naturalSize) == CGSize(width: sample.width, height: sample.height))
    #expect(abs(try await asset.load(.duration).seconds - sample.seconds) < 0.1)
    #expect(try countSamples(of: video, in: asset) == sample.frames)

    let audio = try await asset.loadTracks(withMediaType: .audio).first
    let channels = try await audio?.load(.formatDescriptions).first?.audioStreamBasicDescription?.mChannelsPerFrame
    #expect(Int(channels ?? 0) == sample.channels)
  }

  @Test("sound that starts late stays at its time")
  func keepsSoundInPlace() async throws {
    let output = try await WebMVideoConverter.convertToMP4(at: try url("late-short-audio"))
    defer { try? FileManager.default.removeItem(at: output) }

    let heard = try await tone(in: output)
    #expect(abs(heard.start - 3) < 0.03)
    #expect(abs(heard.end - 4) < 0.03)
  }

  @Test("sound stored several packets to a block loses none of them")
  func keepsLacedSound() async throws {
    let output = try await WebMVideoConverter.convertToMP4(at: try url("laced-audio"))
    defer { try? FileManager.default.removeItem(at: output) }

    let heard = try await tone(in: output)
    #expect(heard.start < 0.03)
    #expect(abs(heard.end - 3) < 0.03)
    #expect(heard.longestPause < 0.005)
  }

  @Test("refuses what it can't convert whole", arguments: [
    ("vp8-vorbis", WebMVideoConversionError.unsupportedAudio),
    ("av1-opus", .unsupportedVideo),
    ("vp9-10bit", .unsupportedVideo),
    // Its last second claims to be 35 years after the first.
    ("broken-time", .unreadable),
    // Two seconds in, its clock goes back two seconds: following it would cut the video short.
    ("clock-restart", .unreadable),
    // Two seconds in, it jumps five hours ahead.
    ("over-four-hours", .unreadable),
    // Its header says 320 x 180, its first keyframe 16383 x 16383.
    ("vp8-oversized-keyframe", .tooLarge),
    // 77 seconds of sound laced into blocks that all say 0 s.
    ("laced-audio-overrun", .unreadable),
    // 33,024 one-byte frames laced into one cluster, which the parser would all keep.
    ("laced-cluster-overflow", .unreadable),
    // Two pictures laced into one video block.
    ("laced-video", .unreadable),
  ])
  func refusesUnsupported(name: String, expected: WebMVideoConversionError) async throws {
    let source = try url(name)
    await #expect(throws: expected) { try await WebMVideoConverter.convertToMP4(at: source) }
  }

  @Test("a video whose MP4 would be over the size limit is refused before converting")
  func refusesOutputOverLimit() async throws {
    let source = try url("vp9-opus-stereo")
    await #expect(throws: WebMVideoConversionError.outputTooLarge) {
      try await WebMVideoConverter.convertToMP4(at: source, options: WebMVideoConversionOptions(maxOutputBytes: 20_000))
    }
    let converted = try await WebMVideoConverter.convertToMP4(at: source, options: WebMVideoConversionOptions(maxOutputBytes: 10_000_000))
    try? FileManager.default.removeItem(at: converted)
  }

  @Test("sound whose packets change length partway loses none of it")
  func keepsSoundAcrossPacketLengths() throws {
    let file = try WebMFile(try url("mixed-opus-packets"), measure: false, maxPacketBytes: WebMFile.audioPacketLimit)
    let decoder = try OpusPacketDecoder(channels: Int(file.info.audio_channels))
    var lengths: [Int] = []
    while let packet = try file.next(CWebMTrackAudio) {
      let length = try #require(OpusPacketDecoder.frameCount(of: UnsafeBufferPointer(start: packet.data, count: packet.size)))
      let decoded = try decoder.decode(packet).frameCount
      // The decoder holds back the start of the first packet only.
      if !lengths.isEmpty { #expect(decoded == length) }
      lengths.append(length)
    }
    #expect(Set(lengths).count > 1)
  }

  @Test("refuses damaged files instead of sending part of them", arguments: [0.002, 0.5, 0.9])
  func refusesDamaged(kept: Double) async throws {
    let whole = try Data(contentsOf: try url("vp8-opus"))
    let source = try write(whole.prefix(Int(Double(whole.count) * kept)))
    defer { try? FileManager.default.removeItem(at: source) }
    await #expect(throws: WebMVideoConversionError.unreadable) { try await WebMVideoConverter.convertToMP4(at: source) }
  }

  @Test("refuses pictures over the limit it is given")
  func refusesLargePictures() async throws {
    let source = try url("vp8-opus")
    await #expect(throws: WebMVideoConversionError.tooLarge) {
      try await WebMVideoConverter.convertToMP4(at: source, options: .init(maxSourcePixels: 160 * 120 - 1))
    }
  }

  @Test("makes large pictures smaller")
  func limitsDimensions() async throws {
    let output = try await WebMVideoConverter.convertToMP4(at: try url("vp8-opus"), options: .init(maxDimension: 80))
    defer { try? FileManager.default.removeItem(at: output) }
    let video = try #require(try await AVURLAsset(url: output).loadTracks(withMediaType: .video).first)
    #expect(try await video.load(.naturalSize) == CGSize(width: 80, height: 60))
  }

  @Test("checks every VP9 frame's size before decoding it, shown or not", arguments: [
    // A 64 x 64 inter frame, then a 5120 x 5120 keyframe, with an index of the two.
    ("superframe", true),
    ("hidden in a superframe", true),
    // Libvpx decodes frames that follow each other without an index too.
    ("without an index", true),
    // An inter frame that gives 5120 x 5120 as its size instead of a reference's.
    ("inter frame size", true),
    ("two small frames", false),
  ])
  func refusesHiddenLargePictures(layout: String, refused: Bool) throws {
    let small = try videoPackets(of: "vp9-64")
    let large = try #require(try videoPackets(of: "vp9-5120-keyframe").first)
    var hidden = large
    hidden[0] &= ~0x02 // show_frame
    let packet = switch layout {
    case "superframe": superframe([small[1], large])
    case "hidden in a superframe": superframe([small[1], hidden])
    case "without an index": small[1] + hidden
    case "inter frame size": interFrame(width: 5_120, height: 5_120)
    default: superframe([small[1], small[2]])
    }
    let decoder = try VideoPacketDecoder(codec: CWebMVideoCodecVP9, maxPixels: 1_280 * 720)
    #expect(try decode(small[0], with: decoder) != nil)
    if refused {
      #expect(throws: WebMVideoConversionError.tooLarge) { try decode(packet, with: decoder) }
    } else {
      #expect(try decode(packet, with: decoder) != nil)
    }
  }

  @Test("a writer is stuck when it takes nothing of either track, however long one of them waits")
  func tellsStuckFromSlow() {
    let progress = WriterProgress()
    var stall = WriterStall(at: progress.count)
    for _ in 0 ..< 10 {
      stall.waited(WriterStall.patience - 1, progress: progress.count)
      #expect(!stall.isStuck)
      progress.record()
      stall.waited(1, progress: progress.count)
    }
    stall.waited(WriterStall.patience, progress: progress.count)
    #expect(stall.isStuck)
  }

  @Test("stops when cancelled")
  func cancels() async throws {
    let source = try url("late-short-audio")
    let conversion = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      return try await WebMVideoConverter.convertToMP4(at: source)
    }
    await #expect(throws: CancellationError.self) { try await conversion.value }
  }

  @Test("knows WebM by its bytes, not its name")
  func detectsByContent() throws {
    let text = try write(Data("not a video".utf8))
    let empty = try write(Data())
    defer {
      try? FileManager.default.removeItem(at: text)
      try? FileManager.default.removeItem(at: empty)
    }
    #expect(WebMVideoConverter.isWebM(try url("vp8-opus")))
    #expect(!WebMVideoConverter.isWebM(text))
    #expect(!WebMVideoConverter.isWebM(empty))
    #expect(!WebMVideoConverter.isWebM(URL(fileURLWithPath: "/missing.webm")))
  }

  @Test("reads an Opus packet's length from its first bytes", arguments: [
    ([0x00], 480), ([0x18], 2_880), ([0x60], 480), ([0x80], 120), ([0xF8], 960),
    ([0xF9], 1_920), ([0xFB, 0x03], 2_880), ([0xFB], nil), ([0xFB, 0x3F], nil), ([], nil),
  ] as [([UInt8], Int?)])
  func opusPacketLength(bytes: [UInt8], frames: Int?) {
    #expect(bytes.withUnsafeBufferPointer(OpusPacketDecoder.frameCount(of:)) == frames)
  }

  // MARK: - Helpers

  private func url(_ name: String) throws -> URL {
    try #require(Bundle.module.url(forResource: name, withExtension: "webm", subdirectory: "Samples"))
  }

  private func videoPackets(of name: String) throws -> [[UInt8]] {
    let file = try WebMFile(try url(name), measure: false, maxPacketBytes: 1 << 20)
    var packets: [[UInt8]] = []
    while let packet = try file.next(CWebMTrackVideo) {
      packets.append(Array(UnsafeBufferPointer(start: packet.data, count: packet.size)))
    }
    return packets
  }

  private func decode(_ bytes: [UInt8], with decoder: VideoPacketDecoder) throws -> CWebMPicture? {
    try bytes.withUnsafeBufferPointer { buffer in
      try decoder.decode(CWebMPacket(data: buffer.baseAddress, size: buffer.count, time_ns: 0, continues: false))
    }
  }

  /// VP9 frames one after another, then an index of their sizes, four bytes each.
  private func superframe(_ frames: [[UInt8]]) -> [UInt8] {
    let marker = UInt8(0xC0 | 3 << 3 | (frames.count - 1))
    var bytes = frames.flatMap { $0 } + [marker]
    for frame in frames {
      bytes += (0 ..< 4).map { UInt8(truncatingIfNeeded: frame.count >> (8 * $0)) }
    }
    return bytes + [marker]
  }

  /// The header of a shown VP9 inter frame that gives its own size, and nothing after it.
  private func interFrame(width: Int, height: Int) -> [UInt8] {
    // frame_marker, profile 0, show_existing_frame, frame_type (inter), show_frame,
    // error_resilient_mode, reset_frame_context, refresh_frame_flags, three references, found_ref x 3.
    var bits = "10" + "00" + "0" + "1" + "1" + "0" + "00" + String(repeating: "0", count: 8 + 12) + "000"
    for side in [width - 1, height - 1] {
      let binary = String(side, radix: 2)
      bits += String(repeating: "0", count: 16 - binary.count) + binary
    }
    bits += String(repeating: "0", count: 64)
    let characters = Array(bits)
    return stride(from: 0, to: characters.count / 8 * 8, by: 8).map { UInt8(String(characters[$0 ..< $0 + 8]), radix: 2)! }
  }

  private func write(_ data: Data) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("webm-test-\(UUID().uuidString).webm")
    try data.write(to: url)
    return url
  }

  private func countSamples(of track: AVAssetTrack, in asset: AVAsset) throws -> Int {
    let reader = try AVAssetReader(asset: asset)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
    reader.add(output)
    #expect(reader.startReading())
    var count = 0
    while let buffer = output.copyNextSampleBuffer() { count += buffer.numSamples }
    return count
  }

  /// When the samples' test tone is first and last heard, and the longest it goes quiet between.
  private func tone(in url: URL) async throws -> (start: Double, end: Double, longestPause: Double) {
    let asset = AVURLAsset(url: url)
    let track = try #require(try await asset.loadTracks(withMediaType: .audio).first)
    let reader = try AVAssetReader(asset: asset)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
      AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false, AVSampleRateKey: 48_000,
    ])
    reader.add(output)
    #expect(reader.startReading())
    var first: Double?
    var last = 0.0
    var longestPause = 0.0
    while let buffer = output.copyNextSampleBuffer() {
      let start = buffer.presentationTimeStamp.seconds
      let bytes = try #require(try buffer.dataBuffer?.dataBytes())
      bytes.withUnsafeBytes { raw in
        for (index, sample) in raw.bindMemory(to: Int16.self).enumerated() where abs(Int(sample)) > 800 {
          let time = start + Double(index) / 48_000
          if first != nil { longestPause = max(longestPause, time - last) }
          first = first ?? time
          last = time
        }
      }
    }
    return (try #require(first), last, longestPause)
  }
}
