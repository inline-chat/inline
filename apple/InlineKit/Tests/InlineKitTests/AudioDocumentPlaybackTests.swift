import AVFoundation
import Foundation
import GRDB
@testable import InlineAudioPlayback
import Testing
@testable import Auth
@testable import InlineKit

/// Audio files through the app's player: where they play from, and where they continue.
@MainActor
@Suite("Audio document playback", .serialized)
struct AudioDocumentPlaybackTests {
  @Test("an audio file that is not downloaded plays at once, and a second tap pauses the same stream")
  func streamsAtOnce() async throws {
    let fixture = try Fixture()
    defer { fixture.player.stop() }
    try fixture.toggle(1)
    try await waitUntil { fixture.center.isPlaying }
    #expect(fixture.openedStreams == [document(1).id])
    #expect(fixture.center.isStreaming)
    #expect(fixture.player.isCurrentAudioDocument(document(1), in: message(1)))

    try fixture.toggle(1)
    #expect(!fixture.center.isPlaying)
    // The download finished while it was paused, and the caller now has the file.
    let url = try audioFile()
    defer { try? FileManager.default.removeItem(at: url) }
    try fixture.toggle(1, fileURL: url)
    try await waitUntil { fixture.center.isPlaying }
    #expect(fixture.openedStreams == [document(1).id])
    #expect(fixture.streamEngine.loadCount == 1)
    #expect(fixture.fileEngine.loadCount == 0)

    fixture.player.stop()
    #expect(fixture.closedStreams == [document(1).id])
  }

  @Test("a downloaded file plays from disk, and one whose file is gone streams")
  func localFile() async throws {
    let fixture = try Fixture()
    defer { fixture.player.stop() }
    let url = try audioFile()
    try fixture.toggle(1, fileURL: url)
    #expect(fixture.center.sourceURL == url)
    #expect(fixture.openedStreams.isEmpty)
    fixture.player.stop()
    try FileManager.default.removeItem(at: url)
    try fixture.toggle(1, fileURL: url)
    #expect(fixture.openedStreams == [document(1).id])
  }

  @Test("without a stream the caller is told to download")
  func noStream() throws {
    let fixture = try Fixture()
    fixture.permitsStreams = false
    #expect(throws: AudioPlaybackError.self) { try fixture.toggle(1) }
    #expect(fixture.center.item == nil)
  }

  @Test("a long file continues where it was left, and a song starts over")
  func continues() async throws {
    let fixture = try Fixture()
    defer { fixture.player.stop() }
    fixture.streamEngine.duration = 3_600
    try fixture.toggle(1)
    fixture.streamEngine.currentTime = 1_200
    // Another file replaces it.
    try fixture.toggle(2)
    #expect(fixture.streamEngine.currentTime == 0)
    try fixture.toggle(1)
    #expect(fixture.streamEngine.currentTime == 1_200)
    fixture.streamEngine.onFinish?(3_600)
    #expect(fixture.center.item == nil)
    try fixture.toggle(1)
    #expect(fixture.streamEngine.currentTime == 0)

    fixture.player.stop()
    fixture.streamEngine.duration = 200
    try fixture.toggle(3)
    fixture.streamEngine.currentTime = 100
    fixture.player.stop()
    try fixture.toggle(3)
    #expect(fixture.streamEngine.currentTime == 0)
  }

  @Test("a failed stream reports an audio error, and its message can be opened while it plays")
  func failureAndNavigation() async throws {
    let fixture = try Fixture()
    let target = AudioPlaybackOpenTarget(peer: .thread(id: 44), chatId: 44, messageId: 1)
    try fixture.toggle(1)
    #expect(fixture.player.voiceNavigationAccount(for: target) != nil)
    #expect(fixture.player.isAudioSelected)
    #expect(!fixture.player.isVoiceSelected)
    fixture.streamEngine.onFailure?()
    try await waitUntil { fixture.player.playbackError != nil }
    #expect(fixture.player.playbackError?.contains("voice") == false)
    #expect(!fixture.player.isAudioSelected)
    #expect(fixture.player.voiceNavigationAccount(for: target) == nil)

    // The stream may not suit this file, so the next try downloads it; after that it may stream again.
    #expect(throws: AudioPlaybackError.self) { try fixture.toggle(1) }
    #expect(fixture.openedStreams == [document(1).id])
    try fixture.toggle(1)
    #expect(fixture.openedStreams == [document(1).id, document(1).id])
    fixture.player.stop()
  }
}

@MainActor
private final class Fixture {
  let fileEngine = FakeEngine(duration: 900)
  let streamEngine = FakeEngine(duration: 0)
  let center: AudioPlaybackCenter
  var permitsStreams = true
  private(set) var openedStreams: [Int64] = []
  private(set) var closedStreams: [Int64] = []
  private(set) var player: SharedAudioPlayer!

  init() throws {
    let initial = AuthSnapshot(
      status: .authenticated(AuthCredentials(userId: 7, token: "7:audio-test")), didHydrate: true
    )
    let cache = AuthSnapshotCache(initial: initial)
    let store = AuthStore(
      cache: cache, mocked: true, namespace: UUID().uuidString, readSnapshot: { @Sendable _, _, _ in initial }
    )
    let database = try AppDatabase(DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123")))
    center = AudioPlaybackCenter(
      engine: fileEngine, streamEngine: streamEngine,
      userDefaults: UserDefaults(suiteName: "AudioDocumentTests-\(UUID())")!,
      audioSession: InlineAudioSession(deactivate: {})
    )
    player = SharedAudioPlayer(
      center: center, auth: AuthHandle(cache: cache, store: store),
      audioStream: { [weak self] document, _ in
        guard let self, permitsStreams else { return nil }
        let id = document.id
        openedStreams.append(id)
        return AudioPlaybackStream(asset: AVURLAsset(url: URL(fileURLWithPath: "/tmp/stream.mp3"))) { [weak self] in
          self?.closedStreams.append(id)
        }
      },
      positions: MediaPlaybackPositionStore(database: database, accountId: { 7 })
    )
  }

  func toggle(_ id: Int64, fileURL: URL? = nil) throws {
    try player.toggleAudioDocumentPlayback(
      for: message(id), document: document(id), fileURLOverride: fileURL,
      presentation: AudioPlaybackPresentation(
        display: AudioPlaybackDisplay(title: "Episode.mp3"),
        openTarget: AudioPlaybackOpenTarget(peer: .thread(id: 44), chatId: 44, messageId: id)
      )
    )
  }
}

@MainActor
private final class FakeEngine: AudioStreamPlaybackEngine {
  var currentTime: TimeInterval = 0
  var duration: TimeInterval
  var isPlaying = false
  var playbackRate: Float = 1
  var volume: Float = 1
  var onFinish: ((TimeInterval) -> Void)?
  var onFailure: (() -> Void)?
  var onUpdate: (() -> Void)?
  private(set) var loadCount = 0
  private var stream: AudioPlaybackStream?

  init(duration: TimeInterval) { self.duration = duration }

  func load(contentsOf _: URL) throws {
    loadCount += 1
    currentTime = 0
  }

  func load(_ stream: AudioPlaybackStream) {
    loadCount += 1
    currentTime = 0
    self.stream = stream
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
    stream?.close()
    stream = nil
  }
}

/// The document ids are ones no other test stores, since a missing path is looked up by id.
private func document(_ id: Int64) -> DocumentInfo {
  DocumentInfo(document: Document(
    id: 9_000_000 + id, documentId: 9_100_000 + id, date: Date(timeIntervalSince1970: 1),
    fileName: "Episode \(id).mp3", mimeType: "audio/mpeg", size: 1_000
  ))
}

private func message(_ id: Int64) -> InlineKit.Message {
  InlineKit.Message(
    messageId: id, fromId: 7, date: Date(timeIntervalSince1970: 1), text: nil,
    peerUserId: nil, peerThreadId: 44, chatId: 44
  )
}

private func audioFile() throws -> URL {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("audio-\(UUID().uuidString).mp3")
  try Data([0]).write(to: url)
  return url
}

@MainActor
private func waitUntil(_ condition: () -> Bool) async throws {
  let deadline = ContinuousClock.now + .seconds(2)
  while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
  #expect(condition())
}
