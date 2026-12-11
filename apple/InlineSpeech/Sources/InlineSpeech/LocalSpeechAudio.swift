import AVFoundation
import Foundation

/// Decodes any AVFoundation-readable recording into the 16 kHz mono Float32 samples the local models expect.
public enum LocalSpeechAudio {
  public static let sampleRate: Double = 16_000

  public static func samples(from url: URL) throws -> [Float] {
    let file = try AVAudioFile(forReading: url)
    let source = file.processingFormat
    guard let target = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: sampleRate,
      channels: 1,
      interleaved: false
    ) else { throw LocalSpeechError.invalidAudio }

    let frameCount = AVAudioFrameCount(file.length)
    guard frameCount > 0,
          let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: frameCount)
    else { throw LocalSpeechError.invalidAudio }
    try file.read(into: input)

    if source.sampleRate == sampleRate, source.channelCount == 1, source.commonFormat == .pcmFormatFloat32,
       let channel = input.floatChannelData?[0]
    {
      return Array(UnsafeBufferPointer(start: channel, count: Int(input.frameLength)))
    }

    guard let converter = AVAudioConverter(from: source, to: target) else { throw LocalSpeechError.invalidAudio }
    let capacity = AVAudioFrameCount((Double(input.frameLength) * sampleRate / source.sampleRate).rounded(.up)) + 1024
    guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else {
      throw LocalSpeechError.invalidAudio
    }

    nonisolated(unsafe) var consumed = false
    var conversionError: NSError?
    let status = converter.convert(to: output, error: &conversionError) { _, outStatus in
      if consumed {
        outStatus.pointee = .endOfStream
        return nil
      }
      consumed = true
      outStatus.pointee = .haveData
      return input
    }
    if status == .error { throw conversionError ?? LocalSpeechError.invalidAudio }
    guard let channel = output.floatChannelData?[0] else { throw LocalSpeechError.invalidAudio }
    return Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
  }
}

public enum LocalSpeechError: LocalizedError, Equatable {
  case invalidAudio
  case unsupportedSystem
  case unsupportedLanguage(String)
  case emptyTranscript
  case modelUnavailable(String)

  public var errorDescription: String? {
    switch self {
    case .invalidAudio: "This recording could not be read."
    case .unsupportedSystem: "On-device transcription with this model needs a newer macOS."
    case let .unsupportedLanguage(language): "This model can't transcribe \(language) on this Mac."
    case .emptyTranscript: "No speech was recognized. Try again or record another dictation."
    case let .modelUnavailable(reason): "The speech model isn't available: \(reason)"
    }
  }
}
