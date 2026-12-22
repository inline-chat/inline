import Foundation
import InlineKit
import InlineSharedSnapshot
import os
import RealtimeV2
import Testing
@testable import InlineShare

@MainActor
@Suite("Share model", .timeLimit(.minutes(1)))
struct ShareModelTests {
  private let transport = FakeTransport()
  private let preparer = FakePreparer()

  private func model(signedIn: Bool = true) -> ShareModel {
    let (transport, preparer) = (transport, preparer)
    return ShareModel(
      uploadsBeforeSend: true,
      makeTransport: { _ in transport },
      makePreparer: { _ in preparer },
      signIn: { signedIn }
    )
  }

  private func chat(_ id: Int64) -> SharedChat {
    SharedChat(
      id: id, title: "Chat \(id)", peerUserId: nil, peerThreadId: id, lastMessageDate: nil,
      pinned: nil, spaceName: nil, emoji: nil
    )
  }

  private func reading(_ files: [ShareFile] = [], texts: [String] = []) -> ShareContentReader.Reading {
    .init(content: ShareContent(files: files, texts: texts))
  }

  @Test("signed out: says so, and never connects")
  func signedOut() async {
    let model = model(signedIn: false)
    await model.start(with: reading(texts: ["hi"]))
    #expect(model.isSignedOut == true && !model.canSend)
    #expect(transport.now.connects == 0)
  }

  @Test("nothing to share: no connection")
  func empty() async {
    let model = model()
    await model.start(with: reading())
    #expect(model.content?.isEmpty == true && !model.canSend)
    #expect(transport.now.connects == 0)
  }

  @Test("a file that is too large is named, and the others go without it")
  func tooLarge() async throws {
    preparer.failures.withLockUnchecked { $0["b.jpg"] = [ShareError.tooLarge(name: "b.jpg", limit: 1_000)] }
    let model = model()
    await model.start(with: reading([.fake("a.jpg"), .fake("b.jpg")]))
    try await eventually("notice") { await model.notices.count == 1 }
    #expect(model.canSend)
    #expect(await model.send(caption: "", to: [chat(1)]) == [1])
    #expect(model.phase == .sent)
    #expect(transport.now.messages.count == 1 && transport.now.albums.isEmpty)
  }

  @Test("the only file being too large leaves nothing to send")
  func onlyFileTooLarge() async throws {
    preparer.failures.withLockUnchecked { $0["a.jpg"] = [ShareError.tooLarge(name: "a.jpg", limit: 1_000)] }
    let model = model()
    await model.start(with: reading([.fake("a.jpg")]))
    try await eventually("notice") { await !model.notices.isEmpty }
    #expect(!model.canSend)
  }

  @Test("an unreadable file can be left out")
  func leavesFileOut() async throws {
    let unreadable = ShareError.unreadable(name: "b.jpg")
    preparer.failures.withLockUnchecked { $0["b.jpg"] = [unreadable, unreadable, unreadable] }
    let model = model()
    await model.start(with: reading([.fake("a.jpg"), .fake("b.jpg")]))
    #expect(await model.send(caption: "", to: [chat(1)]).isEmpty)
    #expect(model.phase == .choosing)
    #expect(model.failure?.canRetry == true && model.failure?.canLeaveFileOut == true)

    #expect(await model.send(caption: "", to: [chat(1)], withoutFailedFile: true) == [1])
    #expect(transport.now.messages.count == 1)
  }

  @Test("a file the server refuses can be left out, a lost connection can't")
  func refusedFile() async throws {
    let refused = NativeMediaUploadError.rejected(code: .uploadFailureInvalidMedia, retryable: false)
    let offline = RealtimeDirectRpcError.notConnected
    transport.state.withLockUnchecked { $0.uploadFailures["b.jpg"] = [refused, refused, offline] }
    let model = model()
    await model.start(with: reading([.fake("a.jpg"), .fake("b.jpg")]))
    try await eventually("failed once") { transport.now.started.contains("b.jpg") }
    try await Task.sleep(for: .milliseconds(20))
    await model.send(caption: "", to: [chat(1)])
    #expect(model.failure?.canLeaveFileOut == true && model.failure?.message.contains("b.jpg") == true)
    await model.send(caption: "", to: [chat(1)])
    #expect(model.failure?.title == "Connection Error" && model.failure?.canLeaveFileOut == false)
  }

  @Test("a share that couldn't be set up says so at Send, and trying again works")
  func setupFails() async throws {
    let failures = OSAllocatedUnfairLock(initialState: 2)
    let (transport, preparer) = (transport, preparer)
    let model = ShareModel(
      uploadsBeforeSend: true,
      makeTransport: { _ in transport },
      makePreparer: { _ in preparer },
      makeWorkspace: {
        let fails = failures.withLock { count in count -= 1; return count >= 0 }
        if fails { throw CocoaError(.fileWriteOutOfSpace) }
        return try ShareWorkspace()
      },
      signIn: { true }
    )
    await model.start(with: reading([.fake("a.jpg")]))
    #expect(model.failure == nil && model.canSend)
    #expect(await model.send(caption: "", to: [chat(1)]).isEmpty)
    #expect(model.failure?.canRetry == true && model.phase == .choosing)
    #expect(await model.send(caption: "", to: [chat(1)]) == [1])
  }

  @Test("a partial failure says who has it")
  func partial() async throws {
    transport.state.withLockUnchecked { $0.sendFailures[2] = [RealtimeDirectRpcError.timeout] }
    let model = model()
    await model.start(with: reading(texts: ["hello"]))
    #expect(await model.send(caption: "note", to: [chat(1), chat(2)]) == [1])
    #expect(model.failure?.title == "Sent to 1 of 2 chats")
    #expect(await model.send(caption: "note", to: [chat(2)]) == [2])
    #expect(transport.now.messages.map(\.message) == ["note\n\nhello", "note\n\nhello"])
  }

  @Test("a server fault is told in plain words, and trying again works")
  func serverFault() async throws {
    transport.state.withLockUnchecked {
      $0.sendFailures[1] = [RealtimeDirectRpcError.rpcError(errorCode: .internalError, message: "Internal server error", code: 500)]
    }
    let model = model()
    await model.start(with: reading(texts: ["hello"]))
    #expect(await model.send(caption: "", to: [chat(1)]).isEmpty)
    #expect(model.failure?.canRetry == true && model.failure?.message.contains("server") == false)
    #expect(await model.send(caption: "", to: [chat(1)]) == [1])
    #expect(transport.now.messages.count == 1)
  }

  @Test("ending an unsent share drops its uploads")
  func end() async throws {
    let model = model()
    await model.start(with: reading([.fake("a.jpg")]))
    try await eventually("held") { transport.now.heldAtFinish == ["a.jpg"] }
    model.end()
    try await eventually("closed") { transport.now.closes == 1 }
    #expect(transport.now.canceled == ["a.jpg"] && transport.now.finished.isEmpty)
    #expect(await model.send(caption: "", to: [chat(1)]).isEmpty)
  }
}
