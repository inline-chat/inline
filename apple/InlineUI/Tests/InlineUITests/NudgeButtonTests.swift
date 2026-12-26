import InlineKit
import Testing

@testable import InlineUI

@Suite("NudgeButton")
struct NudgeButtonTests {
  @Test("Uses the expected regular and urgent Nudge text")
  func nudgeTextConstants() async throws {
    #expect(NudgeButtonState.nudgeText == "👋")
    #expect(NudgeButtonState.urgentNudgeText == "🚨")
  }

  @Test("Uses a deliberate hold without repeated progress ticks")
  func holdTimingConstants() async throws {
    #expect(NudgeButtonState.macOSHoldDuration == 1.2)
    #expect(NudgeButtonState.maximumHoldMovement == 44)
  }

  @Test("A person is offered Nudge, a bot is not, and a thread never is")
  @MainActor
  func offeredToPeopleOnly() {
    var bot = User(id: 2, email: nil, firstName: "Robo")
    bot.bot = true

    #expect(NudgeAvailability.isOffered(to: User(id: 1, email: nil, firstName: "Dena")))
    #expect(NudgeAvailability.isOffered(to: nil))
    #expect(!NudgeAvailability.isOffered(to: bot))
    #expect(!NudgeAvailability.isOffered(for: .thread(id: 1)))
  }

  @Test("Every release clears the completed hold so later holds can begin")
  func holdReleaseState() async throws {
    let incompleteRelease = NudgeButtonState.releaseState(completed: false)
    #expect(!incompleteRelease.suppressNextTap)
    #expect(!incompleteRelease.completedCurrentHold)

    let completedRelease = NudgeButtonState.releaseState(completed: true)
    #expect(completedRelease.suppressNextTap)
    #expect(!completedRelease.completedCurrentHold)
  }
}
