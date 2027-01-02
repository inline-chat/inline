import Auth
import Foundation
import InlineProtocol
@testable import RealtimeV2
import Testing

@Suite("Which changes of the sign-in need a new connection")
struct AuthTransitionTests {
  private func key(_ byte: UInt8, temporary: Bool) throws -> InlineProtocolAuthorization {
    let key = [UInt8](repeating: byte, count: 256)
    return try InlineProtocolAuthorization(
      key: key, keyID: InlineSecureTransport.authKeyID(key), serverSalt: 1,
      temporary: temporary, expiresAt: temporary ? 1_900_000_000 : nil
    )
  }

  private func native(session: Int64 = 7, permanent: UInt8 = 1, temporary: UInt8?) throws -> AuthSnapshot {
    AuthSnapshot(status: .authenticatedV3(userId: 1), didHydrate: true, inlineProtocol: .init(
      userId: 1, accountSessionId: session, permanent: try key(permanent, temporary: false),
      temporary: try temporary.map { try key($0, temporary: true) }, createdAt: Date(timeIntervalSince1970: 1)
    ))
  }

  private func bearer(_ token: String) -> AuthSnapshot {
    AuthSnapshot(
      status: .authenticated(.init(userId: 1, token: token, createdAt: Date(timeIntervalSince1970: 1))),
      didHydrate: true
    )
  }

  @Test("a refreshed temporary key keeps the connection that made it")
  func refreshed() throws {
    let change = try RealtimeAuthTransition(from: native(temporary: 2), to: native(temporary: 3))
    #expect(change.temporaryRefreshed)
    #expect(change.credentialsChanged)
    #expect(!change.authorityChanged)
    #expect(!change.requiresReconnect)
  }

  @Test("a temporary key that goes away, or comes back, needs a new connection")
  func removed() throws {
    let (with, without) = (try native(temporary: 2), try native(temporary: nil))
    for change in [RealtimeAuthTransition(from: with, to: without), .init(from: without, to: with)] {
      #expect(change.temporaryPresenceChanged)
      #expect(change.requiresReconnect)
      #expect(!change.temporaryRefreshed)
      #expect(!change.authorityChanged)
    }
  }

  @Test("another permanent key or another session is another sign-in")
  func replaced() throws {
    let current = try native(temporary: 2)
    for next in [try native(permanent: 9, temporary: 2), try native(session: 8, temporary: 2)] {
      let change = RealtimeAuthTransition(from: current, to: next)
      #expect(change.authorityChanged)
      #expect(change.requiresReconnect)
      #expect(!change.temporaryRefreshed)
    }
  }

  @Test("another token is another sign-in, and the same one is not")
  func bearerReplaced() {
    let change = RealtimeAuthTransition(from: bearer("one"), to: bearer("two"))
    #expect(change.authorityChanged)
    #expect(change.requiresReconnect)
    let same = RealtimeAuthTransition(from: bearer("one"), to: bearer("one"))
    #expect(!same.credentialsChanged)
    #expect(!same.requiresReconnect)
  }
}
