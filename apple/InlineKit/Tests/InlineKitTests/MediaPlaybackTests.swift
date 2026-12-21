import AVFoundation
import Foundation
import GRDB
import RealtimeV2
import Testing
import UniformTypeIdentifiers
@testable import InlineKit

@Suite("Media playback positions")
struct MediaPlaybackPositionTests {
  private static func key(_ kind: MediaPlaybackKey.Kind, message: Int64 = 5, media: Int64 = 9) -> MediaPlaybackKey {
    MediaPlaybackKey(kind: kind, chatId: 3, messageId: message, mediaId: media)!
  }

  @Test func songsStartOverAndLongRecordingsContinue() {
    func saved(_ kind: MediaPlaybackKey.Kind, _ time: Double, of duration: Double) -> Double? {
      MediaPlaybackPositionPolicy.position(kind: kind, time: time, duration: duration)?.time
    }
    #expect(saved(.audioFile, 120, of: 240) == nil)
    #expect(saved(.audioFile, 300, of: 9 * 60) == nil)
    #expect(saved(.audioFile, 300, of: 10 * 60) == 300)
    #expect(saved(.voice, 60, of: 4 * 60) == nil)
    #expect(saved(.voice, 60, of: 5 * 60) == 60)
    #expect(saved(.video, 10, of: 19) == nil)
    #expect(saved(.video, 10, of: 20) == 10)
    #expect(saved(.video, 4, of: 100) == nil)
    #expect(saved(.video, 96, of: 100) == nil)
    #expect(saved(.video, .nan, of: 100) == nil)
  }

  @Test func aMessageStillBeingSentHasNoPosition() {
    #expect(MediaPlaybackKey(kind: .video, chatId: 3, messageId: -4, mediaId: 9) == nil)
  }

  @Test @MainActor func positionsSurviveARestartAndStayWithTheirAccountAndFile() async throws {
    let database = try AppDatabase(DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123")))
    let store = MediaPlaybackPositionStore(database: database, accountId: { 7 })
    store.report(Self.key(.video), time: 42, duration: 100)
    store.report(Self.key(.video, message: 6), time: 30, duration: 100)
    // Near the end it starts over.
    store.report(Self.key(.video, message: 6), time: 98, duration: 100)
    try await database.dbWriter.write { _ in }

    let relaunched = MediaPlaybackPositionStore(database: database, accountId: { 7 })
    #expect(relaunched.position(for: Self.key(.video))?.time == 42)
    #expect(relaunched.position(for: Self.key(.video))?.fraction == 0.42)
    #expect(relaunched.position(for: Self.key(.video, message: 6)) == nil)
    // The message now carries another file.
    #expect(relaunched.position(for: Self.key(.video, media: 10)) == nil)
    #expect(MediaPlaybackPositionStore(database: database, accountId: { 8 }).position(for: Self.key(.video)) == nil)
    #expect(MediaPlaybackPositionStore(database: database, accountId: { nil }).position(for: Self.key(.video)) == nil)
  }

  @Test @MainActor func logoutRemovesPositionsAndOldOnesAreDropped() async throws {
    let database = try AppDatabase(DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123")))
    let count = MediaPlaybackPositionStore.maximumPositions + 5
    try await database.dbWriter.write { db in
      for index in 1 ... count {
        try MediaPlaybackPositionRecord(
          userId: 7, chatId: 3, messageId: Int64(index), mediaId: 9, position: 50, duration: 100,
          updatedAt: Date(timeIntervalSince1970: Double(index))
        ).save(db)
      }
    }
    let store = MediaPlaybackPositionStore(database: database, accountId: { 7 })
    #expect(store.position(for: Self.key(.video, message: Int64(count))) != nil)
    #expect(store.position(for: Self.key(.video, message: 1)) == nil)
    try await database.dbWriter.write { _ in }
    let kept = try await database.reader.read { try MediaPlaybackPositionRecord.fetchCount($0) }
    #expect(kept == MediaPlaybackPositionStore.maximumPositions)

    try await database.dbWriter.write { db in try AppDatabase.clearTables(db) }
    #expect(try await database.reader.read { try MediaPlaybackPositionRecord.fetchCount($0) } == 0)
  }

  @Test @MainActor func resettingForgetsPositionsHeldInMemory() async throws {
    let database = try AppDatabase(DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123")))
    let store = MediaPlaybackPositionStore(database: database, accountId: { 7 })
    store.report(Self.key(.video), time: 50, duration: 100)
    #expect(store.position(for: Self.key(.video)) != nil)
    // A logout empties the table; the same account signing in again must not get them back.
    try await database.dbWriter.write { db in try AppDatabase.clearTables(db) }
    store.reset()
    #expect(store.position(for: Self.key(.video)) == nil)
  }

  @Test func streamedAudioIsNamedByItsRealType() {
    #expect(AudioDocumentSupport.contentType(mimeType: "audio/mpeg", fileName: nil) == .mp3)
    #expect(AudioDocumentSupport.contentType(mimeType: "audio/x-m4a", fileName: "a.m4a")?.identifier == "com.apple.m4a-audio")
    #expect(AudioDocumentSupport.contentType(mimeType: "application/octet-stream", fileName: "Talk.WAV") == .wav)
    #expect(AudioDocumentSupport.contentType(mimeType: "application/pdf", fileName: "a.pdf") == nil)
  }
}

@Suite("Media video player", .serialized, .timeLimit(.minutes(1)))
struct MediaVideoPlayerTests {
  @Test @MainActor func playbackStartsAtTheRequestedTimeAndTheNewestSeekWins() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("player-\(UUID().uuidString).mp4")
    defer { try? FileManager.default.removeItem(at: file) }
    try await writeSlowVideo(to: file, seconds: 40)
    let player = MediaVideoPlayer(url: file, fallbackDuration: 40, startTime: 12)
    defer { player.stop() }
    var earliest = Double.infinity
    player.onUpdate = { [weak player] in
      guard let player, player.player.timeControlStatus == .playing else { return }
      earliest = min(earliest, player.player.currentTime().seconds)
    }
    #expect(player.currentTime == 12)
    player.play()
    #expect(player.isPlaying)
    try await wait { player.player.timeControlStatus == .playing && player.player.currentTime().seconds > 12 }
    #expect(earliest >= 11.9)

    player.pause()
    for target in stride(from: 1.0, through: 30.0, by: 1.0) { player.seek(toSeconds: target) }
    #expect(player.currentTime == 30)
    try await wait { abs(player.player.currentTime().seconds - 30) < 0.01 }
    #expect(!player.isPlaying)

    player.skip(by: 500)
    try await wait { player.isAtEnd }
    player.play()
    try await wait { player.player.timeControlStatus == .playing && player.player.currentTime().seconds < 5 }
  }

  @Test @MainActor func whereAVideoWasLeftIsKeptAndItsEndForgetsIt() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("player-\(UUID().uuidString).mp4")
    defer { try? FileManager.default.removeItem(at: file) }
    try await writeSlowVideo(to: file, seconds: 40)
    let database = try AppDatabase(DatabaseQueue(configuration: AppDatabase.makeConfiguration(passphrase: "123")))
    let key = try #require(MediaPlaybackKey(kind: .video, chatId: 3, messageId: 5, mediaId: 9))
    func open(_ store: MediaPlaybackPositionStore, at start: Double? = nil) -> MediaVideoPlayer {
      MediaVideoPlayer(
        url: file, stream: nil, fallbackDuration: 40, hasAudio: nil, position: key, startTime: start, positions: store
      )
    }

    /// The player itself is there, not only the pending seek `currentTime` reports.
    func landed(_ player: MediaVideoPlayer, at time: Double) -> Bool {
      player.player.currentItem?.status == .readyToPlay && abs(player.player.currentTime().seconds - time) < 0.01
    }
    func saved(_ store: MediaPlaybackPositionStore) -> Double? { store.position(for: key)?.time }

    let store = MediaPlaybackPositionStore(database: database, accountId: { 7 })
    let first = open(store, at: 12)
    try await wait { landed(first, at: 12) }
    #expect(saved(store) == nil)

    // Pausing saves.
    first.pause()
    #expect(saved(store).map { abs($0 - 12) < 0.01 } == true)

    // Playing saves every couple of seconds.
    first.play()
    try await wait { (saved(store) ?? 0) >= 12 + MediaPlaybackPositionStore.saveInterval }

    // Stopping saves too: a seek while paused is kept by the stop alone.
    first.pause()
    try await wait { first.player.timeControlStatus == .paused }
    // The player also saves when it sees the pause; let that run before the seek.
    try await Task.sleep(for: .milliseconds(200))
    first.seek(toSeconds: 30)
    try await wait { landed(first, at: 30) }
    #expect(saved(store).map { $0 < 29 } == true)
    first.stop()
    #expect(saved(store).map { abs($0 - 30) < 0.01 } == true)
    try await database.dbWriter.write { _ in }

    // After a relaunch it opens where it was left, and the seek there lands.
    let relaunched = MediaPlaybackPositionStore(database: database, accountId: { 7 })
    #expect(saved(relaunched).map { abs($0 - 30) < 0.01 } == true)
    let second = open(relaunched)
    defer { second.stop() }
    try await wait { landed(second, at: 30) }

    // Played to its end, it starts over next time.
    second.seek(toSeconds: 39)
    second.play()
    try await wait { second.isAtEnd }
    try await wait { relaunched.position(for: key) == nil }
    try await database.dbWriter.write { _ in }
    #expect(MediaPlaybackPositionStore(database: database, accountId: { 7 }).position(for: key) == nil)
  }
}

@Suite("Inline video playback")
struct InlineVideoPlaybackTests {
  @Test @MainActor func oneVideoPlaysAndItStaysUntilItLeaves() {
    func visible(_ fraction: Double, _ distance: Double) -> InlineVideoVisibility {
      InlineVideoVisibility(fraction: fraction, distanceFromCenter: distance)
    }
    let choose = InlineVideoPlayback.choose as ([(id: Int, visibility: InlineVideoVisibility)], Int?) -> Int?
    #expect(choose([(1, visible(1, 300)), (2, visible(0.9, 20))], nil) == 2)
    // A nearer one does not take over from the one playing.
    #expect(choose([(1, visible(0.5, 300)), (2, visible(1, 20))], 1) == 1)
    #expect(choose([(1, visible(0.3, 300)), (2, visible(1, 20))], 1) == 2)
    #expect(choose([(1, visible(0.5, 10))], nil) == nil)
    #expect(choose([], 1) == nil)
  }

  @Test func visibilityIsTheShareInsideTheViewport() {
    let viewport = CGRect(x: 0, y: 100, width: 400, height: 600)
    let half = InlineVideoVisibility(picture: CGRect(x: 0, y: 0, width: 200, height: 200), viewport: viewport)
    #expect(half == InlineVideoVisibility(fraction: 0.5, distanceFromCenter: 300))
    #expect(InlineVideoVisibility(picture: CGRect(x: 0, y: 800, width: 200, height: 200), viewport: viewport).fraction == 0)
    #expect(InlineVideoVisibility(picture: .zero, viewport: viewport).fraction == 0)
  }

  @MainActor private final class Host: InlineVideoHost {
    var inlineVideoItem: InlineVideoItem?
    var visibility: InlineVideoVisibility?
    var player: InlineVideoPlayer?
    var starts = 0
    init(_ id: Int64, distance: Double) {
      var message = Message(
        messageId: id, fromId: 1, date: Date(), text: nil, peerUserId: 2, peerThreadId: nil, chatId: 3
      )
      message.status = .sent
      var video = Video(id: id, videoId: id, date: Date())
      video.duration = 60
      inlineVideoItem = InlineVideoItem(video: VideoInfo(video: video), message: message)
      visibility = InlineVideoVisibility(fraction: 1, distanceFromCenter: distance)
    }
    /// How far the row moves between two looks at it, as while scrolling.
    var speed = 0.0
    func inlineVideoVisibility() -> InlineVideoVisibility? {
      guard let seen = visibility else { return nil }
      visibility = InlineVideoVisibility(fraction: seen.fraction, distanceFromCenter: seen.distanceFromCenter + speed)
      return seen
    }
    func inlineVideoDidStart(_ player: InlineVideoPlayer) { self.player = player; starts += 1 }
    func inlineVideoDidStop() { player = nil }
  }

  @Test(.timeLimit(.minutes(1))) @MainActor func aBusyListNeitherDelaysNorRushesTheChoice() async throws {
    var allowed = true
    let playback = InlineVideoPlayback(
      settleDelay: .milliseconds(20), isAllowed: { allowed },
      makeSource: { _ in InlineVideoSource(url: URL(fileURLWithPath: "/missing.mp4")) }, savedTime: { _ in nil }
    )
    let host = Host(1, distance: 10)
    // Nothing starts while the rows move.
    host.speed = 5
    playback.register(host)
    for _ in 0 ..< 30 { playback.setNeedsUpdate(); try await Task.sleep(for: .milliseconds(5)) }
    #expect(host.starts == 0)
    // Layout that goes on without moving the video does not put it off. The missing file can
    // fail before this looks, which ends the player again.
    host.speed = 0
    try await wait { playback.setNeedsUpdate(); return host.starts == 1 }

    // The user stopped its download, so it does not start one again until it was off screen.
    playback.skip(host)
    #expect(host.player == nil)
    playback.updateNow()
    #expect(host.player == nil)
    let seen = host.visibility
    host.visibility = nil
    playback.updateNow()
    host.visibility = seen
    playback.updateNow()
    #expect(host.player != nil)

    allowed = false
    NotificationCenter.default.post(name: .NSProcessInfoPowerStateDidChange, object: nil)
    #expect(host.player == nil)
  }

  @Test @MainActor func pausesScrollingAwayAndMissingSourcesMoveOn() {
    var allowed = true, tooLargeHasFile = false
    let playback = InlineVideoPlayback(
      settleDelay: .seconds(60), isAllowed: { allowed },
      makeSource: { $0.message.messageId == 1 && !tooLargeHasFile ? nil : InlineVideoSource(url: URL(fileURLWithPath: "/missing.mp4")) },
      savedTime: { _ in nil }
    )
    let tooLarge = Host(1, distance: 0), near = Host(2, distance: 10), far = Host(3, distance: 90)
    for host in [tooLarge, near, far] { playback.register(host) }
    playback.updateNow()
    #expect(tooLarge.player == nil && near.player != nil && far.player == nil)

    playback.pause(.viewer)
    playback.pause(.covered)
    #expect(near.player == nil)
    playback.resume(.viewer)
    playback.updateNow()
    #expect(near.player == nil)
    playback.resume(.covered)
    playback.updateNow()
    #expect(near.player != nil)

    near.visibility = nil
    playback.updateNow()
    #expect(near.player == nil && far.player != nil)
    playback.unregister(far)
    #expect(far.player == nil)

    // One that was too large plays once its file is here, without leaving the screen first.
    tooLargeHasFile = true
    playback.updateNow()
    #expect(tooLarge.player == nil)
    playback.register(tooLarge)
    playback.updateNow()
    #expect(tooLarge.player != nil)
    playback.unregister(tooLarge)

    near.visibility = InlineVideoVisibility(fraction: 1, distanceFromCenter: 0)
    playback.updateNow()
    #expect(near.player != nil)
    allowed = false
    playback.updateNow()
    #expect(near.player == nil)
  }
}

@MainActor private func wait(sourceLocation: SourceLocation = #_sourceLocation, _ condition: () -> Bool) async throws {
  let deadline = ContinuousClock.now.advanced(by: .seconds(20))
  while !condition() {
    guard ContinuousClock.now < deadline else { Issue.record("timed out", sourceLocation: sourceLocation); throw CancellationError() }
    try await Task.sleep(for: .milliseconds(10))
  }
}

/// A silent, tiny video at two frames a second, so a long one costs nothing to make.
private func writeSlowVideo(to url: URL, seconds: Int) async throws {
  let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
  let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 64,
  ])
  input.expectsMediaDataInRealTime = false
  let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: 64, kCVPixelBufferHeightKey as String: 64,
  ])
  writer.add(input)
  guard writer.startWriting() else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
  writer.startSession(atSourceTime: .zero)
  for frame in 0 ..< seconds * 2 {
    while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(2)) }
    var created: CVPixelBuffer?
    if let pool = adaptor.pixelBufferPool { CVPixelBufferPoolCreatePixelBuffer(nil, pool, &created) }
    guard let buffer = created, adaptor.append(buffer, withPresentationTime: CMTime(value: Int64(frame), timescale: 2))
    else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
  }
  input.markAsFinished()
  writer.endSession(atSourceTime: CMTime(value: Int64(seconds), timescale: 1))
  await writer.finishWriting()
  guard writer.status == .completed else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
}

@Suite("Video preloads")
struct VideoPreloadRetryTests {
  @Test func onlyFailuresThatMayPassAreTriedAgain() {
    func retry(_ error: any Error) -> Bool { FileDownloader.preloadMayRetry(after: error) }
    #expect(retry(CancellationError()))
    #expect(retry(URLError(.timedOut)))
    #expect(retry(RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 503)))
    #expect(retry(RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: nil, code: 500)))
    #expect(!retry(RealtimeDirectRpcError.rpcError(errorCode: .badRequest, message: nil, code: 400)))
    #expect(!retry(RealtimeDirectRpcError.rpcError(errorCode: .badRequest, message: nil, code: 404)))
    #expect(!retry(RealtimeDirectRpcError.notAuthorized))
    #expect(!retry(CocoaError(.fileReadUnknown)))
  }
}
