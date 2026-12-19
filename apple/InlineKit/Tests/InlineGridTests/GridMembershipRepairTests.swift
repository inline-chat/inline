import Foundation
@testable import InlineGrid
import InlineProtocol
import Testing

/// A change that gets no answer must never strand the call, block Leave or
/// drop a later pick. These are the stuck states from the 2026-12-17 incident:
/// a join committed while the Mac's Wi-Fi dropped its answer.
@Suite("Grid membership repair", .serialized)
@MainActor
struct GridMembershipRepairTests {
  @Test("a join whose answer is lost is read back and admitted, never left as Resume here")
  func lostJoinAnswerIsReadBack() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      // The server made the change; its answer is lost on reconnect.
      let committed = joinedResult(fixture, roomID: 8, membershipID: "membership-b")
      serve(committed, on: control)
      control.loseReply(0)

      // The app reads the outcome back and repeats the same harmless claim.
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 8))
      #expect(ownedRoomID(fixture.service) == 8)

      control.succeed(1, with: committed)
      try await eventuallyGridAuthority { fixture.service.hasLocalAdmission }
      #expect(fixture.service.currentCall?.roomID == 8)
      #expect(fixture.service.currentCall?.ownedByCurrentSession == true)
      #expect(fixture.service.pendingMembership == nil)
      #expect(fixture.service.lastError == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a join that never lands is sent again once, then the next pick wins")
  func pickAfterLostAnswerWins() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()
      let unchanged = fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8, 9])
      serve(unchanged, on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.join(roomID: 9)
      control.loseReply(0)

      // The read shows the first join never landed; only the newest pick goes out.
      try await eventually(fixture, control, "second claim") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 9))
      #expect(ownedRoomID(fixture.service) == 9)
      let landed = joinedResult(fixture, roomID: 9, membershipID: "membership-c")
      serve(landed, on: control)
      control.succeed(1, with: landed)
      try await eventually(fixture, control, "admission") { fixture.service.hasLocalAdmission }
      #expect(fixture.service.currentCall?.roomID == 9)
      try await Task.sleep(for: .milliseconds(100))
      #expect(control.submissions.count == 2)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("Leave during a join that never answers goes out after the deadline")
  func leaveDuringHungJoinIsSent() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, membershipReplyDeadline: .milliseconds(300))
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      // The join did land at the server, but its answer never comes.
      serve(joinedResult(fixture, roomID: 8, membershipID: "membership-b"), on: control)
      fixture.service.leaveCurrentRoom(spaceID: 42)
      #expect(!fixture.service.hasLocalAdmission)
      #expect(ownedRoomID(fixture.service) == nil)

      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .leaveGridRoom)
      #expect(ownedRoomID(fixture.service) == nil)
      let left = leftResult(fixture)
      serve(left, on: control)
      control.succeed(1, with: left)
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      #expect(fixture.service.currentCall == nil)
      #expect(!fixture.service.hasLocalAdmission)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a pick made during a join that never answers goes out after the deadline")
  func pickDuringHungJoinIsSent() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, membershipReplyDeadline: .milliseconds(300))
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8, 9]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.join(roomID: 9)
      #expect(ownedRoomID(fixture.service) == 9)

      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 9))
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("offline, the wish waits on screen and goes out when the connection returns")
  func offlineWishWaitsForConnection() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
      control.loseReply(0)
      try await Task.sleep(for: .milliseconds(200))
      #expect(control.submissions.count == 1)
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 8))
      #expect(ownedRoomID(fixture.service) == 8)
      #expect(fixture.service.lastError == nil)

      serve(joinedResult(fixture, roomID: 8, membershipID: "membership-b"), on: control)
      try await fixture.goOnline()
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a room picked after Leave during a repair is sent, not dropped")
  func pickAfterLeaveDuringRepairIsSent() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      // Offline, so the repair waits while the user changes their mind twice.
      await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
      control.loseReply(0)
      try await Task.sleep(for: .milliseconds(50))
      fixture.service.leaveCurrentRoom(spaceID: 42)
      fixture.service.join(roomID: 9)
      #expect(ownedRoomID(fixture.service) == 9)

      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8, 9]), on: control)
      try await fixture.goOnline()
      try await eventually(fixture, control, "pick after leave") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 9))
      let landed = joinedResult(fixture, roomID: 9, membershipID: "membership-c")
      serve(landed, on: control)
      control.succeed(1, with: landed)
      try await eventually(fixture, control, "admission") { fixture.service.hasLocalAdmission }
      #expect(fixture.service.currentCall?.roomID == 9)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a repair's send that the server refuses is read back and sent once more")
  func refusedRepairSendIsReadAgain() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.loseReply(0)
      try await eventually(fixture, control, "first resend") { control.submissions.count == 2 }
      // The read ran before the slow original committed, so its fence is stale.
      let landed = joinedResult(fixture, roomID: 8, membershipID: "membership-b")
      serve(landed, on: control)
      control.fail(1)
      #expect(ownedRoomID(fixture.service) == 8)
      try await eventually(fixture, control, "second resend") { control.submissions.count == 3 }
      #expect(control.submissions[2].method == .joinGridRoom)
      #expect(control.submissions[2].expectedMembershipID == "membership-b")
      control.succeed(2, with: landed)
      try await eventually(fixture, control, "admission") { fixture.service.hasLocalAdmission }
      #expect(fixture.service.lastError == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a tap that crossed the user's other device joining is sent again, and one the server means to refuse is not")
  func refusedTapIsSentAgainOnlyIfTheCallMoved() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()

      // The phone takes the call, and this device taps a room before it hears about it.
      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      serve(onAnotherDevice(fixture, membershipID: "membership-phone"), on: control)
      control.fail(0)
      try await eventually(fixture, control, "resend") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(control.submissions[1].expectedMembershipID == "membership-phone")
      #expect(ownedRoomID(fixture.service) == 8)
      let landed = joinedResult(fixture, roomID: 8, membershipID: "membership-b")
      serve(landed, on: control)
      control.succeed(1, with: landed)
      try await eventually(fixture, control, "admission") { fixture.service.hasLocalAdmission }
      #expect(fixture.service.lastError == nil)

      fixture.service.join(roomID: 9)
      try await eventuallyGridAuthority { control.submissions.count == 3 }
      control.fail(2)
      try await eventually(fixture, control, "the refusal") { !fixture.service.membershipMutationInFlight }
      #expect(control.submissions.count == 3)
      #expect(fixture.service.lastError == "Refused")
      #expect(ownedRoomID(fixture.service) == 8)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a create that made its room without answering joins that room instead of making another")
  func landedCreateJoinsItsRoom() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.createAndJoin(spaceID: 42)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(control.submissions[0].method == .createGridRoom)
      // The new room 50 exists with the user in it, and someone already came in.
      var made = joinedResult(fixture, roomID: 8, membershipID: "membership-new")
      var grid = made.grids[0]
      let you = grid.rooms.flatMap(\.avatars).first(where: \.ownedByCurrentSession)!
      for index in grid.rooms.indices {
        grid.rooms[index].avatars.removeAll(where: \.ownedByCurrentSession)
      }
      grid.rooms.append(.with {
        $0.id = 50
        $0.spaceID = 42
        $0.avatars = [you, .with { $0.user = .with { $0.id = 3 }
          $0.membershipID = "guest"
        }]
      })
      grid.currentRoomID = 50
      var call = made.currentCall!
      call.roomID = 50
      made = GridRoomMutationResult(grids: [grid], credentials: nil, currentCall: call)
      serve(made, on: control)
      control.loseReply(0)

      try await eventually(fixture, control, "join the made room") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(ownedRoomID(fixture.service) == 50)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("reads cut short by reconnects do not make the repair give up")
  func reconnectsDoNotCountAsFailedReads() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.unansweredHomeReads = .max
      control.loseReply(0)
      // Each reconnect cancels the read before it and starts another.
      for _ in 0 ..< 5 {
        let reads = control.homeReads
        try await eventually(fixture, control, "read started") { control.homeReads > reads || reads > 0 }
        await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
        Task { await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connected)) }
        try await eventually(fixture, control, "read restarted") { control.homeReads > reads }
        try await Task.sleep(for: .milliseconds(20))
      }
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 8))
      #expect(ownedRoomID(fixture.service) == 8)
      #expect(fixture.service.lastError == nil)

      control.unansweredHomeReads = 0
      await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
      try await fixture.goOnline()
      try await eventually(fixture, control, "resend") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a repair read that never answers is read again after the deadline")
  func unansweredRepairReadIsRetried() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, membershipReplyDeadline: .milliseconds(200))
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      let reads = control.homeReads
      control.unansweredHomeReads = 1
      control.loseReply(0)
      try await eventually(fixture, control, "first read") { control.homeReads == reads + 1 }
      // The connection stays up, so only the deadline can free the repair.
      // The next read comes two seconds after it.
      try await Task.sleep(for: .seconds(1))
      try await eventually(fixture, control, "resend") { control.submissions.count >= 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(control.homeReads >= reads + 2)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("leaving a change whose answer was lost never shows you back in the room", arguments: [true, false])
  func leaveStaysLeftDuringRepair(leavesBeforeLoss: Bool) async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      if leavesBeforeLoss { fixture.service.leaveCurrentRoom(spaceID: 42) }
      control.holdsNextGridRead = true
      control.loseReply(0)
      try await eventually(fixture, control, "the repair's read") { control.heldGridRead != nil }
      if !leavesBeforeLoss { fixture.service.leaveCurrentRoom(spaceID: 42) }

      // The change landed, and the rooms are read again before the repair finishes.
      serve(fixture.claimResult(membershipID: "membership-b", revision: 5, extraRoomIDs: [8]), on: control)
      await fixture.service.handle(GridEvent.with { $0.changed = .with { $0.spaceIds = [42] } })
      try await eventually(fixture, control, "the newer read") { fixture.service.grids[42]?.revision == 5 }
      #expect(fixture.service.membershipMutationInFlight)
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(fixture.service.currentSessionRoom == nil)

      control.releaseGridRead()
      try await eventually(fixture, control, "leave") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .leaveGridRoom)
      #expect(ownedRoomID(fixture.service) == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a refused tap leaves the screen even when a newer read arrived first")
  func refusedTapIsUndoneOnANewerRead() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", revision: 20, extraRoomIDs: [8]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.holdsNextGridRead = true
      control.fail(0)
      try await eventually(fixture, control, "the repair's read") { control.heldGridRead != nil }
      serve(fixture.claimResult(membershipID: "membership-a", revision: 21, extraRoomIDs: [8]), on: control)
      await fixture.service.handle(GridEvent.with { $0.changed = .with { $0.spaceIds = [42] } })
      try await eventually(fixture, control, "the newer read") { fixture.service.grids[42]?.revision == 21 }
      #expect(ownedRoomID(fixture.service) == 8)

      control.releaseGridRead()
      try await eventually(fixture, control, "the refusal") { !fixture.service.membershipMutationInFlight }
      #expect(ownedRoomID(fixture.service) == 7)
      #expect(fixture.service.lastError != nil)
      #expect(control.submissions.count == 1)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a room tapped while Grid isn't answering gets its own tries")
  func newTapGetsItsOwnTries() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, membershipReplyDeadline: .milliseconds(200))
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8, 9]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      let reads = control.homeReads
      control.unansweredHomeReads = 3
      control.loseReply(0)
      try await Task.sleep(for: .seconds(1))
      try await eventually(fixture, control, "second read") { control.homeReads == reads + 2 }
      fixture.service.join(roomID: 9)
      try await Task.sleep(for: .seconds(1))
      try await eventually(fixture, control, "third read") { control.homeReads == reads + 3 }
      try await Task.sleep(for: .seconds(1))
      try await eventually(fixture, control, "the newer tap") { control.submissions.count == 2 }
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 9))
      #expect(fixture.service.lastError == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("giving up shows what the server last said, not the room from before", arguments: [true, false])
  func givingUpShowsTheNewestRead(canReadAgain: Bool) async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, membershipReplyDeadline: .milliseconds(200))
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8, 9]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.unansweredHomeReads = .max
      control.loseReply(0)
      try await Task.sleep(for: .milliseconds(100))
      serve(onAnotherDevice(fixture, membershipID: "membership-phone"), on: control)
      Task { await fixture.service.handle(GridEvent.with { $0.changed = .with { $0.spaceIds = [42] } }) }
      try await Task.sleep(for: .milliseconds(100))
      #expect(ownedRoomID(fixture.service) == 8)
      if !canReadAgain { control.setupGrid = nil }

      try await Task.sleep(for: .seconds(3))
      try await eventually(fixture, control, "giving up") { !fixture.service.membershipMutationInFlight }
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(fixture.service.lastError != nil)
      if canReadAgain {
        try await eventually(fixture, control, "the phone's call") {
          fixture.service.currentCall?.membershipID == "membership-phone"
        }
      }
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("Move here asked for while another change is at the server is sent after it")
  func moveDuringChangeIsNeverDropped() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.moveCallHere()
      #expect(control.submissions.count == 1)

      control.succeed(0, with: joinedResult(fixture, roomID: 8, membershipID: "membership-b"))
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .moveGridCallHere)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a room tapped while another device holds the call is claimed here")
  func pickTakesCallFromAnotherDevice() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      serve(onAnotherDevice(fixture, membershipID: "membership-phone"), on: control)
      await fixture.service.loadHome()
      await fixture.service.load(spaceID: 42)
      #expect(fixture.service.currentCall?.ownedByCurrentSession == false)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(control.submissions[0].method == .joinGridRoom)
      #expect(fixture.service.lastError == nil)
      // The user shows once, in the room they picked.
      let selfAvatars = fixture.service.grid(spaceID: 42)?.rooms.flatMap(\.avatars).filter { $0.user.id == 1 }
      #expect(selfAvatars?.count == 1)
      #expect(ownedRoomID(fixture.service) == 8)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }
}

/// Serves `result` as the server's current state for Home and GetGrid reads.
@MainActor
private func serve(_ result: GridRoomMutationResult, on control: GridAuthorityMembershipControl) {
  control.setupHome = .with {
    $0.spaces = [.with { $0.spaceID = 42
      $0.activeAvatarCount = 2
    }]
    if let call = result.currentCall {
      $0.currentCall = call
    }
    $0.callTransferEnabled = true
  }
  control.setupGrid = .with {
    var grid = result.grids[0]
    grid.callTransferEnabled = true
    $0.grid = grid
    if let call = result.currentCall {
      $0.currentCall = call
    }
  }
}

@MainActor
private func ownedRoomID(_ service: GridRoomService) -> Int64? {
  service.grid(spaceID: 42)?.rooms.first(where: { $0.avatars.contains(where: \.ownedByCurrentSession) })?.id
}

/// The call moved to the user's phone, in room 7.
@MainActor
private func onAnotherDevice(_ fixture: GridAuthorityTestFixture, membershipID: String) -> GridRoomMutationResult {
  let base = fixture.claimResult(membershipID: membershipID, extraRoomIDs: [8, 9])
  var call = base.currentCall!
  call.ownedByCurrentSession = false
  var grid = base.grids[0]
  grid.rooms[0].avatars[0].ownedByCurrentSession = false
  grid.clearCurrentRoomID()
  return GridRoomMutationResult(grids: [grid], credentials: nil, currentCall: call)
}

/// The server's answer to a join: you in `roomID`, the rest unchanged.
@MainActor
private func joinedResult(
  _ fixture: GridAuthorityTestFixture,
  roomID: Int64,
  membershipID: String
) -> GridRoomMutationResult {
  let base = fixture.claimResult(membershipID: membershipID, revision: 2, extraRoomIDs: [8, 9])
  var grid = base.grids[0]
  let you = grid.rooms[0].avatars.first(where: \.ownedByCurrentSession)!
  grid.rooms[0].avatars.removeAll(where: \.ownedByCurrentSession)
  if let index = grid.rooms.firstIndex(where: { $0.id == roomID }) {
    grid.rooms[index].avatars.append(you)
  }
  grid.currentRoomID = roomID
  var call = base.currentCall!
  call.roomID = roomID
  return GridRoomMutationResult(grids: [grid], credentials: nil, currentCall: call)
}

@MainActor
private func leftResult(_ fixture: GridAuthorityTestFixture) -> GridRoomMutationResult {
  var grid = fixture.claimResult(membershipID: "membership-b", revision: 3, extraRoomIDs: [8]).grids[0]
  for index in grid.rooms.indices {
    grid.rooms[index].avatars.removeAll(where: \.ownedByCurrentSession)
  }
  grid.clearCurrentRoomID()
  return GridRoomMutationResult(grids: [grid], credentials: nil, currentCall: nil)
}

/// Waits like `eventuallyGridAuthority`, but says where the service stood.
@MainActor
private func eventually(
  _ fixture: GridAuthorityTestFixture,
  _ control: GridAuthorityMembershipControl,
  _ label: String,
  _ condition: @escaping @MainActor () async -> Bool
) async throws {
  do {
    try await eventuallyGridAuthority(condition)
  } catch {
    let service = fixture.service
    Issue.record("""
    \(label): submissions=\(control.submissions.map(\.method)) pending=\(String(describing: service.pendingMembership)) \
    inFlight=\(service.membershipMutationInFlight) admitted=\(service.hasLocalAdmission) \
    call=\(service.currentCall.map { "\($0.roomID)/\($0.membershipID)/\($0.ownedByCurrentSession)" } ?? "nil") \
    owned=\(String(describing: ownedRoomID(service))) error=\(service.lastError ?? "nil")
    """)
    throw error
  }
}
