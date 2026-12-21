import Foundation
import Testing

@testable import InlineKit

@Suite("Planner statistics schedule")
struct PlannerStatisticsScheduleTests {
  private let launch = Date(timeIntervalSinceReferenceDate: 1_000_000)

  private func at(_ seconds: TimeInterval) -> Date { launch.addingTimeInterval(seconds) }

  /// Leaving the foreground right after launch does not run it; launch work and the first sync come first.
  @Test func notBeforeLaunchDelay() {
    let schedule = PlannerStatisticsSchedule(launchedAt: launch)
    #expect(!schedule.shouldRun(appActive: false, at: at(29)))
    #expect(schedule.shouldRun(appActive: false, at: at(30)))
  }

  /// While the app is in front a due refresh waits for it to leave, up to the fallback an hour later.
  @Test func waitsForTheAppToLeaveTheForegroundUntilTheFallback() {
    let schedule = PlannerStatisticsSchedule(launchedAt: launch)
    #expect(!schedule.shouldRun(appActive: true, at: at(30)))
    #expect(!schedule.shouldRun(appActive: true, at: at(30 + 3_599)))
    #expect(schedule.shouldRun(appActive: true, at: at(30 + 3_600)))
  }

  /// The timer checks at the due time (an app launched or left in the background runs then), then at the fallback.
  @Test func timerChecksAtDueThenFallback() {
    let schedule = PlannerStatisticsSchedule(launchedAt: launch)
    #expect(schedule.nextCheck(after: at(0)) == at(30))
    #expect(schedule.nextCheck(after: at(30)) == at(30 + 3_600))
    #expect(schedule.nextCheck(after: at(100)) == at(30 + 3_600))
  }

  /// After a run it is daily: leaving the foreground again the same day does nothing.
  @Test func dailyAfterARun() {
    var schedule = PlannerStatisticsSchedule(launchedAt: launch)
    schedule.didRun(at: at(500))
    #expect(!schedule.shouldRun(appActive: false, at: at(600)))
    #expect(!schedule.shouldRun(appActive: false, at: at(500 + 86_399)))
    #expect(schedule.shouldRun(appActive: false, at: at(500 + 86_400)))
    #expect(!schedule.shouldRun(appActive: true, at: at(500 + 86_400)))
    #expect(schedule.shouldRun(appActive: true, at: at(500 + 86_400 + 3_600)))
    #expect(schedule.nextCheck(after: at(600)) == at(500 + 86_400))
  }
}
