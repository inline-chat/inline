@testable import Auth
import Foundation
import InlineProtocol
import RealtimeTestSupport
@testable import RealtimeV2
import Testing

@Suite("Legacy upgrade preserves the account lifecycle", .serialized)
struct LegacyUpgradeAuthLifecycleTests {
  @Test("verified upgrade and temporary rotation do not reconnect or retire account work")
  func upgradePreservesLiveAccount() async throws {
    let auth = Auth.mocked(authenticated: true)
    guard case let .authenticated(source) = auth.handle.snapshot().status else {
      Issue.record("Expected legacy fixture")
      return
    }
    let lease = try auth.handle.beginAccountMutation()
    try await TestRealtime.run(TestRealtime(auth: auth)) { test in
      let session = await test.realtime.session
      let key = Array(UInt8.min...UInt8.max)
      let permanent = try InlineProtocolAuthorization(
        key: key, keyID: InlineSecureTransport.authKeyID(key), serverSalt: 7,
        temporary: false, expiresAt: nil
      )
      try await auth.handle.stageLegacyProtocolUpgrade(permanent, for: source)
      var credentials = InlineProtocolSessionCredentials(
        userId: source.userId, accountSessionId: 84, permanent: permanent,
        temporary: try temporaryKey(byte: 5)
      )
      try await auth.handle.commitLegacyProtocolUpgrade(credentials, for: source)
      try await Task.sleep(for: .milliseconds(50))
      try auth.handle.validateAccountMutation(lease)
      #expect(auth.handle.token() == source.token)
      #expect(auth.handle.snapshot().status == .authenticated(source))
      #expect(await test.server.starts == 1)

      credentials.temporary = try temporaryKey(byte: 6)
      try await auth.handle.saveInlineProtocolCredentials(credentials)
      try await Task.sleep(for: .milliseconds(50))
      try auth.handle.validateAccountMutation(lease)
      #expect(auth.handle.token() == source.token)
      #expect(await test.realtime.session === session)
      #expect(await session?.isOnline == true)
      #expect(await test.server.starts == 1)
    }
  }

  private func temporaryKey(byte: UInt8) throws -> InlineProtocolAuthorization {
    let key = [UInt8](repeating: byte, count: 256)
    return try InlineProtocolAuthorization(
      key: key, keyID: InlineSecureTransport.authKeyID(key), serverSalt: 9,
      temporary: true, expiresAt: Int32(Date().timeIntervalSince1970) + 3_600
    )
  }
}
