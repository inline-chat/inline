import AsyncAlgorithms
@testable import Auth
import Foundation
import InlineProtocol
@testable import RealtimeV2
import Testing

@Suite("Losing a V3 connection's authorization", .serialized, .timeLimit(.minutes(1)))
struct AuthorizationLossTests {
  @Test("a key the server no longer knows only disconnects, and the user stays signed in")
  func onlyDisconnects() async throws {
    let auth = Auth.mocked(authenticated: true)
    let userID = try #require(auth.handle.userId())
    try await auth.handle.saveInlineProtocolCredentials(.init(
      userId: userID, accountSessionId: 42,
      permanent: key(2, temporary: false), temporary: key(3, temporary: true)
    ))
    let before = auth.handle.snapshot()
    #expect(before.status == .authenticatedV3(userId: userID))

    let transport = InlineProtocolV3Transport(auth: auth.handle)
    let authority = try auth.handle.makeInvalidationReceipt()
    let closure = Task {
      await transport.handleConnectionClosure(generation: 0, authority: authority) { .authorizationInvalidated }
    }
    // A sign-out would come before the disconnect.
    var events = transport.events.makeAsyncIterator()
    let first = await events.next()
    if case let .disconnected(errorDescription) = first {
      #expect(errorDescription == "authorization_recheck")
    } else {
      Issue.record("Expected a disconnect, got \(String(describing: first))")
    }
    // The transport waits for each event to be taken, so there was no other.
    await closure.value
    #expect(auth.handle.snapshot() == before)
    #expect(!auth.handle.hasPendingAccountTransition())
  }

  @Test("only a revoked session counts as signed out", arguments: [
    (.sessionRevoked, true), (.authorizationInvalidated, false),
    (.closed, false), (.protocolFailure, false),
  ] as [(InlineProtocolV3ConnectionError, Bool)])
  func onlyRevocationSignsOut(error: InlineProtocolV3ConnectionError, signsOut: Bool) {
    let reason = InlineProtocolV3Transport.authenticationInvalidationReason(for: error)
    #expect((reason != nil) == signsOut)
  }

  private func key(_ byte: UInt8, temporary: Bool) throws -> InlineProtocolAuthorization {
    let key = [UInt8](repeating: byte, count: 256)
    return try InlineProtocolAuthorization(
      key: key, keyID: InlineSecureTransport.authKeyID(key), serverSalt: 9,
      temporary: temporary, expiresAt: temporary ? 2_000_000_000 : nil
    )
  }
}
