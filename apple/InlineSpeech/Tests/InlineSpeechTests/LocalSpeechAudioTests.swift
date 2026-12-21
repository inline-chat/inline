import AVFoundation
import Foundation
import Testing
@testable import InlineSpeech

@Suite struct LocalSpeechAudioTests {
  /// The composer records 48 kHz mono AAC; models need 16 kHz mono Float32.
  @Test func decodesRecorderAACTo16kMono() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("local-speech-\(UUID()).m4a")
    defer { try? FileManager.default.removeItem(at: url) }
    let settings: [String: Any] = [
      AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 1,
    ]
    do {
      let file = try AVAudioFile(forWriting: url, settings: settings)
      let format = file.processingFormat
      let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48_000))
      buffer.frameLength = 48_000
      let channel = try #require(buffer.floatChannelData?[0])
      for i in 0 ..< 48_000 { channel[i] = 0.3 * sin(Float(i) * 2 * .pi * 440 / 48_000) }
      try file.write(from: buffer)
    }

    let samples = try LocalSpeechAudio.samples(from: url)
    // AAC priming/padding shifts length a little; one second should stay ~16k samples.
    #expect(abs(samples.count - 16_000) < 2_048)
    #expect(samples.contains { abs($0) > 0.1 })
  }

  @Test func rejectsUnreadableAudio() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("local-speech-\(UUID()).m4a")
    try Data("not audio".utf8).write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(throws: (any Error).self) { try LocalSpeechAudio.samples(from: url) }
  }
}
