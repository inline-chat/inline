import AVFoundation
import CoreVideo
import Foundation
import Testing
@testable import InlineKit

@Suite("Video Compression")
struct VideoCompressionTests {
  @Test("normalizes mov input to mp4 without changing dimensions")
  func testNormalizeToMP4() async throws {
    let videoURL = try await makeTestVideoURL(frameCount: 20, fileType: .mov)
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let result = try await VideoCompressor.shared.normalizeToMP4(at: videoURL)
    defer { try? FileManager.default.removeItem(at: result.url) }

    #expect(result.url.pathExtension.lowercased() == "mp4")
    #expect(result.width == 64)
    #expect(result.height == 64)
    #expect(result.duration > 0)
    #expect(result.fileSize > 0)
  }

  @Test("an H.264 video within limits is remuxed, not re-encoded, and loses its location and date")
  func remuxesWithinLimits() async throws {
    let videoURL = try await makeTestVideoURL(fileType: .mov, metadata: cameraMetadata())
    defer { try? FileManager.default.removeItem(at: videoURL) }
    #expect(await VideoCompressor.content(of: videoURL) == .camera)
    #expect(try await identifyingMetadata(at: videoURL).contains { $0.identifier == .quickTimeMetadataCreationDate })

    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: .upload(for: .camera))
    defer { try? FileManager.default.removeItem(at: result.url) }

    #expect(result.url != videoURL)
    #expect(result.url.pathExtension == "mp4")
    #expect(result.width == 64)
    // The same pictures, byte for byte.
    #expect(try await compressedFrames(at: result.url) == compressedFrames(at: videoURL))
    #expect(try await identifyingMetadata(at: result.url).isEmpty)
  }

  @Test("a video within limits but over the upload limit is re-encoded, as the check when attaching expects")
  func reencodesOverUploadLimit() async throws {
    let videoURL = try await makeTestVideoURL()
    defer { try? FileManager.default.removeItem(at: videoURL) }
    let options = VideoCompressionOptions(maxDimension: 1_280, videoBitrateKbps: 3_000, maxPassthroughBytes: 1)
    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: options)
    defer { try? FileManager.default.removeItem(at: result.url) }
    #expect(try await compressedFrames(at: result.url) != compressedFrames(at: videoURL))
  }

  @Test("a re-encode keeps every picture at its own time", arguments: [
    (fps: Int32(30), timescale: CMTimeScale(1_000)),
    (fps: Int32(60), timescale: CMTimeScale(1_000)),
    (fps: Int32(30), timescale: CMTimeScale(600)),
  ], [false, true])
  func keepsEveryFrame(_ source: (fps: Int32, timescale: CMTimeScale), savesMemory: Bool) async throws {
    let (fps, timescale) = source
    let frames = Int(fps) * 2
    let videoURL = try await makeTestVideoURL(frameCount: frames, fps: fps, timescale: timescale, changesEachFrame: true)
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let options = VideoCompressionOptions.upload(for: .camera, forceTranscode: true, savesMemory: savesMemory)
    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: options)
    defer { try? FileManager.default.removeItem(at: result.url) }

    #expect(try await compressedFrames(at: result.url).count == frames)
  }

  @Test("a video faster than 60 pictures a second is evened out to 60", arguments: [false, true])
  func evensOutFastVideo(savesMemory: Bool) async throws {
    let videoURL = try await makeTestVideoURL(frameCount: 240, fps: 120, timescale: 600, changesEachFrame: true)
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let options = VideoCompressionOptions.upload(for: .camera, forceTranscode: true, savesMemory: savesMemory)
    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: options)
    defer { try? FileManager.default.removeItem(at: result.url) }

    #expect(try await (119 ... 121).contains(compressedFrames(at: result.url).count))
    #expect(result.duration == 2)
  }

  @Test("saving memory, a 4K video takes far less of it than when each picture is drawn")
  func takesLessMemory() async throws {
    let videoURL = try await makeTestVideoURL(
      size: CGSize(width: 3_840, height: 2_160), frameCount: 90, fps: 30, moves: true
    )
    defer { try? FileManager.default.removeItem(at: videoURL) }

    /// The least of three, in MB, as anything else the process does counts too.
    func growth(savesMemory: Bool) async throws -> Double {
      let options = VideoCompressionOptions.upload(for: .camera, forceTranscode: true, savesMemory: savesMemory)
      var least = Double.infinity
      for _ in 0 ..< 3 {
        try await Task.sleep(for: .milliseconds(300))
        try await least = min(least, peakMemoryGrowth {
          let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: options)
          try? FileManager.default.removeItem(at: result.url)
          #expect(result.width == 1_280)
          #expect(result.height == 720)
        })
      }
      return least
    }
    // About 2 MB against 40 with video hardware. Without it, as in the simulator, the decoder's own
    // pictures count in both and the difference is 20 to 30. Two runs of one way differ by up to 5.
    let saving = try await growth(savesMemory: true)
    let drawing = try await growth(savesMemory: false)
    #expect(saving < drawing - 10, "took \(Int(saving)) MB, drawn \(Int(drawing)) MB")
  }

  @Test("saving memory, a turned video stays turned by its header")
  func staysTurned() async throws {
    let turn = CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: 896, ty: 0)
    let videoURL = try await makeTestVideoURL(size: CGSize(width: 1_600, height: 896), transform: turn)
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: .upload(for: .camera, savesMemory: true))
    defer { try? FileManager.default.removeItem(at: result.url) }

    #expect(CGSize(width: result.width, height: result.height) == CGSize(width: 716, height: 1_280))
    let track = try #require(try await AVURLAsset(url: result.url).loadTracks(withMediaType: .video).first)
    let (size, transform) = try await track.load(.naturalSize, .preferredTransform)
    #expect(size == CGSize(width: 1_280, height: 716))
    #expect(CGRect(origin: .zero, size: size).applying(transform) == CGRect(x: 0, y: 0, width: 716, height: 1_280))
    #expect(transform.b == 1 && transform.c == -1)
  }

  @Test("saving memory, a mirrored video is drawn mirrored, as not every player mirrors")
  func drawsMirrored() async throws {
    let mirror = CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: 1_600, ty: 0)
    let videoURL = try await makeTestVideoURL(size: CGSize(width: 1_600, height: 896), transform: mirror)
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: .upload(for: .camera, savesMemory: true))
    defer { try? FileManager.default.removeItem(at: result.url) }

    let track = try #require(try await AVURLAsset(url: result.url).loadTracks(withMediaType: .video).first)
    #expect(try await track.load(.preferredTransform).isIdentity)
  }

  /// When the re-encode fails, `compressVideo` quietly exports with a system preset instead.
  @Test("saving memory, the re-encode works by itself", arguments: [
    (CGSize(width: 1_600, height: 896), .identity, 30),
    (CGSize(width: 1_600, height: 896), CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: 896, ty: 0), 30),
    (CGSize(width: 1_600, height: 896), CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: 1_600, ty: 0), 30),
    (CGSize(width: 1_600, height: 896), .identity, 120),
    (CGSize(width: 3_840, height: 2_160), .identity, 30),
  ] as [(CGSize, CGAffineTransform, Int32)])
  func reencodesByItself(_ source: (size: CGSize, transform: CGAffineTransform, fps: Int32)) async throws {
    let videoURL = try await makeTestVideoURL(size: source.size, frameCount: 10, fps: source.fps, transform: source.transform)
    let output = videoURL.appendingPathExtension("out.mp4")
    defer { for url in [videoURL, output] { try? FileManager.default.removeItem(at: url) } }
    try await VideoCompressor.shared.transcodeTelegramStyle(
      asset: AVURLAsset(url: videoURL), options: .upload(for: .camera, savesMemory: true), destinationURL: output
    )
    #expect(try await !compressedFrames(at: output).isEmpty)
  }

  @Test("everything is written where the caller asks", arguments: [false, true])
  func writesToDestination(forceTranscode: Bool) async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("inlinekit_test_\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let videoURL = try await makeTestVideoURL()
    defer { for url in [folder, videoURL] { try? FileManager.default.removeItem(at: url) } }
    let destination = folder.appendingPathComponent("out.mp4")

    let options = VideoCompressionOptions.upload(for: .camera, forceTranscode: forceTranscode, savesMemory: true)
    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, to: destination, options: options)
    #expect(result.url == destination)
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["out.mp4"])
  }

  @Test("a video with pixels that aren't square keeps its shape", arguments: [false, true])
  func keepsShape(savesMemory: Bool) async throws {
    let videoURL = try await makeTestVideoURL(size: CGSize(width: 1_440, height: 1_080), pixelAspectRatio: (4, 3))
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let options = VideoCompressionOptions.upload(for: .camera, forceTranscode: true, savesMemory: savesMemory)
    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: options)
    defer { try? FileManager.default.removeItem(at: result.url) }

    #expect(CGSize(width: result.width, height: result.height) == CGSize(width: 1_280, height: 720))
  }

  @Test("a re-encode fills the frame, without bars at the edges", arguments: [
    (source: CGSize(width: 1_920, height: 1_080), maxDimension: 1_920, expected: CGSize(width: 1_920, height: 1_080)),
    (source: CGSize(width: 1_600, height: 896), maxDimension: 1_280, expected: CGSize(width: 1_280, height: 716)),
  ], [false, true])
  func fillsTheFrame(_ sizes: (source: CGSize, maxDimension: Int, expected: CGSize), savesMemory: Bool) async throws {
    let (source, maxDimension, expected) = sizes
    let videoURL = try await makeTestVideoURL(size: source)
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let options = VideoCompressionOptions(
      maxDimension: maxDimension, videoBitrateKbps: 5_000, forceTranscode: true, savesMemory: savesMemory
    )
    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: options)
    defer { try? FileManager.default.removeItem(at: result.url) }

    #expect(CGSize(width: result.width, height: result.height) == expected)
    // The source is mid-grey everywhere; a bar would be near 16.
    for luma in try await edgeLuma(at: result.url) {
      #expect(luma > 90)
    }
  }

  @Test("sizes keep the source's shape, with even sides")
  func renderSizes() {
    let cases: [(CGSize, Int, CGSize)] = [
      (CGSize(width: 1_920, height: 1_080), 1_920, CGSize(width: 1_920, height: 1_080)),
      (CGSize(width: 3_024, height: 1_964), 1_920, CGSize(width: 1_920, height: 1_246)),
      (CGSize(width: 1_178, height: 2_556), 1_920, CGSize(width: 884, height: 1_920)),
      (CGSize(width: 1_081, height: 721), 1_920, CGSize(width: 1_080, height: 720)),
      (CGSize(width: 3, height: 2_000), 1_280, CGSize(width: 2, height: 1_280)),
      (CGSize(width: 640, height: 360), 1_280, CGSize(width: 640, height: 360)),
    ]
    for (source, maxDimension, expected) in cases {
      #expect(VideoCompressor.targetRenderSize(for: source, maxDimension: maxDimension) == expected)
    }
  }

  @Test("a re-encode never uses more bits than the source did")
  func capsBitrateAtSource() async throws {
    let videoURL = try await makeBusyVideo(bitrate: 400_000, blocks: true)
    defer { try? FileManager.default.removeItem(at: videoURL) }
    let sourceBytes = try #require(try videoURL.resourceValues(forKeys: [.fileSizeKey]).fileSize)

    let options = VideoCompressionOptions(maxDimension: 1_280, videoBitrateKbps: 3_000, forceTranscode: true)
    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: options)
    defer { try? FileManager.default.removeItem(at: result.url) }

    // At the preset's 3 Mbps it came out about four times larger.
    #expect(Double(result.fileSize) < Double(sourceBytes) * 1.5)
    #expect(VideoCompressor.videoBitrate(options: options, sourceBitsPerSecond: 400_000, sourceIsH264: true) == 400_000)
    #expect(VideoCompressor.videoBitrate(options: options, sourceBitsPerSecond: 400_000, sourceIsH264: false) == 600_000)
    #expect(VideoCompressor.videoBitrate(options: options, sourceBitsPerSecond: 9_000_000, sourceIsH264: true) == 3_000_000)
    #expect(VideoCompressor.videoBitrate(options: options, sourceBitsPerSecond: 0, sourceIsH264: true) == 3_000_000)
  }

  @Test("attaching checks the likely upload: the preset's rate over the length, or the file when smaller")
  func estimatesUploadSize() async throws {
    // Noise doesn't compress: far over the screen preset's 5 Mbps.
    let large = try await makeBusyVideo(bitrate: 50_000_000, size: CGSize(width: 1_920, height: 1_080))
    defer { try? FileManager.default.removeItem(at: large) }
    let largeBytes = try #require(try large.resourceValues(forKeys: [.fileSizeKey]).fileSize)
    let largeEstimate = try await VideoCompressor.estimatedUploadByteCount(fileURL: large, asset: AVURLAsset(url: large))
    #expect(Int64(largeBytes) > 3 * largeEstimate)
    #expect(abs(largeEstimate - 2 * (5_000_000 + 128_000) / 8) < 20_000)

    let small = try await makeBusyVideo(bitrate: 400_000, blocks: true)
    defer { try? FileManager.default.removeItem(at: small) }
    let smallBytes = try #require(try small.resourceValues(forKeys: [.fileSizeKey]).fileSize)
    let smallEstimate = try await VideoCompressor.estimatedUploadByteCount(fileURL: small, asset: AVURLAsset(url: small))
    #expect(smallEstimate == Int64(smallBytes))
  }

  @Test("a video over the size limit is re-encoded smaller and loses its location")
  func reencodesOversize() async throws {
    let videoURL = try await makeTestVideoURL(
      size: CGSize(width: 1600, height: 896),
      fileType: .mov,
      metadata: cameraMetadata()
    )
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let result = try await VideoCompressor.shared.compressVideo(at: videoURL, options: .upload(for: .camera))
    defer { try? FileManager.default.removeItem(at: result.url) }

    #expect(max(result.width, result.height) <= 1_280)
    #expect(try await identifyingMetadata(at: result.url).isEmpty)
  }

  @Test("a video with no camera recorded is treated as a screen recording")
  func screenRecordingContent() async throws {
    let videoURL = try await makeTestVideoURL()
    defer { try? FileManager.default.removeItem(at: videoURL) }

    #expect(await VideoCompressor.content(of: videoURL) == .screenRecording)
    #expect(VideoCompressionOptions.upload(for: .screenRecording).maxDimension == 1_920)
    #expect(VideoCompressionOptions.upload(for: .camera).maxDimension == 1_280)
  }

  @Test("throws for empty file")
  func testInvalidAssetThrows() async throws {
    let tempURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("inlinekit_empty_\(UUID().uuidString).mp4")
    try Data().write(to: tempURL, options: .atomic)
    defer { try? FileManager.default.removeItem(at: tempURL) }

    await #expect(throws: (any Error).self) {
      _ = try await VideoCompressor.shared.compressVideo(at: tempURL, options: .upload(for: .camera))
    }
  }
}

private func cameraMetadata() -> [AVMetadataItem] {
  func item(_ identifier: AVMetadataIdentifier, _ value: String) -> AVMetadataItem {
    let item = AVMutableMetadataItem()
    item.identifier = identifier
    item.value = value as NSString
    item.dataType = kCMMetadataBaseDataType_UTF8 as String
    return item
  }
  return [
    item(.quickTimeMetadataLocationISO6709, "+35.7000+051.4000/"),
    item(.quickTimeMetadataMake, "Apple"),
    item(.quickTimeMetadataModel, "iPhone 17 Pro"),
    item(.quickTimeMetadataCreationDate, "2026-12-20T10:00:00+0330"),
  ]
}

private func identifyingMetadata(at url: URL) async throws -> [AVMetadataItem] {
  let items = try await AVURLAsset(url: url).load(.metadata)
  return items.filter {
    $0.identifier == .quickTimeMetadataLocationISO6709
      || $0.identifier == .quickTimeMetadataMake
      || $0.identifier == .quickTimeMetadataModel
      || $0.identifier == .quickTimeMetadataCreationDate
      || $0.commonKey == .commonKeyCreationDate
      || $0.commonKey == .commonKeyLocation
      || $0.commonKey == .commonKeyMake
      || $0.commonKey == .commonKeyModel
  }
}

private enum VideoTestError: Error {
  case writerSetupFailed
  case pixelBufferPoolUnavailable
  case pixelBufferCreationFailed
  case appendFailed
  case finishFailed
}

private final class AssetWriterBox: @unchecked Sendable {
  let writer: AVAssetWriter

  init(_ writer: AVAssetWriter) {
    self.writer = writer
  }
}

/// How many MB the process grew by at most while `work` ran, counted as iOS counts it for the limit.
private func peakMemoryGrowth(during work: () async throws -> Void) async throws -> Double {
  let before = memoryFootprint()
  let watch = Task.detached {
    var peak = before
    while !Task.isCancelled {
      peak = max(peak, memoryFootprint())
      usleep(2_000)
    }
    return peak
  }
  defer { watch.cancel() }
  try await work()
  watch.cancel()
  return await watch.value - before
}

private func memoryFootprint() -> Double {
  var info = task_vm_info_data_t()
  var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
  let status = withUnsafeMutablePointer(to: &info) {
    $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
      task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
    }
  }
  return status == KERN_SUCCESS ? Double(info.phys_footprint) / 1_000_000 : 0
}

/// The compressed bytes of each picture, in order.
private func compressedFrames(at url: URL) async throws -> [Data] {
  let asset = AVURLAsset(url: url)
  let track = try #require(try await asset.loadTracks(withMediaType: .video).first)
  let reader = try AVAssetReader(asset: asset)
  let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
  reader.add(output)
  #expect(reader.startReading())
  var frames: [Data] = []
  while let sample = output.copyNextSampleBuffer() {
    guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
    var data = Data(count: CMBlockBufferGetDataLength(block))
    _ = data.withUnsafeMutableBytes { CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: $0.count, destination: $0.baseAddress!) }
    frames.append(data)
  }
  return frames
}

/// The brightness in the middle of each edge of the first picture: left, right, top, bottom.
private func edgeLuma(at url: URL) async throws -> [UInt8] {
  let asset = AVURLAsset(url: url)
  let track = try #require(try await asset.loadTracks(withMediaType: .video).first)
  let reader = try AVAssetReader(asset: asset)
  let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
  ])
  reader.add(output)
  #expect(reader.startReading())
  let sample = try #require(output.copyNextSampleBuffer())
  let pixels = try #require(CMSampleBufferGetImageBuffer(sample))
  CVPixelBufferLockBaseAddress(pixels, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
  let width = CVPixelBufferGetWidthOfPlane(pixels, 0)
  let height = CVPixelBufferGetHeightOfPlane(pixels, 0)
  let row = CVPixelBufferGetBytesPerRowOfPlane(pixels, 0)
  let luma = try #require(CVPixelBufferGetBaseAddressOfPlane(pixels, 0)).assumingMemoryBound(to: UInt8.self)
  return [
    luma[height / 2 * row], luma[height / 2 * row + width - 1],
    luma[width / 2], luma[(height - 1) * row + width / 2],
  ]
}

/// Busy pictures in H.264 at about `bitrate`. Noise changes every pixel every frame, which no
/// encoder can hold to a low rate; blocks (8 x 8 random colours sliding a pixel a frame) can be.
private func makeBusyVideo(
  bitrate: Int,
  size: CGSize = CGSize(width: 640, height: 360),
  seconds: Int = 2,
  blocks: Bool = false
) async throws -> URL {
  let width = Int(size.width), height = Int(size.height)
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("inlinekit_noise_\(UUID().uuidString).mp4")
  let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
  let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
    AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: bitrate],
  ])
  input.expectsMediaDataInRealTime = false
  let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
  ])
  writer.add(input)
  guard writer.startWriting() else { throw VideoTestError.writerSetupFailed }
  writer.startSession(atSourceTime: .zero)
  let blocksPerRow = width / 8 + 30 * seconds / 8 + 1
  var state: UInt32 = 12_345
  let colors = (0 ..< blocksPerRow * (height / 8 + 1)).map { _ in
    state ^= state << 13; state ^= state >> 17; state ^= state << 5
    return state | 0xFF00_0000
  }
  for frame in 0 ..< 30 * seconds {
    while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(2)) }
    var buffer: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, try #require(adaptor.pixelBufferPool), &buffer)
    let pixels = try #require(buffer)
    CVPixelBufferLockBaseAddress(pixels, [])
    let row = CVPixelBufferGetBytesPerRow(pixels) / 4
    let base = try #require(CVPixelBufferGetBaseAddress(pixels)).assumingMemoryBound(to: UInt32.self)
    if blocks {
      for y in 0 ..< height {
        for x in 0 ..< width { base[y * row + x] = colors[(y / 8) * blocksPerRow + (x + frame) / 8] }
      }
    } else {
      var state = UInt32(truncatingIfNeeded: frame &* 2_654_435_761 &+ 1)
      for index in 0 ..< row * height {
        state ^= state << 13; state ^= state >> 17; state ^= state << 5
        base[index] = state | 0xFF00_0000
      }
    }
    CVPixelBufferUnlockBaseAddress(pixels, [])
    adaptor.append(pixels, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: 30))
  }
  input.markAsFinished()
  try await finishWriting(writer)
  return url
}

private func makeTestVideoURL(
  size: CGSize = CGSize(width: 64, height: 64),
  frameCount: Int = 2,
  fps: Int32 = 10,
  timescale: CMTimeScale? = nil,
  changesEachFrame: Bool = false,
  moves: Bool = false,
  fileType: AVFileType = .mp4,
  metadata: [AVMetadataItem] = [],
  transform: CGAffineTransform = .identity,
  pixelAspectRatio: (Int, Int)? = nil
) async throws -> URL {
  let pathExtension = fileType == .mov ? "mov" : "mp4"
  let outputURL = FileManager.default.temporaryDirectory
    .appendingPathComponent("inlinekit_test_\(UUID().uuidString).\(pathExtension)")
  if FileManager.default.fileExists(atPath: outputURL.path) {
    try FileManager.default.removeItem(at: outputURL)
  }

  let writer = try AVAssetWriter(outputURL: outputURL, fileType: fileType)
  writer.metadata = metadata
  var videoSettings: [String: Any] = [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: Int(size.width),
    AVVideoHeightKey: Int(size.height)
  ]
  if let pixelAspectRatio {
    videoSettings[AVVideoPixelAspectRatioKey] = [
      AVVideoPixelAspectRatioHorizontalSpacingKey: pixelAspectRatio.0,
      AVVideoPixelAspectRatioVerticalSpacingKey: pixelAspectRatio.1,
    ]
  }

  let input = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
  input.expectsMediaDataInRealTime = false
  input.transform = transform
  if let timescale { input.mediaTimeScale = timescale }

  let adaptor = AVAssetWriterInputPixelBufferAdaptor(
    assetWriterInput: input,
    sourcePixelBufferAttributes: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB,
      kCVPixelBufferWidthKey as String: Int(size.width),
      kCVPixelBufferHeightKey as String: Int(size.height)
    ]
  )

  guard writer.canAdd(input) else { throw VideoTestError.writerSetupFailed }
  writer.add(input)

  guard writer.startWriting() else { throw VideoTestError.writerSetupFailed }
  writer.startSession(atSourceTime: .zero)

  guard let pool = adaptor.pixelBufferPool else {
    writer.cancelWriting()
    throw VideoTestError.pixelBufferPoolUnavailable
  }

  for frame in 0 ..< frameCount {
    while !input.isReadyForMoreMediaData {
      try await Task.sleep(for: .milliseconds(1))
    }

    var buffer: CVPixelBuffer?
    let status = CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer)
    guard status == kCVReturnSuccess, let pixelBuffer = buffer else {
      writer.cancelWriting()
      throw VideoTestError.pixelBufferCreationFailed
    }

    CVPixelBufferLockBaseAddress(pixelBuffer, [])
    if let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer) {
      let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
      if moves {
        for row in 0 ..< Int(size.height) {
          memset(baseAddress + row * bytesPerRow, Int32((row / 4 &* 37 + frame * 5) % 256), bytesPerRow)
        }
      } else {
        memset(baseAddress, changesEachFrame ? Int32(0x40 + frame % 64) : 0x7F, bytesPerRow * Int(size.height))
      }
    }
    CVPixelBufferUnlockBaseAddress(pixelBuffer, [])

    // In the file's own units: a video timed in milliseconds has pictures at 0, 33, 67 ms...
    let time = timescale.map {
      CMTime(value: CMTimeValue((Double(frame) * Double($0) / Double(fps)).rounded()), timescale: $0)
    } ?? CMTime(value: CMTimeValue(frame), timescale: fps)
    guard adaptor.append(pixelBuffer, withPresentationTime: time) else {
      writer.cancelWriting()
      throw VideoTestError.appendFailed
    }
  }

  input.markAsFinished()
  try await finishWriting(writer)
  return outputURL
}

private func finishWriting(_ writer: AVAssetWriter) async throws {
  let writerBox = AssetWriterBox(writer)
  try await withCheckedThrowingContinuation { continuation in
    writerBox.writer.finishWriting {
      if writerBox.writer.status == .completed {
        continuation.resume()
      } else {
        continuation.resume(throwing: writerBox.writer.error ?? VideoTestError.finishFailed)
      }
    }
  }
}
