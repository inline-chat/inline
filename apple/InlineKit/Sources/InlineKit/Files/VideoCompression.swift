import AVFoundation
import AudioToolbox
import Foundation
import Logger
import WebMVideo

public enum VideoCompressionError: Error {
  case invalidAsset
  case exportFailed
  case unsupportedOutputType
}

/// What a video shows, which decides how it is encoded. Screen recordings carry code and UI text
/// and cost little at high resolution, because the encoder only spends bits where pixels change.
/// Camera footage changes everywhere, so resolution costs real bytes and send time.
public enum VideoContent: String, Sendable, Equatable {
  /// The file names the camera that recorded it.
  case camera
  /// Screen recordings, and anything else with no camera recorded in the file.
  case screenRecording
}

public struct VideoCompressionOptions: Sendable, Equatable {
  /// Longest edge of the output.
  public let maxDimension: Int
  /// Average video bitrate when re-encoding.
  public let videoBitrateKbps: Int
  public let audioBitrateKbps: Int
  /// Re-encode even a source within limits (one whose codec can't go in an MP4 as is).
  public let forceTranscode: Bool
  /// A larger source is re-encoded however it was made. The upload refuses anything over its limit,
  /// and the check when attaching expects a re-encode of it.
  public let maxPassthroughBytes: Int64
  /// Re-encodes a 4K video with about 40 MB instead of 100, for an extension: pictures arrive from
  /// the decoder at the output size, and a turned video stays turned by its header.
  public let savesMemory: Bool

  /// Nil `maxPassthroughBytes`: the video upload limit.
  public init(
    maxDimension: Int,
    videoBitrateKbps: Int,
    audioBitrateKbps: Int = 128,
    forceTranscode: Bool = false,
    maxPassthroughBytes: Int64? = nil,
    savesMemory: Bool = false
  ) {
    self.maxDimension = maxDimension
    self.videoBitrateKbps = videoBitrateKbps
    self.audioBitrateKbps = audioBitrateKbps
    self.forceTranscode = forceTranscode
    self.maxPassthroughBytes = maxPassthroughBytes ?? Int64(MediaUploadLimits.maximumByteCount(for: .video) ?? Int.max)
    self.savesMemory = savesMemory
  }

  public static func upload(
    for content: VideoContent, forceTranscode: Bool = false, savesMemory: Bool = false
  ) -> VideoCompressionOptions {
    let (maxDimension, videoBitrateKbps) = switch content {
    case .camera: (1_280, 3_000)
    case .screenRecording: (1_920, 5_000)
    }
    return VideoCompressionOptions(
      maxDimension: maxDimension, videoBitrateKbps: videoBitrateKbps,
      forceTranscode: forceTranscode, savesMemory: savesMemory
    )
  }

  /// A source at or under this total bitrate is sent without re-encoding.
  var passthroughBitrateMbps: Double {
    Double(videoBitrateKbps + audioBitrateKbps) * 1.15 / 1_000
  }
}

public struct VideoCompressionResult: Sendable {
  public let url: URL
  public let width: Int
  public let height: Int
  public let duration: Int
  public let fileSize: Int64
}

/// A re-encode whose output uploads while it is written (`NativeLiveUploadSource`). Its size and
/// length are known up front: the encoder renders at `width` by `height`, and keeps the duration.
public struct LiveVideoEncode: Sendable {
  public let url: URL
  public let width: Int
  public let height: Int
  public let duration: Int
  /// The finished file; it fails, and the caller falls back to `compressVideo`, if encoding fails.
  public let result: Task<VideoCompressionResult, any Error>
}

public actor VideoCompressor {
  public static let shared = VideoCompressor()
  private let log = Log.scoped("VideoCompressor")

  /// Exports at once. An album starts every item's upload together; unbounded, ten exports
  /// competed for the encoder, each running into its 10-minute deadline (after which the
  /// original, possibly too large, file is sent). The deadline starts when an export does.
  static let maximumConcurrentExports = 2
  private var runningExports = 0
  private var exportWaiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []

  private init() {}

  private func acquireExportSlot() async throws {
    if runningExports < Self.maximumConcurrentExports, exportWaiters.isEmpty {
      runningExports += 1
      return
    }
    let id = UUID()
    let granted = await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        guard !Task.isCancelled else { return continuation.resume(returning: false) }
        exportWaiters.append((id, continuation))
      }
    } onCancel: {
      Task { await self.cancelExportWaiter(id) }
    }
    guard granted else { throw CancellationError() }
  }

  private func releaseExportSlot() {
    if exportWaiters.isEmpty {
      runningExports -= 1
    } else {
      exportWaiters.removeFirst().continuation.resume(returning: true)
    }
  }

  private func cancelExportWaiter(_ id: UUID) {
    guard let index = exportWaiters.firstIndex(where: { $0.id == id }) else { return }
    exportWaiters.remove(at: index).continuation.resume(returning: false)
  }

  func normalizeToMP4(at sourceURL: URL) async throws -> VideoCompressionResult {
    try await acquireExportSlot()
    defer { releaseExportSlot() }
    let box = PreparationAssetBox(AVURLAsset(url: sourceURL))
    return try await TransferPreparation.withDeadline(seconds: 600, cancel: { box.asset.cancelLoading() }) { [self] in
      try await normalizeToMP4Unbounded(at: sourceURL, asset: box.asset)
    }
  }

  private func normalizeToMP4Unbounded(at sourceURL: URL, asset: AVURLAsset) async throws -> VideoCompressionResult {
    let compatiblePresets = AVAssetExportSession.exportPresets(compatibleWith: asset)
    let tempURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("normalized_\(UUID().uuidString).mp4")

    if FileManager.default.fileExists(atPath: tempURL.path) {
      try FileManager.default.removeItem(at: tempURL)
    }

    var shouldCleanupTemp = true
    defer {
      if shouldCleanupTemp, FileManager.default.fileExists(atPath: tempURL.path) {
        try? FileManager.default.removeItem(at: tempURL)
      }
    }

    if compatiblePresets.contains(AVAssetExportPresetPassthrough) {
      do {
        try await export(asset: asset, presetName: AVAssetExportPresetPassthrough, destinationURL: tempURL)
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        log.debug("Passthrough MP4 normalization failed, falling back to highest-quality export")
      }
    }

    if !FileManager.default.fileExists(atPath: tempURL.path) {
      let fallbackPreset = [
        AVAssetExportPresetHighestQuality,
        AVAssetExportPresetMediumQuality,
        AVAssetExportPresetLowQuality,
      ].first(where: compatiblePresets.contains)

      guard let fallbackPreset else {
        throw VideoCompressionError.exportFailed
      }

      try await export(asset: asset, presetName: fallbackPreset, destinationURL: tempURL)
    }

    let outputMetadata = try await loadMetadata(for: AVURLAsset(url: tempURL))
    let outputSize = fileSize(for: tempURL)
    shouldCleanupTemp = false

    return VideoCompressionResult(
      url: tempURL,
      width: outputMetadata.width,
      height: outputMetadata.height,
      duration: outputMetadata.duration,
      fileSize: outputSize
    )
  }

  /// Converts a WebM or Matroska video to an MP4 within the limits videos are sent at, so it isn't
  /// encoded a second time. The caller owns the file, written to `destinationURL` or a temporary
  /// one. Waits for an export slot like any encode.
  /// Throws `AttachmentSizeLimitError` when the MP4 would be over `maximumBytes` (nil: the video
  /// upload limit), which the WebM itself may not be.
  public func convertWebM(
    at sourceURL: URL, to destinationURL: URL? = nil, maxSourcePixels: Int? = nil, maximumBytes: Int? = nil
  ) async throws -> URL {
    try await acquireExportSlot()
    defer { releaseExportSlot() }
    let limits = VideoCompressionOptions.upload(for: .screenRecording)
    let maximumBytes = maximumBytes ?? MediaUploadLimits.maximumByteCount(for: .video) ?? 0
    do {
      return try await TransferPreparation.withDeadline(seconds: 600, cancel: {}) {
        try await WebMVideoConverter.convertToMP4(at: sourceURL, to: destinationURL, options: WebMVideoConversionOptions(
          maxDimension: limits.maxDimension,
          maxVideoBitrateKbps: limits.videoBitrateKbps,
          audioBitrateKbps: limits.audioBitrateKbps,
          maxSourcePixels: maxSourcePixels,
          maxOutputBytes: Int64(maximumBytes)
        ))
      }
    } catch WebMVideoConversionError.outputTooLarge {
      throw AttachmentSizeLimitError(maximumBytes: maximumBytes)
    }
  }

  public static func isWebM(_ url: URL) -> Bool { WebMVideoConverter.isWebM(url) }

  /// The caller owns the new file, written to `destinationURL` or a temporary one.
  public func compressVideo(
    at sourceURL: URL, to destinationURL: URL? = nil, options: VideoCompressionOptions
  ) async throws -> VideoCompressionResult {
    try await acquireExportSlot()
    defer { releaseExportSlot() }
    let box = PreparationAssetBox(AVURLAsset(url: sourceURL))
    return try await TransferPreparation.withDeadline(seconds: 600, cancel: { box.asset.cancelLoading() }) { [self] in
      try await compressVideoUnbounded(at: sourceURL, to: destinationURL, asset: box.asset, options: options)
    }
  }

  /// Starts re-encoding `sourceURL` with the MP4 header written at the end, so everything after
  /// the first bytes is final the moment it is written and the file can upload while it grows.
  /// Nil when the source would be remuxed as is: that takes moments, and keeps its header first.
  /// Holds an export slot until the encode ends.
  public func startLiveCompression(
    at sourceURL: URL,
    options: VideoCompressionOptions
  ) async throws -> LiveVideoEncode? {
    try await acquireExportSlot()
    let box = PreparationAssetBox(AVURLAsset(url: sourceURL))
    let plan: (passThrough: Bool, outputSize: CGSize, duration: Int)
    do {
      plan = try await TransferPreparation.withDeadline(seconds: 30, cancel: { box.asset.cancelLoading() }) { [self] in
        let passThrough = try await passesThrough(sourceURL: sourceURL, asset: box.asset, options: options)
        let track = try await box.asset.loadTracks(withMediaType: .video).first
        guard let track else { throw VideoCompressionError.invalidAsset }
        let naturalSize = try await track.load(.naturalSize)
        let transform = try await track.load(.preferredTransform)
        let displayed = CGRect(origin: .zero, size: naturalSize).applying(transform)
        let outputSize = Self.targetRenderSize(
          for: CGSize(width: abs(displayed.width), height: abs(displayed.height)),
          maxDimension: options.maxDimension
        )
        return (passThrough, outputSize, try await loadMetadata(for: box.asset).duration)
      }
    } catch {
      releaseExportSlot()
      throw error
    }
    guard !plan.passThrough else {
      releaseExportSlot()
      return nil
    }
    let outputURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("compressed_live_\(UUID().uuidString).mp4")
    let result = Task { [self] () throws -> VideoCompressionResult in
      defer { releaseExportSlot() }
      do {
        try await TransferPreparation.withDeadline(seconds: 600, cancel: { box.asset.cancelLoading() }) { [self] in
          try await transcodeTelegramStyle(
            asset: box.asset, options: options, destinationURL: outputURL, streaming: true
          )
        }
        let metadata = try await loadMetadata(for: AVURLAsset(url: outputURL))
        return VideoCompressionResult(
          url: outputURL, width: metadata.width, height: metadata.height,
          duration: metadata.duration, fileSize: fileSize(for: outputURL)
        )
      } catch {
        try? FileManager.default.removeItem(at: outputURL)
        throw error
      }
    }
    return LiveVideoEncode(
      url: outputURL,
      width: Int(plan.outputSize.width),
      height: Int(plan.outputSize.height),
      duration: plan.duration,
      result: result
    )
  }

  /// Whether the source goes as is (remuxed into a new MP4): one 8-bit H.264 picture track within
  /// size and bitrate, and at most one AAC sound track, so every recipient can play it as sent.
  private func passesThrough(sourceURL: URL, asset: AVURLAsset, options: VideoCompressionOptions) async throws -> Bool {
    guard !options.forceTranscode else { return false }
    let metadata = try await loadMetadata(for: asset)
    let bytes = fileSize(for: sourceURL)
    let bitrateMbps = estimatedBitrateMbps(fileSize: bytes, seconds: metadata.seconds)
    guard bytes <= options.maxPassthroughBytes,
          max(metadata.width, metadata.height) <= options.maxDimension,
          bitrateMbps <= options.passthroughBitrateMbps,
          await Self.hasOnlyPlainTracks(asset)
    else { return false }
    // Says yes to HEVC too, hence the track check before it.
    return await AVAssetExportSession.compatibility(
      ofExportPreset: AVAssetExportPresetPassthrough, with: asset, outputFileType: .mp4
    )
  }

  /// One H.264 picture track in Baseline, Main or High (8-bit 4:2:0; High 10 and the 4:2:2 and
  /// 4:4:4 profiles don't play everywhere), at most one AAC sound track, and nothing else.
  static func hasOnlyPlainTracks(_ asset: AVAsset) async -> Bool {
    guard let tracks = try? await asset.load(.tracks) else { return false }
    let videos = tracks.filter { $0.mediaType == .video }
    let audios = tracks.filter { $0.mediaType == .audio }
    guard videos.count == 1, audios.count <= 1, videos.count + audios.count == tracks.count,
          let video = try? await videos[0].load(.formatDescriptions).first,
          CMFormatDescriptionGetMediaSubType(video) == kCMVideoCodecType_H264,
          let atoms = CMFormatDescriptionGetExtension(
            video, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms
          ) as? [String: Any],
          let avcC = atoms["avcC"] as? Data, avcC.count > 1,
          [66, 77, 100].contains(avcC[avcC.startIndex + 1])
    else { return false }
    guard let audio = audios.first else { return true }
    guard let format = try? await audio.load(.formatDescriptions).first else { return false }
    return [kAudioFormatMPEG4AAC, kAudioFormatMPEG4AAC_HE, kAudioFormatMPEG4AAC_HE_V2]
      .contains(CMFormatDescriptionGetMediaSubType(format))
  }

  /// Always returns a new file with no location, device or date metadata: the source is either
  /// remuxed as is (already H.264 within size and bitrate, so nothing to wait for) or re-encoded.
  /// It never hands back the source itself.
  private func compressVideoUnbounded(
    at sourceURL: URL, to destinationURL: URL?, asset: AVURLAsset, options: VideoCompressionOptions
  ) async throws -> VideoCompressionResult {
    let metadata = try await loadMetadata(for: asset)
    let sourceFileSize = fileSize(for: sourceURL)
    let maxDimension = max(metadata.width, metadata.height)
    let bitrateMbps = estimatedBitrateMbps(fileSize: sourceFileSize, seconds: metadata.seconds)
    let isH264 = await Self.isH264(asset)
    let compatiblePresets = AVAssetExportSession.exportPresets(compatibleWith: asset)

    let canPassThrough = try await passesThrough(sourceURL: sourceURL, asset: asset, options: options)

    log.debug(
      "Video check for \(sourceURL.lastPathComponent): size=\(sourceFileSize) bytes, max=\(maxDimension), bitrate=\(String(format: "%.2f", bitrateMbps)) Mbps, h264=\(isH264), passthrough=\(canPassThrough)"
    )

    let tempURL = destinationURL
      ?? FileManager.default.temporaryDirectory.appendingPathComponent("compressed_\(UUID().uuidString).mp4")
    var shouldCleanupTemp = true
    defer {
      if shouldCleanupTemp, FileManager.default.fileExists(atPath: tempURL.path) {
        try? FileManager.default.removeItem(at: tempURL)
      }
    }

    var wrote = false
    if canPassThrough {
      do {
        try await export(asset: asset, presetName: AVAssetExportPresetPassthrough, destinationURL: tempURL)
        wrote = true
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        log.debug("Passthrough MP4 remux failed, re-encoding instead")
      }
    }

    if !wrote {
      do {
        try await transcodeTelegramStyle(asset: asset, options: options, destinationURL: tempURL)
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        log.warning("Video transcode failed, falling back to export preset: \(error.localizedDescription)")
        PerformanceTrace.healthEvent("app.fallback", data: ["fallback_kind": "video_transcode_export_preset"])
        guard let presetName = selectPreset(
          maxDimension: maxDimension,
          targetMaxDimension: options.maxDimension,
          compatiblePresets: compatiblePresets
        ) else {
          throw VideoCompressionError.exportFailed
        }
        try await export(asset: asset, presetName: presetName, destinationURL: tempURL)
      }
    }

    let outputSize = fileSize(for: tempURL)
    log.debug("Video prepared: original=\(sourceFileSize) bytes, sent=\(outputSize) bytes, remuxed=\(wrote)")

    let outputMetadata = try await loadMetadata(for: AVURLAsset(url: tempURL))
    shouldCleanupTemp = false

    return VideoCompressionResult(
      url: tempURL,
      width: outputMetadata.width,
      height: outputMetadata.height,
      duration: outputMetadata.duration,
      fileSize: outputSize
    )
  }

  /// Whether the file records the camera that made it, which marks camera footage.
  public static func content(of url: URL) async -> VideoContent {
    await content(of: AVURLAsset(url: url))
  }

  static func content(of asset: AVAsset) async -> VideoContent {
    guard let items = try? await asset.load(.metadata) else { return .screenRecording }
    for item in items {
      let isCameraKey = item.identifier == .quickTimeMetadataMake
        || item.identifier == .quickTimeMetadataModel
        || item.identifier == .quickTimeUserDataMake
        || item.identifier == .quickTimeUserDataModel
        || item.commonKey == .commonKeyMake
        || item.commonKey == .commonKeyModel
      guard isCameraKey else { continue }
      if let value = try? await item.load(.stringValue),
         !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      {
        return .camera
      }
    }
    return .screenRecording
  }

  static func isH264(_ asset: AVAsset) async -> Bool {
    guard let track = try? await asset.loadTracks(withMediaType: .video).first,
          let format = try? await track.load(.formatDescriptions).first
    else {
      return false
    }
    return CMFormatDescriptionGetMediaSubType(format) == kCMVideoCodecType_H264
  }

  private func export(asset: AVAsset, presetName: String, destinationURL: URL) async throws {
    if FileManager.default.fileExists(atPath: destinationURL.path) {
      try FileManager.default.removeItem(at: destinationURL)
    }

    guard let exportSession = AVAssetExportSession(asset: asset, presetName: presetName) else {
      throw VideoCompressionError.exportFailed
    }

    guard exportSession.supportedFileTypes.contains(.mp4) else {
      throw VideoCompressionError.unsupportedOutputType
    }

    exportSession.outputURL = destinationURL
    exportSession.outputFileType = .mp4
    exportSession.shouldOptimizeForNetworkUse = true
    // A list of our own in place of the source's drops where, when and on what device it was
    // recorded. The sharing filter keeps the date, and an empty list means "the source's".
    exportSession.metadata = [Self.softwareTag()]

    let sessionBox = ExportSessionBox(exportSession)
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        sessionBox.session.exportAsynchronously {
          switch sessionBox.session.status {
          case .completed:
            continuation.resume()
          case .cancelled:
            continuation.resume(throwing: CancellationError())
          case .failed:
            continuation.resume(throwing: sessionBox.session.error ?? VideoCompressionError.exportFailed)
          default:
            continuation.resume(throwing: VideoCompressionError.exportFailed)
          }
        }
      }
    } onCancel: {
      sessionBox.session.cancelExport()
    }
  }

  /// `streaming`: the header goes at the end (`shouldOptimizeForNetworkUse` off), so the file can
  /// upload while it is written; only the media data size near the start changes at the end.
  func transcodeTelegramStyle(
    asset: AVURLAsset,
    options: VideoCompressionOptions,
    destinationURL: URL,
    streaming: Bool = false
  ) async throws {
    if FileManager.default.fileExists(atPath: destinationURL.path) {
      try FileManager.default.removeItem(at: destinationURL)
    }

    let tracks = try await asset.loadTracks(withMediaType: .video)
    guard let sourceVideoTrack = tracks.first else {
      throw VideoCompressionError.invalidAsset
    }

    let naturalSize = try await sourceVideoTrack.load(.naturalSize)
    let preferredTransform = try await sourceVideoTrack.load(.preferredTransform)
    let transformedRect = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
    let sourceDisplaySize = CGSize(width: abs(transformedRect.width), height: abs(transformedRect.height))
    guard sourceDisplaySize.width > 0, sourceDisplaySize.height > 0 else {
      throw VideoCompressionError.invalidAsset
    }

    // Nil: each picture is drawn into the frame, which works for every video.
    let formats = try await sourceVideoTrack.load(.formatDescriptions)
    let turn = options.savesMemory
      ? Self.plainTurn(size: naturalSize, transform: preferredTransform, formats: formats)
      : nil
    let outputSize = Self.targetRenderSize(
      for: turn == nil ? sourceDisplaySize : naturalSize, maxDimension: options.maxDimension
    )
    let sourceFrameRate = try await sourceVideoTrack.load(.nominalFrameRate)
    let frameRate = sourceFrameRate > 0
      ? Int32(max(1, min(Float(Self.maximumFrameRate), sourceFrameRate.rounded(.up))))
      : 30
    let bitrate = Self.videoBitrate(
      options: options,
      sourceBitsPerSecond: Double(try await sourceVideoTrack.load(.estimatedDataRate)),
      sourceIsH264: await Self.isH264(asset)
    )
    let duration = try await asset.load(.duration)
    guard duration.isValid, duration.seconds > 0 else {
      throw VideoCompressionError.invalidAsset
    }

    let composition = AVMutableComposition()
    guard let compositionVideoTrack = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)
    else {
      throw VideoCompressionError.exportFailed
    }
    try compositionVideoTrack.insertTimeRange(CMTimeRange(start: .zero, duration: duration), of: sourceVideoTrack, at: .zero)

    let sourceAudioTracks = try await asset.loadTracks(withMediaType: .audio)
    var compositionAudioTrack: AVMutableCompositionTrack?
    if let sourceAudioTrack = sourceAudioTracks.first,
       let addedAudioTrack = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
    {
      do {
        try addedAudioTrack.insertTimeRange(CMTimeRange(start: .zero, duration: duration), of: sourceAudioTrack, at: .zero)
        compositionAudioTrack = addedAudioTrack
      } catch {
        log.warning("Failed to include source audio during video transcode: \(error.localizedDescription)")
      }
    }

    let reader = try AVAssetReader(asset: composition)
    let writer = try AVAssetWriter(outputURL: destinationURL, fileType: .mp4)
    writer.shouldOptimizeForNetworkUse = !streaming

    let isFasterThanSent = sourceFrameRate > Float(Self.maximumFrameRate) + 1
    let videoOutput: AVAssetReaderOutput
    if turn == nil {
      let drawn = AVAssetReaderVideoCompositionOutput(
        videoTracks: [compositionVideoTrack],
        videoSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
      )
      drawn.videoComposition = videoComposition(
        track: compositionVideoTrack, duration: duration, naturalSize: naturalSize, preferredTransform: preferredTransform,
        outputSize: outputSize, frameRate: frameRate, keepsTimes: !isFasterThanSent
      )
      videoOutput = drawn
    } else {
      videoOutput = AVAssetReaderTrackOutput(track: compositionVideoTrack, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        kCVPixelBufferWidthKey as String: Int(outputSize.width),
        kCVPixelBufferHeightKey as String: Int(outputSize.height),
        AVVideoColorPropertiesKey: Self.sentColor,
      ])
    }
    videoOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(videoOutput) else {
      throw VideoCompressionError.exportFailed
    }
    reader.add(videoOutput)

    let videoInput = AVAssetWriterInput(
      mediaType: .video,
      outputSettings: makeTelegramVideoSettings(
        dimensions: outputSize,
        frameRate: frameRate,
        targetVideoBitrate: bitrate
      )
    )
    videoInput.expectsMediaDataInRealTime = false
    if var turn {
      let turned = CGRect(origin: .zero, size: outputSize).applying(turn)
      turn.tx = -turned.minX
      turn.ty = -turned.minY
      videoInput.transform = turn
    }
    guard writer.canAdd(videoInput) else {
      throw VideoCompressionError.exportFailed
    }
    writer.add(videoInput)

    var audioOutput: AVAssetReaderTrackOutput?
    var audioInput: AVAssetWriterInput?
    if let compositionAudioTrack, let telegramAudioSettings = makeAudioSettings(bitrateKbps: options.audioBitrateKbps) {
      let output = AVAssetReaderTrackOutput(
        track: compositionAudioTrack,
        outputSettings: [AVFormatIDKey: kAudioFormatLinearPCM]
      )
      output.alwaysCopiesSampleData = false
      let input = AVAssetWriterInput(mediaType: .audio, outputSettings: telegramAudioSettings)
      input.expectsMediaDataInRealTime = false
      if reader.canAdd(output), writer.canAdd(input) {
        reader.add(output)
        writer.add(input)
        audioOutput = output
        audioInput = input
      }
    }

    let readerBox = AssetReaderBox(reader)
    let writerBox = AssetWriterBox(writer)
    let videoOutputBox = AssetReaderOutputBox(videoOutput)
    let videoInputBox = AssetWriterInputBox(videoInput)
    let audioOutputBox = audioOutput.map(AssetReaderOutputBox.init)
    let audioInputBox = audioInput.map(AssetWriterInputBox.init)

    let cancellationBox = TranscodeCancellationBox(reader: readerBox, writer: writerBox)
    try await withTaskCancellationHandler {
      guard readerBox.reader.startReading() else {
        throw readerBox.reader.error ?? VideoCompressionError.exportFailed
      }
      guard writerBox.writer.startWriting() else {
        throw writerBox.writer.error ?? VideoCompressionError.exportFailed
      }
      writerBox.writer.startSession(atSourceTime: .zero)

      let failureState = TranscodeFailureState()
      let group = DispatchGroup()

      processSamples(
        output: videoOutputBox,
        input: videoInputBox,
        reader: readerBox,
        writer: writerBox,
        pictures: turn == nil ? nil : PictureFilter(maximumFrameRate: isFasterThanSent ? Self.maximumFrameRate : nil),
        queue: DispatchQueue(label: "inline.video.compress.video"),
        failureState: failureState,
        cancellation: cancellationBox,
        group: group
      )

      if let audioOutputBox, let audioInputBox {
        processSamples(
          output: audioOutputBox,
          input: audioInputBox,
          reader: readerBox,
          writer: writerBox,
          queue: DispatchQueue(label: "inline.video.compress.audio"),
          failureState: failureState,
          cancellation: cancellationBox,
          group: group
        )
      }

      await withTaskCancellationHandler {
        await waitForGroup(group)
      } onCancel: {
        cancellationBox.cancel()
      }
      try Task.checkCancellation()

      if let error = failureState.error {
        writerBox.writer.cancelWriting()
        throw error
      }

      if readerBox.reader.status == .failed {
        writerBox.writer.cancelWriting()
        throw readerBox.reader.error ?? VideoCompressionError.exportFailed
      }
      if readerBox.reader.status == .cancelled {
        writerBox.writer.cancelWriting()
        throw CancellationError()
      }

      try await finishWriting(writerBox)
      guard writerBox.writer.status == .completed else {
        throw writerBox.writer.error ?? VideoCompressionError.exportFailed
      }
    } onCancel: {
      cancellationBox.cancel()
    }
  }

  /// Draws every picture of `track` turned and scaled into a frame of `outputSize`.
  private func videoComposition(
    track: AVCompositionTrack,
    duration: CMTime,
    naturalSize: CGSize,
    preferredTransform: CGAffineTransform,
    outputSize: CGSize,
    frameRate: Int32,
    keepsTimes: Bool
  ) -> AVVideoComposition {
    let videoComposition = AVMutableVideoComposition()
    videoComposition.renderSize = outputSize
    videoComposition.frameDuration = CMTime(value: 1, timescale: frameRate)
    // Every picture at its own time. On a fixed grid, pictures timed in milliseconds fall between
    // its points and are lost (a third of a 30 fps video's). A faster video is evened out to 60.
    if keepsTimes {
      videoComposition.sourceTrackIDForFrameTiming = track.trackID
    }

    let instruction = AVMutableVideoCompositionInstruction()
    instruction.timeRange = CMTimeRange(start: .zero, duration: duration)

    let displayed = CGRect(origin: .zero, size: naturalSize).applying(preferredTransform)
    let layerInstruction = AVMutableVideoCompositionLayerInstruction(assetTrack: track)
    // Each side scaled on its own, so the picture fills the frame: rounding to even sides changes
    // the shape by under a pixel, where one scale for both left bars at the edges.
    var transform = preferredTransform.concatenating(CGAffineTransform(
      scaleX: outputSize.width / abs(displayed.width),
      y: outputSize.height / abs(displayed.height)
    ))
    let scaledRect = CGRect(origin: .zero, size: naturalSize).applying(transform)
    let xOffset = (outputSize.width - abs(scaledRect.width)) / 2.0 - scaledRect.minX
    let yOffset = (outputSize.height - abs(scaledRect.height)) / 2.0 - scaledRect.minY
    transform = transform.concatenating(CGAffineTransform(translationX: xOffset, y: yOffset))
    layerInstruction.setTransform(transform, at: .zero)

    instruction.layerInstructions = [layerInstruction]
    videoComposition.instructions = [instruction]
    return videoComposition
  }

  /// How a player turns a track's pictures, if that is all they need: square pixels, shown whole,
  /// turned by quarters. Nil for anything else, also a mirrored video, as the front camera can
  /// record: not every player mirrors.
  private static func plainTurn(
    size: CGSize, transform: CGAffineTransform, formats: [CMFormatDescription]
  ) -> CGAffineTransform? {
    let turn = CGAffineTransform(a: transform.a, b: transform.b, c: transform.c, d: transform.d, tx: 0, ty: 0)
    let isUpright = abs(turn.a) == 1 && abs(turn.d) == 1 && turn.b == 0 && turn.c == 0
    let isSideways = abs(turn.b) == 1 && abs(turn.c) == 1 && turn.a == 0 && turn.d == 0
    let isMirrored = turn.a * turn.d - turn.b * turn.c < 0
    guard isUpright || isSideways, !isMirrored, formats.count == 1 else { return nil }
    let stored = CMVideoFormatDescriptionGetDimensions(formats[0])
    let shown = CMVideoFormatDescriptionGetPresentationDimensions(formats[0], usePixelAspectRatio: true, useCleanAperture: true)
    let isWhole = shown == size && shown == CGSize(width: Int(stored.width), height: Int(stored.height))
    return isWhole ? turn : nil
  }

  private func processSamples(
    output: AssetReaderOutputBox,
    input: AssetWriterInputBox,
    reader: AssetReaderBox,
    writer: AssetWriterBox,
    pictures: PictureFilter? = nil,
    queue: DispatchQueue,
    failureState: TranscodeFailureState,
    cancellation: TranscodeCancellationBox,
    group: DispatchGroup
  ) {
    group.enter()
    let completionState = StreamCompletionState()

    let complete: @Sendable () -> Void = {
      completionState.completeOnce {
        input.input.markAsFinished()
        group.leave()
      }
    }

    // A writer that never asks for another sample must still release its group
    // on cancellation. Complete on the same queue as sample processing.
    cancellation.registerCompletion { queue.async(execute: complete) }

    input.input.requestMediaDataWhenReady(on: queue) {
      while input.input.isReadyForMoreMediaData {
        if completionState.isCompleted { return }
        if let _ = failureState.error {
          complete()
          return
        }
        if Task.isCancelled {
          failureState.setError(CancellationError())
          reader.reader.cancelReading()
          complete()
          return
        }

        guard reader.reader.status == .reading else {
          complete()
          return
        }

        guard let sampleBuffer = output.output.copyNextSampleBuffer() else {
          complete()
          return
        }

        if let pictures, !pictures.keeps(sampleBuffer) { continue }

        if !input.input.append(sampleBuffer) {
          failureState.setError(writer.writer.error ?? reader.reader.error ?? VideoCompressionError.exportFailed)
          reader.reader.cancelReading()
          complete()
          return
        }
      }
    }
  }

  private func makeTelegramVideoSettings(
    dimensions: CGSize,
    frameRate: Int32,
    targetVideoBitrate: Int
  ) -> [String: Any] {
    let compressionProperties: [String: Any] = [
      AVVideoAverageBitRateKey: targetVideoBitrate,
      AVVideoExpectedSourceFrameRateKey: Int(frameRate),
      AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
      AVVideoH264EntropyModeKey: AVVideoH264EntropyModeCABAC
    ]

    return [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoCompressionPropertiesKey: compressionProperties,
      AVVideoWidthKey: Int(dimensions.width),
      AVVideoHeightKey: Int(dimensions.height),
      AVVideoColorPropertiesKey: Self.sentColor,
    ]
  }

  /// SDR, which every recipient can show.
  private static let sentColor = [
    AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
    AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
    AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
  ]

  private func makeAudioSettings(bitrateKbps: Int) -> [String: Any]? {
    guard bitrateKbps > 0 else { return nil }
    var layout = AudioChannelLayout()
    layout.mChannelLayoutTag = kAudioChannelLayoutTag_Stereo
    return [
      AVFormatIDKey: kAudioFormatMPEG4AAC,
      AVSampleRateKey: 44_100,
      AVEncoderBitRateKey: bitrateKbps * 1_000,
      AVNumberOfChannelsKey: 2,
      AVChannelLayoutKey: Data(bytes: &layout, count: MemoryLayout<AudioChannelLayout>.size),
    ]
  }

  /// The shown size scaled to fit `maxDimension`, in proportion, with the even sides the encoder
  /// needs (it cuts an odd side by one).
  static func targetRenderSize(for sourceDisplaySize: CGSize, maxDimension: Int) -> CGSize {
    let scale = min(1, CGFloat(max(maxDimension, 2)) / max(sourceDisplaySize.width, sourceDisplaySize.height, 1))
    let even = { (side: CGFloat) in CGFloat(max(2, Int((side * scale).rounded()) & ~1)) }
    return CGSize(width: even(sourceDisplaySize.width), height: even(sourceDisplaySize.height))
  }

  static let maximumFrameRate: Int32 = 60

  /// The preset's bitrate, but never more than the source used: re-encoding can't add detail.
  /// Half again its rate for a source in another codec (HEVC, VP9), which needs fewer bits than
  /// H.264 for the same picture.
  static func videoBitrate(
    options: VideoCompressionOptions,
    sourceBitsPerSecond: Double,
    sourceIsH264: Bool
  ) -> Int {
    let most = options.videoBitrateKbps * 1_000
    guard sourceBitsPerSecond.isFinite, sourceBitsPerSecond > 0 else { return most }
    return min(most, max(100_000, Int(sourceBitsPerSecond * (sourceIsH264 ? 1 : 1.5))))
  }

  /// About how large this video's upload will be: the file itself, or its length at the bitrates
  /// a re-encode uses when that's smaller. A long 4K clip over the upload limit often encodes to
  /// far less, so attaching checks this rather than the file; the upload checks the real size.
  static func estimatedUploadByteCount(fileURL: URL, asset: AVAsset) async throws -> Int64 {
    let fileBytes = Int64((try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
    guard let track = try await asset.loadTracks(withMediaType: .video).first else { return fileBytes }
    let seconds = try await asset.load(.duration).seconds
    guard seconds.isFinite, seconds > 0 else { return fileBytes }
    let options = VideoCompressionOptions.upload(for: await content(of: asset))
    let videoBits = videoBitrate(
      options: options,
      sourceBitsPerSecond: Double(try await track.load(.estimatedDataRate)),
      sourceIsH264: await isH264(asset)
    )
    let encodedBytes = Int64(seconds * Double(videoBits + options.audioBitrateKbps * 1_000) / 8)
    return min(fileBytes, encodedBytes)
  }

  private static func softwareTag() -> AVMetadataItem {
    let item = AVMutableMetadataItem()
    item.identifier = .commonIdentifierSoftware
    item.value = "Inline" as NSString
    item.dataType = kCMMetadataBaseDataType_UTF8 as String
    return item
  }

  private func waitForGroup(_ group: DispatchGroup) async {
    await withCheckedContinuation { continuation in
      group.notify(queue: DispatchQueue.global(qos: .userInitiated)) {
        continuation.resume()
      }
    }
  }

  private func finishWriting(_ writerBox: AssetWriterBox) async throws {
    try await withCheckedThrowingContinuation { continuation in
      writerBox.writer.finishWriting {
        switch writerBox.writer.status {
        case .completed:
          continuation.resume()
        case .cancelled:
          continuation.resume(throwing: CancellationError())
        case .failed:
          continuation.resume(throwing: writerBox.writer.error ?? VideoCompressionError.exportFailed)
        default:
          continuation.resume(throwing: VideoCompressionError.exportFailed)
        }
      }
    }
  }

  private func fileSize(for url: URL) -> Int64 {
    (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int64) ?? 0
  }

  /// Infinite for a video with no length, so it never counts as within a bitrate.
  private func estimatedBitrateMbps(fileSize: Int64, seconds: Double) -> Double {
    guard seconds > 0 else { return .infinity }
    return (Double(fileSize) * 8.0) / seconds / 1_000_000.0
  }

  /// `duration` in whole seconds, as videos are sent; `seconds` exact.
  private func loadMetadata(for asset: AVURLAsset) async throws -> (width: Int, height: Int, duration: Int, seconds: Double) {
    let box = PreparationAssetBox(asset)
    return try await TransferPreparation.withDeadline(seconds: 30, cancel: { box.asset.cancelLoading() }) { [self] in
      try await loadMetadataUnbounded(for: box.asset)
    }
  }

  private func loadMetadataUnbounded(for asset: AVURLAsset) async throws -> (width: Int, height: Int, duration: Int, seconds: Double) {
    let tracks = try await asset.loadTracks(withMediaType: .video)
    guard let track = tracks.first else { throw VideoCompressionError.invalidAsset }

    let naturalSize = try await track.load(.naturalSize)
    let preferredTransform = try await track.load(.preferredTransform)
    let transformedSize = naturalSize.applying(preferredTransform)

    let width = Int(abs(transformedSize.width.rounded()))
    let height = Int(abs(transformedSize.height.rounded()))
    guard width > 0, height > 0 else { throw VideoCompressionError.invalidAsset }

    let durationTime = try await asset.load(.duration)
    let seconds = CMTimeGetSeconds(durationTime)
    guard seconds.isFinite, seconds > 0 else { throw VideoCompressionError.invalidAsset }

    return (width: width, height: height, duration: Int(seconds.rounded()), seconds: seconds)
  }

  private func selectPreset(
    maxDimension: Int,
    targetMaxDimension: Int,
    compatiblePresets: [String]
  ) -> String? {
    if maxDimension <= targetMaxDimension {
      let preferredPresets = [
        AVAssetExportPresetHighestQuality,
        AVAssetExportPresetMediumQuality,
        AVAssetExportPresetLowQuality
      ]
      return preferredPresets.first { compatiblePresets.contains($0) }
    }

    let effectiveMaxDimension = min(maxDimension, targetMaxDimension)
    let preferredPresets: [String]
    if effectiveMaxDimension >= 1_280 {
      preferredPresets = [
        AVAssetExportPreset1280x720,
        AVAssetExportPreset960x540,
        AVAssetExportPresetMediumQuality,
        AVAssetExportPresetHighestQuality
      ]
    } else if effectiveMaxDimension >= 960 {
      preferredPresets = [
        AVAssetExportPreset960x540,
        AVAssetExportPreset640x480,
        AVAssetExportPresetMediumQuality,
        AVAssetExportPresetHighestQuality
      ]
    } else if effectiveMaxDimension >= 640 {
      preferredPresets = [
        AVAssetExportPreset640x480,
        AVAssetExportPresetMediumQuality,
        AVAssetExportPresetHighestQuality
      ]
    } else {
      preferredPresets = [
        AVAssetExportPresetMediumQuality,
        AVAssetExportPresetLowQuality,
        AVAssetExportPresetHighestQuality
      ]
    }

    return preferredPresets.first { compatiblePresets.contains($0) }
  }
}

final class PreparationAssetBox: @unchecked Sendable {
  let asset: AVURLAsset
  init(_ asset: AVURLAsset) { self.asset = asset }
}

private final class ExportSessionBox: @unchecked Sendable {
  let session: AVAssetExportSession

  init(_ session: AVAssetExportSession) {
    self.session = session
  }
}

private final class AssetWriterBox: @unchecked Sendable {
  let writer: AVAssetWriter

  init(_ writer: AVAssetWriter) {
    self.writer = writer
  }
}

private final class AssetReaderBox: @unchecked Sendable {
  let reader: AVAssetReader

  init(_ reader: AVAssetReader) {
    self.reader = reader
  }
}

private final class AssetReaderOutputBox: @unchecked Sendable {
  let output: AVAssetReaderOutput

  init(_ output: AVAssetReaderOutput) {
    self.output = output
  }
}

private final class AssetWriterInputBox: @unchecked Sendable {
  let input: AVAssetWriterInput

  init(_ input: AVAssetWriterInput) {
    self.input = input
  }
}

private final class TranscodeCancellationBox: @unchecked Sendable {
  private let lock = NSLock()
  private let reader: AssetReaderBox
  private let writer: AssetWriterBox
  private var cancelled = false
  private var completions: [@Sendable () -> Void] = []

  init(reader: AssetReaderBox, writer: AssetWriterBox) {
    self.reader = reader
    self.writer = writer
  }

  func cancel() {
    lock.lock()
    guard !cancelled else { lock.unlock(); return }
    cancelled = true
    let callbacks = completions
    completions.removeAll()
    lock.unlock()
    reader.reader.cancelReading()
    writer.writer.cancelWriting()
    for callback in callbacks { callback() }
  }

  func registerCompletion(_ callback: @escaping @Sendable () -> Void) {
    lock.lock()
    if cancelled {
      lock.unlock()
      callback()
    } else {
      completions.append(callback)
      lock.unlock()
    }
  }
}

/// Picks the pictures to send when they come straight from the track. Used on one queue.
private final class PictureFilter: @unchecked Sendable {
  private let interval: Double?
  private var next: Double?

  /// `maximumFrameRate`: evens a faster video out to it.
  init(maximumFrameRate: Int32?) {
    interval = maximumFrameRate.map { 1 / Double($0) }
  }

  func keeps(_ sample: CMSampleBuffer) -> Bool {
    // A gap in the track arrives as a sample without a picture.
    guard CMSampleBufferGetImageBuffer(sample) != nil else { return false }
    guard let interval else { return true }
    let time = CMSampleBufferGetPresentationTimeStamp(sample).seconds
    guard let next else {
      self.next = time + interval
      return true
    }
    guard time >= next - 0.001 else { return false }
    self.next = max(next + interval, time)
    return true
  }
}

private final class TranscodeFailureState: @unchecked Sendable {
  private let lock = NSLock()
  private var storedError: Error?

  var error: Error? {
    lock.lock()
    defer { lock.unlock() }
    return storedError
  }

  func setError(_ error: Error) {
    lock.lock()
    defer { lock.unlock() }
    if storedError == nil {
      storedError = error
    }
  }
}

private final class StreamCompletionState: @unchecked Sendable {
  private let lock = NSLock()
  private var completed = false

  var isCompleted: Bool {
    lock.lock()
    defer { lock.unlock() }
    return completed
  }

  func completeOnce(_ block: () -> Void) {
    let shouldRun: Bool
    lock.lock()
    if completed {
      shouldRun = false
    } else {
      completed = true
      shouldRun = true
    }
    lock.unlock()
    if shouldRun {
      block()
    }
  }
}
