import Foundation
@testable import InlineGrid
import InlineProtocol
import Testing

/// A change that gets no answer must never strand the call, block Leave or
/// drop a later pick: the newest wish is sent again. These are the stuck states
/// from the 2026-12-17 incident, a join committed while the Mac's Wi-Fi dropped
/// its answer. A refusal is final: the server no longer refuses a tap for
/// naming an old call, so it means what it says.
@Suite("Grid lost answers and refusals", .serialized)
@MainActor
struct GridLostAnswerTests {
  @Test("a join whose answer is lost is sent again and admitted, never left as Resume here")
  func lostJoinAnswerIsSentAgain() async throws {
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

      // The app repeats the same harmless claim.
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

  @Test("a pick made before a join's answer was lost is what goes out next")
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

      // Only the newest pick goes out.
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

  @Test("Leave during a join that never answers ends the call that join made")
  func leaveDuringHungJoinEndsItsCall() async throws {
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

      // After the deadline the join is not sent again: the call the server says it made is left.
      try await eventually(fixture, control, "leave") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .leaveGridRoom)
      #expect(control.submissions[1].expectedMembershipID == "membership-b")
      #expect(ownedRoomID(fixture.service) == nil)
      let left = leftResult(fixture)
      serve(left, on: control)
      control.succeed(1, with: left)
      try await eventually(fixture, control, "left") { !fixture.service.membershipMutationInFlight }
      #expect(fixture.service.currentCall == nil)
      #expect(!fixture.service.hasLocalAdmission)
      #expect(control.submissions.count == 2)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("Leave after a lost join never takes back the call your other device holds")
  func leaveAfterLostJoinKeepsOtherDevicesCall() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, membershipReplyDeadline: .milliseconds(300))
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.leaveCurrentRoom(spaceID: 42)
      // Meanwhile your phone holds the call.
      serve(onAnotherDevice(fixture, membershipID: "membership-phone"), on: control)

      try await eventually(fixture, control, "settled") { !fixture.service.membershipMutationInFlight }
      try await Task.sleep(for: .milliseconds(200))
      #expect(control.submissions.count == 1)
      #expect(ownedRoomID(fixture.service) == nil)
      try await eventually(fixture, control, "the phone's call") {
        fixture.service.currentCall?.membershipID == "membership-phone"
      }
      #expect(fixture.service.lastError == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("Leave during a join that is then refused leaves the room you were in")
  func refusedJoinAfterLeaveLeavesOldRoom() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.leaveCurrentRoom(spaceID: 42)
      // Room 8 refuses, so you are still in room 7 at the server.
      control.fail(0)
      try await eventually(fixture, control, "leave") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .leaveGridRoom)
      #expect(control.submissions[1].expectedMembershipID == "membership-a")
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(fixture.service.lastError == nil)
      let left = leftResult(fixture)
      serve(left, on: control)
      control.succeed(1, with: left)
      try await eventually(fixture, control, "left") { !fixture.service.membershipMutationInFlight }
      #expect(fixture.service.currentCall == nil)
      #expect(ownedRoomID(fixture.service) == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a room tapped while the app finds what to leave is sent next, never stuck")
  func pickWhileFindingWhatToLeaveIsSent() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8, 9]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.leaveCurrentRoom(spaceID: 42)
      // Refused, so the app reads what this device still holds before leaving it.
      control.fail(0)
      try await Task.sleep(for: .milliseconds(100))
      fixture.service.join(roomID: 9)
      #expect(ownedRoomID(fixture.service) == 9)

      // The newest tap goes out instead of the Leave.
      try await eventually(fixture, control, "the pick") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      let joined = joinedResult(fixture, roomID: 9, membershipID: "membership-c")
      serve(joined, on: control)
      control.succeed(1, with: joined)
      try await eventually(fixture, control, "admitted") { fixture.service.hasLocalAdmission }
      #expect(!fixture.service.membershipMutationInFlight)
      #expect(fixture.service.currentCall?.roomID == 9)
      #expect(control.submissions.count == 2)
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

  @Test("a room picked after Leave, while waiting to send again, is sent, not dropped")
  func pickAfterLeaveWhileWaitingIsSent() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      // Offline, so the lost join waits while the user changes their mind twice.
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

  @Test(
    "a tap older than its lifetime is never sent: back online later, the call stays on the iPhone",
    arguments: [true, false]
  )
  func staleTapIsDropped(pastLifetime: Bool) async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(
      control: control, unansweredTapLifetime: pastLifetime ? .milliseconds(300) : .seconds(30)
    )
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      // The Mac taps room 8 and loses its connection before the answer.
      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
      control.loseReply(0)
      // Meanwhile the iPhone takes the call in room 7.
      let phone = onAnotherDevice(fixture, membershipID: "membership-phone")
      serve(phone, on: control)
      try await Task.sleep(for: .milliseconds(400))

      try await fixture.goOnline()
      if pastLifetime {
        // Back after the tap's lifetime: nothing goes out, and the Mac shows the iPhone's call.
        try await eventually(fixture, control, "the iPhone's call shows") {
          GridLocalCall(store: fixture.service) == .elsewhere(phone.currentCall!)
            && ownedRoomID(fixture.service) == nil
        }
        try await Task.sleep(for: .milliseconds(100))
        #expect(control.submissions.count == 1)
        #expect(fixture.service.lastError == nil)
      } else {
        // Within it, the old tap goes out again and would take the call: what the limit stops.
        try await eventually(fixture, control, "sent again") { control.submissions.count == 2 }
        #expect(control.submissions[1].method == .joinGridRoom)
      }
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a Leave older than its lifetime is not sent again either: the server's lease ends the stay")
  func staleLeaveIsDropped() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, unansweredTapLifetime: .milliseconds(300))
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.leaveCurrentRoom(spaceID: 42)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
      control.loseReply(0)
      // The server still lists this device until its lease runs out.
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8]), on: control)
      try await Task.sleep(for: .milliseconds(400))

      try await fixture.goOnline()
      try await eventually(fixture, control, "the listed call shows paused") {
        if case .paused = GridLocalCall(store: fixture.service) { true } else { false }
      }
      try await Task.sleep(for: .milliseconds(100))
      #expect(control.submissions.count == 1)
      #expect(!fixture.service.hasLocalAdmission)
      #expect(fixture.service.lastError == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a refused tap is final: it comes off the screen and is not sent again")
  func refusedTapIsFinal() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8]), on: control)

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(ownedRoomID(fixture.service) == 8)
      control.fail(0)
      try await eventually(fixture, control, "the refusal") { fixture.service.lastError == "Refused" }
      #expect(!fixture.service.membershipMutationInFlight)
      #expect(ownedRoomID(fixture.service) == 7)
      // Still said once the rooms are read again.
      try await Task.sleep(for: .milliseconds(200))
      #expect(fixture.service.lastError == "Refused")
      #expect(control.submissions.count == 1)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a create whose answer is lost is sent again as the same create")
  func lostCreateIsSentAgain() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.createAndJoin(spaceID: 42)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(control.submissions[0].method == .createGridRoom)
      control.loseReply(0)
      // The server puts you back in the new room you are alone in rather than make another.
      try await eventually(fixture, control, "the create again") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .createGridRoom)
      #expect(fixture.service.pendingMembership == .create(spaceID: 42))
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("leaving a change whose answer was lost never shows you back in the room", arguments: [true, false])
  func leaveStaysLeftAfterLostAnswer(leavesBeforeLoss: Bool) async throws {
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
      // Offline, so nothing goes out until the connection returns.
      await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
      control.loseReply(0)
      try await Task.sleep(for: .milliseconds(50))
      if !leavesBeforeLoss { fixture.service.leaveCurrentRoom(spaceID: 42) }
      #expect(fixture.service.membershipMutationInFlight)
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(fixture.service.currentSessionRoom == nil)

      // The join did land. Back online the server says so, and Leave names that call.
      serve(joinedResult(fixture, roomID: 8, membershipID: "membership-b"), on: control)
      try await fixture.goOnline()
      try await eventually(fixture, control, "leave") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .leaveGridRoom)
      #expect(control.submissions[1].expectedMembershipID == "membership-b")
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(fixture.service.currentSessionRoom == nil)
      let left = leftResult(fixture)
      serve(left, on: control)
      control.succeed(1, with: left)
      try await eventually(fixture, control, "left") { !fixture.service.membershipMutationInFlight }
      #expect(fixture.service.currentCall == nil)
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(control.submissions.count == 2)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a Leave whose answer is lost goes again as it was, and you are never shown back in the room")
  func lostLeaveAnswerIsSentAgain() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      let inRoom = fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8])
      serve(inRoom, on: control)
      #expect(ownedRoomID(fixture.service) == 7)

      fixture.service.leaveCurrentRoom(spaceID: 42)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(control.submissions[0].method == .leaveGridRoom)
      #expect(ownedRoomID(fixture.service) == nil)
      // The server did end the call; the answer is lost.
      let left = leftResult(fixture)
      serve(left, on: control)
      control.loseReply(0)
      try await eventually(fixture, control, "leave again") { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .leaveGridRoom)
      #expect(control.submissions[1].expectedMembershipID == control.submissions[0].expectedMembershipID)
      #expect(ownedRoomID(fixture.service) == nil)
      control.succeed(1, with: left)
      try await eventually(fixture, control, "left") { !fixture.service.membershipMutationInFlight }
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(fixture.service.currentCall == nil)
      #expect(fixture.service.lastError == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a room tapped while Grid isn't answering gets its own sends")
  func newTapGetsItsOwnSends() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, membershipReplyDeadline: .milliseconds(200))
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()
      serve(fixture.claimResult(membershipID: "membership-a", extraRoomIDs: [8, 9]), on: control)

      // Room 8 gets no answer twice; the next send waits a second.
      fixture.service.join(roomID: 8)
      try await eventually(fixture, control, "second send") { control.submissions.count == 2 }
      try await Task.sleep(for: .milliseconds(300))
      fixture.service.join(roomID: 9)
      #expect(ownedRoomID(fixture.service) == 9)
      // Room 9 goes out instead, and gets its own sends rather than room 8's last one.
      try await eventually(fixture, control, "the newer tap, sent again") { control.submissions.count == 4 }
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 9))
      #expect(fixture.service.lastError == nil)
      #expect(fixture.service.membershipMutationInFlight)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("after three sends with no answer it gives up and shows what the server last said", arguments: [true, false])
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
      try await Task.sleep(for: .milliseconds(100))
      // Meanwhile the call went to the phone.
      serve(onAnotherDevice(fixture, membershipID: "membership-phone"), on: control)
      Task { await fixture.service.handle(GridEvent.with { $0.changed = .with { $0.spaceIds = [42] } }) }
      try await Task.sleep(for: .milliseconds(100))
      #expect(ownedRoomID(fixture.service) == 8)
      if !canReadAgain { control.setupGrid = nil }

      try await Task.sleep(for: .seconds(1.5))
      try await eventually(fixture, control, "giving up") {
        fixture.service.lastError == "Grid isn't answering. Check your connection and try again."
      }
      #expect(!fixture.service.membershipMutationInFlight)
      #expect(control.submissions.count == 3)
      #expect(ownedRoomID(fixture.service) == nil)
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
func serve(_ result: GridRoomMutationResult, on control: GridAuthorityMembershipControl) {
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
