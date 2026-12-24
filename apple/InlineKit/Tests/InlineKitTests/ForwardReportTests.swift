import InlineProtocol
import RealtimeV2
import Testing

@testable import InlineKit

@Suite("ForwardReport")
struct ForwardReportTests {
  private static let unconfirmed =
    "Could not confirm forwarding. Messages may already have arrived. Check before retrying."

  private static func refusal(_ code: InlineProtocol.RpcError.Code) -> TransactionError2 {
    .rpcError(.with { $0.errorCode = code })
  }

  @Test("says nothing when every chat took it")
  func everyChat() {
    var report = ForwardReport()
    report.arrived()
    report.arrived()
    #expect(report.problem == nil)
  }

  @Test("a clear refusal sent nothing", arguments: [
    refusal(.messageIDInvalid), refusal(.badRequest), .timeout, .dependencyFailed,
  ])
  func refused(error: TransactionError2) {
    var report = ForwardReport()
    report.failed(error)
    #expect(report.problem == "Failed to send")
    report.arrived()
    report.arrived()
    #expect(report.problem == "Forwarded to 2 of 3 chats")
  }

  @Test("messages that may have arrived are never called failed", arguments: [
    refusal(.internalError), .commitOutcomeUnknownAfterReconnect, .invalid,
  ])
  func unknownOutcome(error: TransactionError2) {
    var report = ForwardReport()
    report.arrived()
    report.failed(Self.refusal(.badRequest))
    report.failed(error)
    #expect(report.problem == Self.unconfirmed)
  }

  @Test("an error from elsewhere proves nothing")
  func foreignError() {
    var report = ForwardReport()
    report.failed(CancellationError())
    #expect(report.problem == Self.unconfirmed)
  }
}
