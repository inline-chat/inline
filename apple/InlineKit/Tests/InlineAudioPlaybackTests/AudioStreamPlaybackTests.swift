import AVFoundation
import Foundation
import Testing
@testable import InlineAudioPlayback

@MainActor
@Suite("Audio that plays while it downloads")
struct AudioStreamPlaybackTests {
  @Test("a stream and a local file each play through their own engine")
  func engineBySource() async throws {
    let fixture = Fixture()
    defer { fixture.center.close() }
    let stream = fixture.stream()
    try await fixture.play(stream, item: file(1))
    #expect(fixture.streamEngine.loadedStream === stream)
    #expect(fixture.fileEngine.loadCount == 0)
    #expect(fixture.center.isStreaming)
    #expect(fixture.center.sourceURL == nil)
    #expect(fixture.center.isPlaying)

    try await fixture.play(localURL, item: file(2))
    #expect(fixture.streamEngine.loadedStream == nil)
    #expect(fixture.closedStreams == 1)
    #expect(fixture.fileEngine.loadCount == 1)
    #expect(!fixture.center.isStreaming)
    #expect(fixture.center.sourceURL == localURL)

    // The engine that is no longer current has nothing to say about the new audio.
    fixture.streamEngine.onFailure?()
    fixture.streamEngine.onFinish?(100)
    #expect(fixture.center.item == file(2))
    #expect(fixture.center.isPlaying)
  }

  @Test("audio takes the sound from a video only once it can be heard")
  func startIsAnnouncedWhenAudible() async throws {
    let fixture = Fixture()
    defer { fixture.center.close() }
    var starts = 0
    fixture.center.didStartPlaying = { starts += 1 }
    fixture.streamEngine.isWaiting = true
    try await fixture.play(fixture.stream(), item: file(1))
    #expect(fixture.center.isPlaying)
    fixture.streamEngine.onUpdate?()
    #expect(starts == 0)

    fixture.streamEngine.isWaiting = false
    fixture.streamEngine.onUpdate?()
    #expect(starts == 1)
    // A stall and its recovery are not a new start.
    fixture.streamEngine.isWaiting = true
    fixture.streamEngine.onUpdate?()
    fixture.streamEngine.isWaiting = false
    fixture.streamEngine.onUpdate?()
    #expect(starts == 1)

    // Resumed, then paused before it could be heard, it takes nothing.
    fixture.center.pause()
    fixture.streamEngine.isWaiting = true
    try await fixture.start { try fixture.center.resume(completion: $0) }
    #expect(fixture.center.isPlaying)
    fixture.center.pause()
    fixture.streamEngine.isWaiting = false
    fixture.streamEngine.onUpdate?()
    #expect(starts == 1)

    // A local file is heard at once.
    try await fixture.play(localURL, item: file(2))
    #expect(starts == 2)
  }

  @Test("an unknown duration allows playing, and arrives later")
  func unknownDuration() async throws {
    let fixture = Fixture()
    defer { fixture.center.close() }
    fixture.streamEngine.isWaiting = true
    try await fixture.play(fixture.stream(), item: file(1), startTime: 90)
    #expect(fixture.center.isPlaying)
    #expect(fixture.center.isBuffering)
    #expect(fixture.center.duration == 0)
    #expect(fixture.center.currentTime == 90)
    #expect(!fixture.center.seek(to: 0.5))
    #expect(fixture.center.seek(toTime: 120))
    #expect(fixture.center.item == file(1))
    #expect(fixture.positions.isEmpty)

    fixture.streamEngine.isWaiting = false
    fixture.streamEngine.duration = 900
    fixture.streamEngine.onUpdate?()
    #expect(fixture.center.duration == 900)
    #expect(!fixture.center.isBuffering)
    #expect(fixture.center.seek(to: 0.5))
    #expect(fixture.center.currentTime == 450)
  }

  @Test("the second tap pauses and the third resumes, also once the file is complete")
  func repeatedTaps() async throws {
    let fixture = Fixture()
    defer { fixture.center.close() }
    try await fixture.play(fixture.stream(), item: file(1))
    try await fixture.start { try fixture.center.toggleCurrentPlayback(completion: $0) }
    #expect(!fixture.center.isPlaying)
    try await fixture.start {
      try fixture.center.toggleOrPlay(fileURL: localURL, item: file(1), presentation: presentation, completion: $0)
    }
    #expect(fixture.center.isPlaying)
    #expect(fixture.center.isStreaming)
    #expect(fixture.streamEngine.loadCount == 1)
    #expect(fixture.fileEngine.loadCount == 0)
    #expect(fixture.closedStreams == 0)
  }

  @Test("a stream that fails closes with a message about audio")
  func failure() async throws {
    let fixture = Fixture()
    try await fixture.play(fixture.stream(), item: file(1))
    fixture.streamEngine.duration = 900
    fixture.streamEngine.currentTime = 300
    fixture.streamEngine.onFailure?()
    #expect(fixture.center.item == nil)
    #expect(fixture.closedStreams == 1)
    #expect(fixture.positions.isEmpty)
    let error = try #require(fixture.center.playbackError)
    #expect(!error.contains("voice"))
  }

  @Test("a failure nobody waits for is reported once, with the audio that failed")
  func lateFailure() async throws {
    let fixture = Fixture()
    var failures: [AudioPlaybackItem] = []
    fixture.center.onFailure = { item, message in
      #expect(!message.isEmpty)
      failures.append(item)
    }
    try await fixture.play(fixture.stream(), item: file(1))
    fixture.streamEngine.onFailure?()
    fixture.streamEngine.onFailure?()
    #expect(failures == [file(1)])
  }

  @Test("a video viewer takes the media keys from paused audio, which takes them back when it resumes")
  func yieldsSystemControls() async throws {
    let fixture = Fixture()
    defer { fixture.center.close() }
    fixture.fileEngine.duration = 900
    try await fixture.play(localURL, item: file(1))
    let identity = try #require(fixture.center.remoteCommandIdentity)
    fixture.center.pause()
    #expect(fixture.center.remoteCommandIdentity != nil)
    fixture.center.yieldSystemControls()
    #expect(fixture.center.remoteCommandIdentity == nil)
    #expect(!fixture.center.handleRemoteCommand(.toggle, expectedIdentity: identity))
    #expect(!fixture.center.isPlaying)
    try await fixture.start { try fixture.center.resume(completion: $0) }
    #expect(fixture.center.remoteCommandIdentity != nil)
  }

  @Test("local audio starts where it was left, and a position past its end is ignored")
  func startTime() async throws {
    let fixture = Fixture()
    defer { fixture.center.close() }
    fixture.fileEngine.duration = 900
    try await fixture.play(localURL, item: file(1), startTime: 300)
    #expect(fixture.center.currentTime == 300)
    try await fixture.play(localURL, item: file(2), startTime: 1_000)
    #expect(fixture.center.currentTime == 0)
  }

  @Test("the position is reported on pause, before a replacement, on close and at the end")
  func positionReports() async throws {
    let fixture = Fixture()
    fixture.fileEngine.duration = 900
    try await fixture.play(localURL, item: file(1))
    fixture.fileEngine.currentTime = 100
    fixture.center.pause()
    #expect(fixture.positions == [.init(item: file(1), time: 100, duration: 900)])

    fixture.fileEngine.currentTime = 200
    try await fixture.play(fixture.stream(), item: file(2))
    #expect(fixture.positions.last == .init(item: file(1), time: 200, duration: 900))
    #expect(fixture.positions.count == 2)

    fixture.streamEngine.duration = 600
    fixture.streamEngine.currentTime = 50
    fixture.center.close()
    #expect(fixture.positions.last == .init(item: file(2), time: 50, duration: 600))

    try await fixture.play(localURL, item: file(1))
    fixture.fileEngine.currentTime = 0
    fixture.fileEngine.onFinish?(900)
    #expect(fixture.positions.last == .init(item: file(1), time: 900, duration: 900))
    #expect(fixture.positions.count == 4)
    #expect(fixture.center.item == nil)
  }

  @Test("the position is reported while playing with no progress on screen")
  func periodicReports() async throws {
    let fixture = Fixture()
    defer { fixture.center.close() }
    fixture.center.positionReportInterval = 0.02
    fixture.center.setProgressVisible(false)
    fixture.fileEngine.duration = 900
    try await fixture.play(localURL, item: file(1))
    fixture.fileEngine.currentTime = 42
    let deadline = ContinuousClock.now + .seconds(5)
    while !fixture.positions.contains(.init(item: file(1), time: 42, duration: 900)), ContinuousClock.now < deadline {
      try await Task.sleep(for: .milliseconds(10))
    }
    #expect(fixture.positions.contains(.init(item: file(1), time: 42, duration: 900)))
  }

  @Test("lost media services keep the last reported position")
  func mediaServicesReset() async throws {
    let fixture = Fixture()
    fixture.fileEngine.duration = 900
    try await fixture.play(localURL, item: file(1))
    fixture.fileEngine.currentTime = 100
    fixture.center.mediaServicesWereReset()
    #expect(fixture.center.item == nil)
    #expect(fixture.positions.isEmpty)
  }

  @Test("media keys reach audio files, with skipping and speed")
  func remoteCommands() async throws {
    let fixture = Fixture()
    defer { fixture.center.close() }
    func send(_ command: AudioPlaybackCenter.RemoteCommand) throws -> Bool {
      let identity = try #require(fixture.center.remoteCommandIdentity)
      return fixture.center.handleRemoteCommand(command, expectedIdentity: identity)
    }
    #expect(fixture.center.remoteCommandIdentity == nil)
    fixture.fileEngine.duration = 900
    try await fixture.play(localURL, item: file(1))
    let stale = try #require(fixture.center.remoteCommandIdentity)
    #expect(try send(.skip(15)))
    #expect(fixture.center.currentTime == 15)
    #expect(!fixture.center.handleRemoteCommand(.skip(15), expectedIdentity: stale))
    #expect(try send(.skip(-40)))
    #expect(fixture.center.currentTime == 0)
    #expect(try send(.rate(1.5)))
    #expect(fixture.center.playbackRate == 1.5)
    #expect(fixture.fileEngine.playbackRate == 1.5)
    #expect(try send(.pause))
    #expect(!fixture.center.isPlaying)
    #expect(try send(.stop))
    #expect(fixture.center.item == nil)
  }

  @Test("the real stream engine learns its duration and reaches a start position given before it loaded")
  func actualEngine() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("stream-\(UUID().uuidString).wav")
    defer { try? FileManager.default.removeItem(at: url) }
    try writeSilence(seconds: 4, to: url)
    let engine = AVPlayerPlaybackEngine()
    defer { engine.stop() }
    var closed = false
    engine.load(AudioPlaybackStream(asset: AVURLAsset(url: url), onClose: { closed = true }))
    engine.currentTime = 2
    #expect(engine.currentTime == 2)
    #expect(!engine.isPlaying)
    let deadline = ContinuousClock.now + .seconds(10)
    while engine.duration == 0, ContinuousClock.now < deadline {
      try await Task.sleep(for: .milliseconds(20))
    }
    #expect(abs(engine.duration - 4) < 0.1)
    #expect(abs(engine.currentTime - 2) < 0.1)
    // The newest of several seeks wins, and reports itself right away.
    for time in [0.5, 3, 1] as [TimeInterval] {
      engine.currentTime = time
      #expect(engine.currentTime == time)
    }
    try await Task.sleep(for: .milliseconds(300))
    #expect(abs(engine.currentTime - 1) < 0.1)
    engine.stop()
    #expect(closed)
    #expect(engine.duration == 0)
    #expect(engine.currentTime == 0)
    #expect(!engine.play())
  }
}

@Test("playback times gain hours only when they need them")
func playbackTimeLabels() {
  #expect(AudioPlaybackTime.label(65) == "1:05")
  #expect(AudioPlaybackTime.label(3_725) == "1:02:05")
  #expect(AudioPlaybackTime.label(.nan) == "0:00")
  #expect(AudioPlaybackTime.progressLabel(5, duration: 0) == "0:05")
  #expect(AudioPlaybackTime.progressLabel(5, duration: 65) == "0:05 / 1:05")
}

@MainActor
private final class Fixture {
  struct Position: Equatable {
    var item: AudioPlaybackItem
    var time: TimeInterval
    var duration: TimeInterval
  }

  let fileEngine = FakeEngine(duration: 900)
  let streamEngine = FakeEngine(duration: 0)
  let center: AudioPlaybackCenter
  private(set) var positions: [Position] = []
  private(set) var closedStreams = 0

  init() {
    center = AudioPlaybackCenter(
      engine: fileEngine, streamEngine: streamEngine,
      userDefaults: UserDefaults(suiteName: "AudioStreamPlaybackTests-\(UUID().uuidString)")!,
      audioSession: InlineAudioSession(deactivate: {})
    )
    center.onPosition = { [weak self] item, time, duration in
      self?.positions.append(Position(item: item, time: time, duration: duration))
    }
  }

  func stream() -> AudioPlaybackStream {
    AudioPlaybackStream(
      asset: AVURLAsset(url: URL(fileURLWithPath: "/tmp/stream.mp3")), onClose: { [weak self] in self?.closedStreams += 1 }
    )
  }

  func play(_ stream: AudioPlaybackStream, item: AudioPlaybackItem, startTime: TimeInterval = 0) async throws {
    try await start {
      try center.play(stream: stream, item: item, presentation: presentation, startTime: startTime, completion: $0)
    }
  }

  func play(_ url: URL, item: AudioPlaybackItem, startTime: TimeInterval = 0) async throws {
    try await start {
      try center.play(fileURL: url, item: item, presentation: presentation, startTime: startTime, completion: $0)
    }
  }

  func start(_ admit: (AudioPlaybackCenter.Completion?) throws -> Void) async throws {
    #if os(iOS)
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      do { try admit { continuation.resume(with: $0) } }
      catch { continuation.resume(throwing: error) }
    }
    #else
    try admit(nil)
    #endif
  }
}

@MainActor
private final class FakeEngine: AudioStreamPlaybackEngine {
  var currentTime: TimeInterval = 0
  var duration: TimeInterval
  var isPlaying = false
  var isWaiting = false
  var isBuffering: Bool { isPlaying && isWaiting }
  var isAudible: Bool { isPlaying && !isWaiting }
  var playbackRate: Float = 1
  var volume: Float = 1
  var onFinish: ((TimeInterval) -> Void)?
  var onFailure: (() -> Void)?
  var onUpdate: (() -> Void)?
  private(set) var loadCount = 0
  private(set) var loadedStream: AudioPlaybackStream?

  init(duration: TimeInterval) { self.duration = duration }

  func load(contentsOf _: URL) throws {
    loadCount += 1
    currentTime = 0
  }

  func load(_ stream: AudioPlaybackStream) {
    loadCount += 1
    currentTime = 0
    loadedStream = stream
  }

  func prepare() throws {}

  func play() -> Bool {
    isPlaying = true
    return true
  }

  func pause() { isPlaying = false }

  func stop() {
    isPlaying = false
    currentTime = 0
    loadedStream?.close()
    loadedStream = nil
  }
}

private let localURL = URL(fileURLWithPath: "/tmp/local-audio.mp3")
private let presentation = AudioPlaybackPresentation(display: AudioPlaybackDisplay(title: "Episode.mp3"))

private func file(_ messageID: Int64) -> AudioPlaybackItem {
  AudioPlaybackItem(kind: .audioFile, chatId: 1, messageId: messageID, mediaId: messageID)
}

private func writeSilence(seconds: Double, to url: URL) throws {
  let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 8_000, channels: 1))
  let frames = AVAudioFrameCount(seconds * format.sampleRate)
  let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
  buffer.frameLength = frames
  let file = try AVAudioFile(forWriting: url, settings: [
    AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 8_000, AVNumberOfChannelsKey: 1,
    AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
  ])
  try file.write(from: buffer)
}
