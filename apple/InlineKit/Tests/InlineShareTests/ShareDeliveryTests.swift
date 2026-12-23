import Foundation
import InlineKit
import InlineProtocol
import os
import RealtimeV2
import Testing
@testable import InlineShare

@Suite("Share delivery", .timeLimit(.minutes(1)))
struct ShareDeliveryTests {
  private let transport = FakeTransport()
  private let preparer = FakePreparer()

  private func delivery(_ files: [ShareFile], early: Bool = true, transport: FakeTransport? = nil) -> ShareDelivery {
    ShareDelivery(files: files, transport: transport ?? self.transport, preparer: preparer, uploadsBeforeSend: early)
  }

  @Test("files upload while the person picks a chat, and none finishes before Send")
  func uploadsBeforeSend() async throws {
    let delivery = delivery([.fake("a.jpg"), .fake("b.jpg")])
    await delivery.start()
    try await eventually("both held") { transport.now.heldAtFinish == ["a.jpg", "b.jpg"] }
    #expect(transport.now.finished.isEmpty)
    #expect(transport.now.messages.isEmpty && transport.now.albums.isEmpty)

    try await delivery.send(text: "hi", to: [.thread(1)])
    #expect(Set(transport.now.finished) == ["a.jpg", "b.jpg"])
    #expect(transport.now.started.count == 2, "Send takes the running uploads over")
  }

  @Test("with early uploads off, files are prepared but nothing leaves the phone before Send")
  func waitsForSend() async throws {
    let delivery = delivery([.fake("a.jpg")], early: false)
    await delivery.start()
    try await Task.sleep(for: .milliseconds(60))
    #expect(transport.now.started.isEmpty)
    try await delivery.send(text: nil, to: [.thread(1)])
    #expect(transport.now.finished == ["a.jpg"])
    #expect(transport.now.heldAtFinish.isEmpty, "a small file goes up in one request")
  }

  @Test("several files go as one album, photos and videos first, the text on the first")
  func album() async throws {
    let delivery = delivery([.fake("paper.pdf", .document), .fake("a.jpg"), .fake("clip.mov", .video)])
    try await delivery.send(text: "caption", to: [.thread(1)])
    let album = try #require(transport.now.albums.first)
    #expect(transport.now.albums.count == 1 && transport.now.messages.isEmpty)
    #expect(album.groupedID != 0)
    #expect(album.items.map(\.message) == ["caption", "", ""])
    #expect(album.items.map(\.kindName) == ["photo", "video", "document"])
    #expect(Set(album.items.map(\.randomID)).count == 3)
  }

  @Test("more than ten files split into albums, a leftover goes alone")
  func splitsAlbums() async throws {
    let delivery = delivery((0 ..< 21).map { .fake("\($0).jpg") })
    try await delivery.send(text: nil, to: [.thread(1)])
    #expect(transport.now.albums.map(\.items.count) == [10, 10])
    #expect(Set(transport.now.albums.map(\.groupedID)).count == 2)
    #expect(transport.now.messages.count == 1)
  }

  @Test("a share bigger than the server takes at once goes up in turns", arguments: [ShareFileKind.photo, .video])
  func uploadLimit(kind: ShareFileKind) async throws {
    let delivery = delivery((0 ..< 30).map { .fake("\($0).bin", kind) })
    await delivery.start()
    try await eventually("held") { transport.now.heldAtFinish.count >= (kind == .video ? 6 : 12) }
    try await Task.sleep(for: .milliseconds(80))
    #expect(transport.now.active == ShareDelivery.maximumUploads, "a video's thumbnail counts too")

    try await delivery.send(text: nil, to: [.thread(1)])
    #expect(transport.now.mostActive <= ShareDelivery.maximumUploads)
    #expect(transport.now.albums.map(\.items.count) == [10, 10, 10])
  }

  @Test("files are prepared one at a time")
  func preparesInTurn() async throws {
    let delivery = delivery((0 ..< 6).map { .fake("\($0).jpg") })
    try await delivery.send(text: nil, to: [.thread(1)])
    #expect(preparer.running.withLock { $0.most } == 1)
  }

  @Test("a file that failed waits for the one being prepared when Send tries it again")
  func preparesInTurnAfterFailure() async throws {
    preparer.failures.withLockUnchecked { $0["a.jpg"] = [CocoaError(.fileReadUnknown)] }
    preparer.slow.withLock { $0 = ["b.mov"] }
    let delivery = delivery([.fake("a.jpg"), .fake("b.mov", .video)])
    await delivery.start()
    try await eventually("a failed, b is being prepared") { preparer.started.withLock { $0 } == ["a.jpg", "b.mov"] }

    async let sent: Void = delivery.send(text: nil, to: [.thread(1)])
    try await Task.sleep(for: .milliseconds(50))
    #expect(preparer.started.withLock { $0.count } == 2)
    preparer.slow.withLock { $0 = [] }
    try await sent
    #expect(preparer.running.withLock { $0.most } == 1)
    #expect(preparer.started.withLock { $0 } == ["a.jpg", "b.mov", "a.jpg"])
    #expect(transport.now.albums.count == 1)
  }

  @Test("each file uploads once, whatever the number of chats")
  func uploadsOnce() async throws {
    let delivery = delivery([.fake("a.jpg")])
    try await delivery.send(text: "x", to: [.thread(1), .thread(2), .thread(3)])
    #expect(transport.now.started == ["a.jpg"])
    #expect(Set(transport.now.messages.map(\.peerID.chatNumber)) == [1, 2, 3])
    #expect(Set(transport.now.messages.map(\.randomID)).count == 3)
  }

  @Test("a file that fails sends nothing to anyone, and trying again uploads only that file")
  func failedFile() async throws {
    let offline = RealtimeDirectRpcError.notConnected
    transport.state.withLockUnchecked { $0.uploadFailures["b.jpg"] = [offline, offline] }
    let delivery = delivery([.fake("a.jpg"), .fake("b.jpg")])
    await delivery.start()
    // The first failure, before Send, is nobody's business: Send has another go.
    try await eventually("failed once") { transport.now.started.count { $0 == "b.jpg" } == 1 }
    try await Task.sleep(for: .milliseconds(20))
    await #expect(throws: ShareDeliveryError.self) { try await delivery.send(text: nil, to: [.thread(1)]) }
    #expect(transport.now.albums.isEmpty && transport.now.messages.isEmpty)

    try await delivery.send(text: nil, to: [.thread(1)])
    #expect(transport.now.albums.count == 1)
    #expect(transport.now.started.count { $0 == "a.jpg" } == 1)
  }

  @Test("trying again after some chats failed sends only what is missing, with the same ids")
  func partialFailure() async throws {
    transport.state.withLockUnchecked { $0.sendFailures[2] = [RealtimeDirectRpcError.timeout] }
    let delivery = delivery([])
    let chats: [ShareDelivery.Destination] = [.thread(1), .thread(2)]
    do {
      try await delivery.send(text: "hello", to: chats)
      Issue.record("expected a failure")
    } catch let error as ShareDeliveryError {
      #expect(error.delivered == [1])
      #expect(error.undelivered == [2])
    }
    try await delivery.send(text: "hello", to: chats)
    #expect(transport.now.messages.map(\.peerID.chatNumber).sorted() == [1, 2])
  }

  @Test("a chat that has everything gets it again only with another caption")
  func newCaption() async throws {
    let delivery = delivery([.fake("a.jpg")])
    for text in ["one", "one", "two"] { try await delivery.send(text: text, to: [.thread(1)]) }
    #expect(transport.now.messages.map(\.message) == ["one", "two"])
    #expect(Set(transport.now.messages.map(\.randomID)).count == 2)
    #expect(transport.now.started == ["a.jpg"])
  }

  @Test("a retried message keeps its random id")
  func stableIDs() {
    let messages = ShareMessages(peer: Peer.thread(id: 1).toInputPeer(), fileCount: 0)
    guard case let .single(first)? = messages.messages(text: "a", media: []).first,
          case let .single(second)? = messages.messages(text: "a", media: []).first
    else { return #expect(Bool(false)) }
    #expect(first.randomID == second.randomID && first.randomID != 0)
  }

  @Test("cancelling drops every unfinished upload and closes the connection")
  func cancel() async throws {
    let delivery = delivery([.fake("a.jpg"), .fake("clip.mov", .video)])
    await delivery.start()
    try await eventually("held") { transport.now.heldAtFinish == ["a.jpg", "clip.mov", "thumbnail"] }
    await delivery.end()
    #expect(Set(transport.now.canceled) == ["a.jpg", "clip.mov", "thumbnail"])
    #expect(transport.now.finished.isEmpty)
    #expect(transport.now.closes == 1)
  }

  @Test("cancelling also drops an upload that had failed, and files still waiting for their turn")
  func cancelAfterFailure() async throws {
    transport.state.withLockUnchecked { $0.uploadFailures["0.jpg"] = [RealtimeDirectRpcError.notConnected] }
    let files = (0 ..< 20).map { ShareFile.fake("\($0).jpg") }
    let delivery = delivery(files)
    await delivery.start()
    try await eventually("held") { transport.now.heldAtFinish.count == ShareDelivery.maximumUploads }
    await delivery.end()
    #expect(transport.now.discarded.contains("share:\(files[0].id.uuidString)"))
    #expect(transport.now.active == 0 && transport.now.finished.isEmpty && transport.now.closes == 1)
  }

  @Test("cancelling while sending ends the send")
  func cancelWhileSending() async throws {
    transport.state.withLockUnchecked { $0.uploadFailures = [:] }
    let slow = FakePreparer()
    let delivery = ShareDelivery(
      files: (0 ..< 50).map { .fake("\($0).jpg") }, transport: transport, preparer: slow, uploadsBeforeSend: true
    )
    let send = Task { try await delivery.send(text: nil, to: [.thread(1)]) }
    try await Task.sleep(for: .milliseconds(20))
    send.cancel()
    await delivery.end()
    await #expect(throws: CancellationError.self) { try await send.value }
    #expect(transport.now.albums.isEmpty)
  }

  @Test("a video names its thumbnail when it finishes, or before it starts on older servers")
  func thumbnails() async throws {
    let delivery = delivery([.fake("clip.mov", .video)])
    try await delivery.send(text: nil, to: [.thread(1)])
    #expect(transport.now.thumbnails["clip.mov"] == "file-thumbnail")

    let older = FakeTransport(acceptsThumbnailAtFinish: false)
    let second = self.delivery([.fake("clip.mov", .video)], transport: older)
    await second.start()
    try await Task.sleep(for: .milliseconds(60))
    #expect(older.now.started.isEmpty, "its thumbnail couldn't be taken back")
    try await second.send(text: nil, to: [.thread(1)])
    #expect(older.now.started == ["thumbnail", "clip.mov"])
    #expect(older.now.thumbnails["clip.mov"] == "file-thumbnail")
  }

  @Test("a video goes without a thumbnail that failed")
  func thumbnailFails() async throws {
    let older = FakeTransport(acceptsThumbnailAtFinish: false)
    older.state.withLockUnchecked { $0.uploadFailures["thumbnail"] = [RealtimeDirectRpcError.timeout] }
    let delivery = delivery([.fake("clip.mov", .video)], transport: older)
    try await delivery.send(text: nil, to: [.thread(1)])
    #expect(older.now.messages.count == 1)
  }

  @Test("progress starts at the files and ends with sending")
  func progress() async throws {
    let seen = OSAllocatedUnfairLock<[ShareProgress]>(initialState: [])
    let delivery = ShareDelivery(
      files: [.fake("a.jpg"), .fake("b.jpg")], transport: transport, preparer: preparer, uploadsBeforeSend: false,
      onProgress: { progress in seen.withLock { $0.append(progress) } }
    )
    try await delivery.send(text: nil, to: [.thread(1)])
    let stages = seen.withLock { $0.map(\.stage) }
    #expect(stages.first == .preparing(.photo))
    #expect(stages.last == .sending)
    #expect(seen.withLock { $0.allSatisfy { (0 ... 1).contains($0.fraction) } })
  }
}

private extension InputMultiMediaItem {
  var kindName: String {
    switch media.media {
    case .photo: "photo"
    case .video: "video"
    case .document: "document"
    default: "none"
    }
  }
}
