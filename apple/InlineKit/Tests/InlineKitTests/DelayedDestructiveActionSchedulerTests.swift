import Foundation
import Testing

@testable import InlineKit

@MainActor
@Suite("DelayedDestructiveActionScheduler")
struct DelayedDestructiveActionSchedulerTests {
  @MainActor
  final class Log {
    var events: [String] = []
  }

  @Test("commitAll runs a pending action now, without its progress or success callbacks")
  func commitAllRunsPendingActionQuietly() async throws {
    let scheduler = DelayedDestructiveActionScheduler()
    let log = Log()

    let token = scheduler.schedule(
      delay: 60,
      onPerforming: { log.events.append("performing") },
      action: { log.events.append("action") },
      onSuccess: { log.events.append("success") }
    )

    scheduler.commitAll()
    for _ in 0 ..< 50 where log.events.isEmpty {
      await Task.yield()
    }

    #expect(log.events == ["action"])
    #expect(scheduler.cancel(token) == false)
  }

  @Test("a committed action still reports failure")
  func commitAllReportsFailure() async throws {
    struct Failure: Error {}
    let scheduler = DelayedDestructiveActionScheduler()
    let log = Log()

    scheduler.schedule(
      delay: 60,
      action: { throw Failure() },
      onFailure: { _ in log.events.append("failure") }
    )

    scheduler.commitAll()
    for _ in 0 ..< 50 where log.events.isEmpty {
      await Task.yield()
    }

    #expect(log.events == ["failure"])
  }

  @Test("a cancelled action never runs, even after commitAll")
  func cancelledActionNeverRuns() async throws {
    let scheduler = DelayedDestructiveActionScheduler()
    let log = Log()

    let token = scheduler.schedule(delay: 60, action: { log.events.append("action") })
    #expect(scheduler.cancel(token))

    scheduler.commitAll()
    for _ in 0 ..< 20 {
      await Task.yield()
    }

    #expect(log.events.isEmpty)
  }
}
