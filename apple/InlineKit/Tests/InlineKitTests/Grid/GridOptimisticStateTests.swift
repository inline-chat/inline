import InlineProtocol
import Testing

@testable import InlineKit

@Suite("Grid optimistic membership")
struct GridOptimisticStateTests {
  @Test("two failed rapid joins restore the server-confirmed room")
  func twoFailedRapidJoinsRestoreConfirmedRoom() throws {
    let confirmed = grid(currentRoomID: 30, revision: 10)
    let optimisticFirst = grid(currentRoomID: 10, revision: 10)
    let optimisticLatest = grid(currentRoomID: 20, revision: 10)
    var baseline = GridOptimisticState.MembershipRollbackBaseline()

    baseline.beginIfNeeded(with: [1: confirmed])
    // The next request starts while the first optimistic projection is on
    // screen. It must not turn that projection into the rollback baseline.
    baseline.beginIfNeeded(with: [1: optimisticFirst])
    let rollbackGrids = try #require(baseline.grids)

    let rolledBack = GridOptimisticState.rollingBackMembershipIntent(
      .init(
        roomID: 20,
        spaceID: 1,
        previousGrids: rollbackGrids,
        nextGrids: [:]
      ),
      in: [1: optimisticLatest]
    )

    #expect(rolledBack[1]?.currentRoomID == 30)
    #expect(ownedRoomID(in: rolledBack[1]) == 30)
  }

  @Test("a confirmed older join advances the rollback baseline")
  func confirmedOlderJoinAdvancesBaseline() throws {
    let confirmedInitial = grid(currentRoomID: 30, revision: 10)
    let confirmedFirstJoin = grid(currentRoomID: 10, revision: 11)
    let optimisticLatest = grid(currentRoomID: 20, revision: 11)
    var baseline = GridOptimisticState.MembershipRollbackBaseline()

    baseline.beginIfNeeded(with: [1: confirmedInitial])
    baseline.mergeConfirmed([confirmedFirstJoin])
    let rollbackGrids = try #require(baseline.grids)

    let rolledBack = GridOptimisticState.rollingBackMembershipIntent(
      .init(
        roomID: 20,
        spaceID: 1,
        previousGrids: rollbackGrids,
        nextGrids: [:]
      ),
      in: [1: optimisticLatest]
    )

    #expect(rolledBack[1]?.currentRoomID == 10)
    #expect(ownedRoomID(in: rolledBack[1]) == 10)
  }

  @Test("bringing a call here keeps your place in the room, and undoing it gives the call back")
  func bringingCallHereKeepsPlace() throws {
    let before = roomOnAnotherDevice()
    let change = try #require(GridOptimisticState.joining(
      roomID: 10, in: [1: before], avatar: .with { $0.user = .with { $0.id = 7 } },
      microphoneEnabled: false, joinedAt: 900
    ))
    let here = try #require(change.nextGrids[1])
    let people = here.rooms[1].avatars
    #expect(here.rooms.map(\.id) == [20, 10, 30])
    #expect(people.map(\.user.id) == [5, 7, 6])
    #expect(people.map(\.ownedByCurrentSession) == [false, true, false])
    #expect(people[1].joinedAt == 200)
    #expect(people[1].user.firstName == "Person 7")
    #expect(here.currentRoomID == 10)

    let undone = GridOptimisticState.rollingBackMembershipIntent(change, in: change.nextGrids)
    #expect(undone[1] == before)
  }

  @Test("undoing a join of another room puts you back where your other device is, once")
  func undoingJoinReturnsToOtherDevice() throws {
    let before = roomOnAnotherDevice()
    let change = try #require(GridOptimisticState.joining(
      roomID: 30, in: [1: before], avatar: .with { $0.user = .with { $0.id = 7 } },
      microphoneEnabled: true, joinedAt: 900
    ))
    #expect(ownedRoomID(in: change.nextGrids[1]) == 30)
    #expect(change.nextGrids[1]?.rooms[1].avatars.map(\.user.id) == [5, 6])

    let undone = GridOptimisticState.rollingBackMembershipIntent(change, in: change.nextGrids)
    #expect(undone[1] == before)
  }

  @Test("undoing a join puts you back alone in your named room, still locked")
  func undoingJoinKeepsRoomLocked() throws {
    var before = roomOnAnotherDevice()
    before.rooms.append(.with { $0.id = 40
      $0.title = "Focus"
      $0.locked = true
      $0.avatars = [.with { $0.user = .with { $0.id = 7 }
        $0.ownedByCurrentSession = true
      }]
    })
    before.rooms[1].avatars.removeAll { $0.user.id == 7 }
    before.currentRoomID = 40
    let change = try #require(GridOptimisticState.joining(
      roomID: 10, in: [1: before], avatar: nil, microphoneEnabled: true, joinedAt: 900
    ))
    #expect(ownedRoomID(in: change.nextGrids[1]) == 10)

    let undone = GridOptimisticState.rollingBackMembershipIntent(change, in: change.nextGrids)
    #expect(undone[1] == before)
  }

  private func person(_ id: Int64, joinedAt: Int64) -> GridAvatar {
    .with {
      $0.user = .with { $0.id = id
        $0.firstName = "Person \(id)"
      }
      $0.joinedAt = joinedAt
    }
  }

  /// Your other device is in room 10, between two people.
  private func roomOnAnotherDevice() -> InlineProtocol.Grid {
    .with {
      $0.spaceID = 1
      $0.enabled = true
      $0.revision = 10
      $0.rooms = [
        .with { $0.id = 20
          $0.spaceID = 1
          $0.title = "Standup"
        },
        .with {
          $0.id = 10
          $0.spaceID = 1
          $0.avatars = [person(5, joinedAt: 100), person(7, joinedAt: 200), person(6, joinedAt: 300)]
        },
        .with { $0.id = 30
          $0.spaceID = 1
          $0.title = "Design"
        },
      ]
    }
  }

  private func grid(currentRoomID: Int64, revision: Int64) -> InlineProtocol.Grid {
    let avatar = GridAvatar.with {
      $0.user = .with { $0.id = 7 }
      $0.ownedByCurrentSession = true
    }
    let room = GridRoom.with {
      $0.id = currentRoomID
      $0.spaceID = 1
      $0.createdByUserID = 7
      $0.avatars = [avatar]
    }
    return .with {
      $0.spaceID = 1
      $0.enabled = true
      $0.rooms = [room]
      $0.currentRoomID = currentRoomID
      $0.revision = revision
    }
  }

  private func ownedRoomID(in grid: InlineProtocol.Grid?) -> Int64? {
    grid?.rooms.first { room in
      room.avatars.contains(where: \.ownedByCurrentSession)
    }?.id
  }
}
