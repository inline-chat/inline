import Foundation
@testable import InlineKit
import RealtimeV2
import Testing

@Suite("Push registrations")
struct PushRegistrationTransactionTests {
  @Test("go out one at a time, and again when the connection drops")
  func oneAtATime() throws {
    let older = UpdatePushNotificationDetailsTransaction(applePushToken: "older")
    let newer = UpdatePushNotificationDetailsTransaction(applePushToken: "newer")
    #expect(try #require(older.executionKey) == newer.executionKey)
    #expect(older.reconnectReplayPolicy == .replaySafe)
  }

  @Test("a saved one comes back from disk as work that is never saved")
  func decodesAsTransient() throws {
    let registration = UpdatePushNotificationDetailsTransaction(applePushToken: "previous-phone")
    let data = try JSONEncoder().encode(registration)
    // Saved with its kind, an old record would decode as saved work and be sent again.
    let keys = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any]).keys
    #expect(Set(keys) == ["context"])

    let decoded = try TransactionTypeRegistry.decodeTransaction(
      type: TransactionTypeRegistry.typeString(for: registration),
      data: data
    )
    guard case let .mutation(config) = decoded.type else {
      Issue.record("A push registration decoded as something other than a mutation")
      return
    }
    #expect(config.transient)
  }
}
