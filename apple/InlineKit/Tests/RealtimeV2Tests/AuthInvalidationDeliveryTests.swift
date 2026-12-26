@testable import Auth
import Foundation
import InlineProtocol
import struct RealtimeCore.CoreConfig
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("Account-scoped revocation delivery", .serialized)
struct AuthInvalidationDeliveryTests {
  @Test("a queued notification cannot sign out a same-user replacement login", arguments: [false, true])
  func delayedNotificationPreservesReplacement(native: Bool) async throws {
    let fixture = try await fixture(native: native)
    let test = await session(auth: fixture.auth, .v3)
    defer { test.close() }
    #expect(await eventually { await test.session.isOnline })

    let lease = try fixture.auth.handle.beginAccountMutation()
    let receipt = try fixture.auth.handle.makeInvalidationReceipt()
    await test.server.emit(.authInvalidated(receipt))
    #expect(await eventually { await test.receipts.value != nil })
    let forwarded = try #require(await test.receipts.value)
    #expect(forwarded == receipt)

    let center = NotificationCenter()
    let (notifications, continuation) = AsyncStream<AuthInvalidationReceipt>.makeStream()
    let observer = center.addObserver(forName: .realtimeV2AuthInvalidated, object: nil, queue: nil) { notification in
      if let receipt = notification.object as? AuthInvalidationReceipt { continuation.yield(receipt) }
    }
    defer { center.removeObserver(observer); continuation.finish() }
    // Exercise the real publisher, then delay the platform's notification task until a new
    // same-user login has completed. Account generation alone deliberately cannot catch this.
    #expect(RealtimeAuthInvalidationNotification.post(forwarded, auth: fixture.auth.handle, center: center))
    if native {
      var replacement = fixture.credentials
      replacement.accountSessionId += 1
      replacement.permanent = try key(byte: 7)
      try await fixture.auth.handle.saveInlineProtocolCredentials(replacement)
    } else {
      try await fixture.auth.saveCredentials(token: "1:replacement", userId: 1)
    }
    let replacement = fixture.auth.handle.snapshot()
    // Same-user credential replacement intentionally preserves ordinary account work. The
    // revocation fence must therefore compare credential identity as well as this generation.
    try fixture.auth.handle.validateAccountMutation(lease)
    var iterator = notifications.makeAsyncIterator()
    let delivered = try #require(await iterator.next())

    // This is the same atomic durable logout admission used by both platform owners.
    #expect(try fixture.auth.beginLogoutSynchronously(ifCurrent: delivered) == nil)
    #expect(fixture.auth.handle.snapshot() == replacement)
    #expect(fixture.auth.handle.isLoggedIn())
    #expect(!fixture.auth.handle.hasPendingAccountTransition())
    #expect(await test.session.isOnline)
  }

  @Test("a delayed V2 server revocation retains the bearer actually sent in connectionInit")
  func v2HandshakeReceiptSurvivesDeferredServerReply() async throws {
    let auth = Auth.mocked(authenticated: true)
    let original = try auth.handle.makeInvalidationReceipt()
    let test = await session(auth: auth, .v2)
    defer { test.close() }
    #expect(await eventually { await test.session.isOnline })
    #expect(await test.server.tokens == ["1:mockToken"])
    try await auth.saveCredentials(token: "1:replacement", userId: 1)

    await test.server.emit(.connectionError(.with { $0.reason = .sessionRevoked }))
    #expect(await eventually { await test.receipts.value != nil })
    let forwarded = try #require(await test.receipts.value)
    #expect(forwarded == original)
    #expect(!RealtimeAuthInvalidationNotification.post(forwarded, auth: auth.handle, center: NotificationCenter()))
    #expect(try auth.beginLogoutSynchronously(ifCurrent: forwarded) == nil)
    #expect(auth.handle.token() == "1:replacement")
    #expect(!auth.handle.hasPendingAccountTransition())
  }

  @Test("current revocation still closes durable login admission after temporary key rotation", arguments: [false, true])
  func genuineRevocationStillLogsOut(native: Bool) async throws {
    let fixture = try await fixture(native: native)
    let receipt = try fixture.auth.handle.makeInvalidationReceipt()
    var rotated = fixture.credentials
    rotated.temporary = try key(byte: 9, temporary: true)
    try await fixture.auth.handle.saveInlineProtocolCredentials(rotated)
    let test = await session(auth: fixture.auth, .v3)
    defer { test.close() }
    #expect(await eventually { await test.session.isOnline })

    let center = NotificationCenter()
    let (notifications, continuation) = AsyncStream<AuthInvalidationReceipt>.makeStream()
    let observer = center.addObserver(forName: .realtimeV2AuthInvalidated, object: nil, queue: nil) { notification in
      if let receipt = notification.object as? AuthInvalidationReceipt { continuation.yield(receipt) }
    }
    defer { center.removeObserver(observer); continuation.finish() }
    await test.server.emit(.authInvalidated(receipt))
    #expect(await eventually { await test.receipts.value != nil })
    let forwarded = try #require(await test.receipts.value)
    #expect(RealtimeAuthInvalidationNotification.post(forwarded, auth: fixture.auth.handle, center: center))
    var iterator = notifications.makeAsyncIterator()
    let delivered = try #require(await iterator.next())
    let admittedFence = try fixture.auth.beginLogoutSynchronously(ifCurrent: delivered)
    let fence = try #require(admittedFence)
    #expect(fixture.auth.getCurrentLogoutFence() == fence)
    #expect(fixture.auth.handle.hasPendingLogout())
    #expect(throws: AuthStorageError.self) { try fixture.auth.handle.beginAccountMutation() }
    #expect(try fixture.auth.beginLogoutSynchronously(ifCurrent: delivered) == nil)
  }

  private func fixture(native: Bool) async throws -> (auth: Auth, credentials: InlineProtocolSessionCredentials) {
    let auth = Auth.mocked(authenticated: true)
    let source = try #require({ () -> AuthCredentials? in
      if case let .authenticated(source) = auth.handle.snapshot().status { return source }
      return nil
    }())
    let credentials = InlineProtocolSessionCredentials(
      userId: source.userId, accountSessionId: 42, permanent: try key(byte: 2),
      temporary: try key(byte: 3, temporary: true)
    )
    if native {
      try await auth.handle.saveInlineProtocolCredentials(credentials)
    } else {
      try await auth.handle.stageLegacyProtocolUpgrade(credentials.permanent, for: source)
      try await auth.handle.commitLegacyProtocolUpgrade(credentials, for: source)
    }
    return (auth, credentials)
  }

  private func key(byte: UInt8, temporary: Bool = false) throws -> InlineProtocolAuthorization {
    let bytes = [UInt8](repeating: byte, count: 256)
    return try .init(
      key: bytes, keyID: InlineSecureTransport.authKeyID(bytes), serverSalt: 7,
      temporary: temporary, expiresAt: temporary ? 2_000_000_000 : nil
    )
  }

  private func session(auth: Auth, _ carrier: TestServer.Carrier) async -> SessionUnderTest {
    let server = TestServer(carrier)
    let receipts = ReceiptProbe()
    let store = TestStore()
    var config = CoreConfig()
    config.sync.isEnabled = false
    let session = RealtimeSession(
      owner: TransactionOwner(accountID: auth.handle.userId() ?? 0, generation: 1),
      config: config,
      facts: [.signedIn(true)],
      dependencies: .init(
        transport: server, auth: auth.handle, applyUpdates: store, syncStorage: store,
        statusChanged: { _ in },
        received: { event in
          if case let .authInvalidated(receipt) = event { await receipts.record(receipt) }
        }
      )
    )
    let reader = Task {
      for await event in server.events { await session.receive(event) }
    }
    await session.start()
    return SessionUnderTest(server: server, session: session, receipts: receipts, reader: reader)
  }
}

private struct SessionUnderTest: Sendable {
  let server: TestServer
  let session: RealtimeSession
  let receipts: ReceiptProbe
  let reader: Task<Void, Never>

  func close() {
    Task {
      await session.end(.terminating)
      reader.cancel()
    }
  }
}

private actor ReceiptProbe {
  private(set) var value: AuthInvalidationReceipt?
  func record(_ receipt: AuthInvalidationReceipt) { value = receipt }
}
