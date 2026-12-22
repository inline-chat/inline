import RealtimeCore
import Testing

@testable import Logger
@testable import RealtimeV2

@Suite struct LinkHealthTests {
  /// Telemetry drops a word it does not know, and the report then says nothing.
  @Test func telemetryKnowsEveryReason() {
    let closes: [LinkClose] = [.error, .server(4401), .keyLost]
    for name in CloseReason.allCases.map(LinkHealth.name) + closes.map(LinkHealth.name) {
      #expect(PerformanceTrace.isAllowedEnumValue(name, for: "reason"), "\(name)")
      #expect(PerformanceTrace.isAllowedEnumValue(name, for: "drop_reason"), "\(name)")
    }
  }
}
