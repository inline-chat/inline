@testable import Auth
import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("The connection of a session")
struct SessionLinkTests {
  @Test("V2 introduces itself with the token, V3 is signed in once open")
  func opens() async throws {
    try await TestRealtime.run(TestRealtime(.v2)) { #expect(await $0.server.tokens == ["1:mockToken"]) }
    try await TestRealtime.run(TestRealtime(.v3)) { #expect(await $0.server.tokens.isEmpty) }
  }

  @Test("states say connecting, then connected")
  func states() async throws {
    let test = TestRealtime(.v3, isReachable: false)
    var states = await test.realtime.connectionStates().makeAsyncIterator()
    #expect(await states.next() == .connecting)
    await test.server.setReachable(true)
    await test.device(.routeChanged)
    try await TestRealtime.run(test) { _ in
      var state = await states.next()
      while state == .updating { state = await states.next() }
      #expect(state == .connected)
    }
  }

  @Test("a dropped connection comes back, and a read it lost is asked again", arguments: [TestServer.Carrier.v2, .v3])
  func readSurvivesDrop(carrier: TestServer.Carrier) async throws {
    let asked = Gate()
    let test = TestRealtime(carrier)
    try await TestRealtime.run(test) { test in
      await test.server.answer { call in
        guard call.method == .getMe else { return nil }
        guard await asked.arrivals == 0 else { return .result(.getMe(.with { $0.user.id = 7 })) }
        await asked.pass()
        return .nothing
      }
      let call = Task { try await test.realtime.callRpcDirect(method: .getMe, input: .getMe(.init())) }
      #expect(await eventually { await asked.arrivals == 1 })
      await test.server.drop()
      let answer = try await call.value
      #expect(answer == .getMe(.with { $0.user.id = 7 }))
      #expect(await test.server.count(of: .getMe) == 2)
      #expect(await test.server.starts == 2)
      await asked.open()
    }
  }

  @Test("a change that may have run is never repeated")
  func mutationIsNotRepeated() async throws {
    let test = TestRealtime(.v3) { $0.method == .updateProfile ? .nothing : nil }
    try await TestRealtime.run(test) { test in
      let call = Task { try await test.realtime.callRpcDirect(method: .updateProfile, input: .updateProfile(.init())) }
      #expect(await eventually { await test.server.count(of: .updateProfile) == 1 })
      await test.server.drop()
      await #expect { _ = try await call.value } throws: { isUnknown($0) }
      #expect(await test.isOnline())
      #expect(await test.server.count(of: .updateProfile) == 1)
    }
  }

  @Test("a change whose answer nobody waits for any more may have run", arguments: [true, false])
  func abandonedMutation(timesOut: Bool) async throws {
    let test = TestRealtime(.v3) { $0.method == .deleteChat ? .nothing : nil }
    try await TestRealtime.run(test) { test in
      let call = Task {
        try await test.realtime.callRpcDirect(
          method: .deleteChat, input: .deleteChat(.init()), timeout: timesOut ? .milliseconds(100) : nil
        )
      }
      #expect(await eventually { await test.server.count(of: .deleteChat) == 1 })
      if !timesOut { call.cancel() }
      await #expect { _ = try await call.value } throws: { isUnknown($0) }
    }
  }

  @Test("a call the server did not take goes again under a new ID")
  func rejectedCallGoesAgain() async throws {
    let attempts = Gate()
    let test = TestRealtime(.v3) { call in
      guard call.method == .updateProfile else { return nil }
      await attempts.open()
      await attempts.pass()
      return await attempts.arrivals == 1 ? .rejected : .result(nil)
    }
    try await TestRealtime.run(test) { test in
      _ = try await test.realtime.callRpcDirect(method: .updateProfile, input: .updateProfile(.init()))
      #expect(await test.server.count(of: .updateProfile) == 2)
      let ids = await test.server.messageIDs
      #expect(Set(ids).count == ids.count)
    }
  }

  @Test("the server's error reaches the caller")
  func errorReachesCaller() async throws {
    let test = TestRealtime { call in
      call.method == .checkUsername ? .error(.with { $0.code = 400; $0.errorCode = .badRequest; $0.message = "no" }) : nil
    }
    try await TestRealtime.run(test) { test in
      await #expect {
        _ = try await test.realtime.callRpcDirect(method: .checkUsername, input: .checkUsername(.init()))
      } throws: { error in
        if case let .rpcError(code, message, status) = error as? RealtimeDirectRpcError {
          code == .badRequest && message == "no" && status == 400
        } else { false }
      }
    }
  }

  @Test("a call ends at its own deadline, and at its caller's wish")
  func callEnds() async throws {
    let test = TestRealtime(.v3) { $0.method == .getMe ? .nothing : nil }
    try await TestRealtime.run(test) { test in
      await #expect {
        _ = try await test.realtime.callRpcDirect(method: .getMe, input: .getMe(.init()), timeout: .milliseconds(50))
      } throws: { if case .timeout? = $0 as? RealtimeDirectRpcError { true } else { false } }
      let call = Task { try await test.realtime.callRpcDirect(method: .getMe, input: .getMe(.init())) }
      #expect(await eventually { await test.server.count(of: .getMe) == 2 })
      call.cancel()
      await #expect(throws: CancellationError.self) { _ = try await call.value }
    }
  }

  @Test("a piece of a file may take longer than any other answer", arguments: [TestServer.Carrier.v2, .v3])
  func slowUpload(carrier: TestServer.Carrier) async throws {
    let test = TestRealtime(carrier) { $0.method == .saveUploadPart ? .nothing : nil }
    try await TestRealtime.run(test) { test in
      let upload = Task {
        try await test.realtime.callRpcDirect(method: .saveUploadPart, input: .saveUploadPart(.init()), timeout: .seconds(60))
      }
      try await Task.sleep(for: .seconds(13))
      #expect(await test.server.starts == 1)
      #expect(await test.server.count(of: .saveUploadPart) == 1)
      upload.cancel()
      _ = await upload.result
    }
  }

  @Test("without a network a call fails at once")
  func offlineCallFails() async throws {
    try await TestRealtime.run(TestRealtime()) { test in
      await test.device(.network(false))
      #expect(await test.isOffline())
      await #expect {
        _ = try await test.realtime.callRpcDirect(method: .getMe, input: .getMe(.init()))
      } throws: { if case .notConnected? = $0 as? RealtimeDirectRpcError { true } else { false } }
    }
  }

  @Test("a call that never got a connection says so, not that the server is slow", arguments: [true, false])
  func neverConnected(reads: Bool) async throws {
    try await TestRealtime.run(TestRealtime(.v3, isReachable: false), online: false) { test in
      await #expect {
        _ = try await test.realtime.callRpcDirect(
          method: reads ? .getMe : .sendMessage,
          input: reads ? .getMe(.init()) : .sendMessage(.init()),
          timeout: .milliseconds(100)
        )
      } throws: { if case .notConnected? = $0 as? RealtimeDirectRpcError { true } else { false } }
    }
  }

  @Test("another route replaces the connection")
  func routeChange() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      await test.device(.routeChanged)
      #expect(await eventually { await test.server.starts == 2 })
      #expect(await test.isOnline())
    }
  }

  @Test("replies to file calls skip the line, and only they do")
  func transferReplies() async throws {
    let test = TestRealtime(.v3) { $0.method == .getMe ? .nothing : nil }
    try await TestRealtime.run(test) { test in
      let call = Task { try await test.realtime.callRpcDirect(method: .getMe, input: .getMe(.init())) }
      #expect(await eventually { await test.server.count(of: .getMe) == 1 })
      let session = try #require(await test.realtime.session)
      let id = try #require(await test.server.messageIDs.last)
      #expect(await !session.receiveTransferReply(.with { $0.rpcResult = .with { $0.reqMsgID = id + 1 } }))
      #expect(await !session.receiveTransferReply(.with { $0.pong = .with { $0.nonce = 1 } }))
      #expect(await session.receiveTransferReply(.with { $0.rpcResult = .with { $0.reqMsgID = id } }))
      let answer = try await call.value
      #expect(answer == nil)
    }
  }
}

@Suite("Letting go of a client")
struct ReleaseTests {
  private struct Remains {
    weak var realtime: RealtimeV2?
    weak var session: RealtimeSession?
  }

  @Test("a client nobody holds ends, whatever it was doing", arguments: ["online", "connecting", "starting"])
  func release(when: String) async throws {
    var remains = Remains()
    do {
      let server = TestServer(.v2, isReachable: when != "connecting")
      let store = TestStore.synced()
      let auth = Auth.mocked(authenticated: true)
      let realtime = RealtimeV2(transport: server, auth: auth.handle, applyUpdates: store, syncStorage: store)
      if when != "starting" { #expect(await eventually { await server.starts == 1 }) }
      if when == "online" { #expect(await eventually { await realtime.session?.isOnline == true }) }
      remains.realtime = realtime
      remains.session = await realtime.session
    }
    #expect(await eventually { remains.realtime == nil })
    #expect(await eventually { remains.session == nil })
  }
}

@Suite("Staying connected in the background")
struct RetentionTests {
  @Test("leaving the app closes the connection, coming back opens it")
  func leavingCloses() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      await test.leaveApp()
      #expect(await test.isOffline())
      #expect(await eventually { await !test.server.isConnected })
      await test.device(.foreground(true))
      #expect(await test.isOnline())
      #expect(await test.server.starts == 2)
    }
  }

  @Test("overlapping operations share a connection, which ends with the last")
  func operations() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      await test.leaveApp()
      #expect(await test.isOffline())
      let account = try test.auth.handle.beginAccountMutation()
      let (first, second) = (Gate(), Gate())
      let one = Task { try await test.realtime.withUserInitiatedConnection(accountToken: account) { _ in await first.pass() } }
      let two = Task { try await test.realtime.withUserInitiatedConnection(accountToken: account) { _ in await second.pass() } }
      #expect(await eventually { await first.arrivals == 1 })
      #expect(await eventually { await second.arrivals == 1 })
      await first.open()
      try await one.value
      #expect(await test.realtime.session?.isOnline == true)
      await second.open()
      try await two.value
      #expect(await test.isOffline())
      #expect(await test.server.starts == 2)
    }
  }

  @Test("an operation that cannot connect in time says so")
  func operationTimesOut() async throws {
    try await TestRealtime.run(TestRealtime(isReachable: false), online: false) { test in
      let account = try test.auth.handle.beginAccountMutation()
      await #expect {
        try await test.realtime.withUserInitiatedConnection(accountToken: account, timeout: .milliseconds(200)) { _ in }
      } throws: { if case .timeout? = $0 as? RealtimeDirectRpcError { true } else { false } }
    }
  }

  @Test("sends and media keep it open until they are done")
  func holds() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      let account = try test.auth.handle.beginAccountMutation()
      await test.realtime.setSendRetention(true)
      await test.realtime.setSendRetention(true)
      await test.realtime.setGridMediaRetention(eligible: true, accountToken: account)
      await test.leaveApp()
      await test.realtime.setSendRetention(false)
      try await Task.sleep(for: .milliseconds(50))
      #expect(await test.realtime.session?.isOnline == true)
      await test.realtime.setGridMediaRetention(eligible: false, accountToken: account)
      #expect(await test.isOffline())
      #expect(await test.server.starts == 1)
    }
  }

  @Test("one account's media does not keep the next account connected")
  func mediaEndsWithAccount() async throws {
    try await TestRealtime.run(TestRealtime(.v3)) { test in
      let account = try test.auth.handle.beginAccountMutation()
      await test.realtime.setGridMediaRetention(eligible: true, accountToken: account)
      await test.realtime.loggedOut()
      await test.realtime.resumeAfterLocalDataReset()
      #expect(await test.isOnline())
      await test.leaveApp()
      #expect(await test.isOffline())
    }
  }
}

func isUnknown(_ error: any Error) -> Bool {
  if case .commitOutcomeUnknown? = error as? RealtimeDirectRpcError { true } else { false }
}
