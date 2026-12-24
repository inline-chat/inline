import Foundation
@testable import InlineGrid
import InlineKit
import InlineProtocol
import Testing

/// Interfaces render the in-flight change, so leaving never reads as a paused
/// call and switching rooms never reads as moving one.
@Suite("Grid pending membership", .serialized)
@MainActor
struct GridPendingMembershipTests {
  @Test("leaving shows as leaving and its result clears the call without waiting for Home")
  func leaveClearsCallFromItsResult() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit()
      try await fixture.enableTransferForPublicActions()
      let joined = try #require(fixture.service.grid(spaceID: 42))

      fixture.service.leaveCurrentRoom(spaceID: 42)
      #expect(fixture.service.pendingMembership == .leave(spaceID: 42))
      #expect(!fixture.service.hasLocalAdmission)

      var left = joined
      left.clearCurrentRoomID()
      left.revision += 1
      left.rooms[0].avatars.removeAll(where: \.ownedByCurrentSession)
      // Home stays unavailable, so only the leave result can clear the call.
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.succeed(0, with: GridRoomMutationResult(grids: [left], credentials: nil, currentCall: nil))
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      #expect(fixture.service.pendingMembership == nil)
      #expect(fixture.service.currentCall == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a new claim while in a call shows as joining and clears when it settles")
  func claimWhileInCallShowsJoining() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit()
      try await fixture.enableTransferForPublicActions()

      fixture.service.createAndJoin(spaceID: 42)
      #expect(fixture.service.pendingMembership == .create(spaceID: 42))
      #expect(fixture.service.currentCall?.ownedByCurrentSession == true)

      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.fail(0)
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      #expect(fixture.service.pendingMembership == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a room picked while a join is at the server shows at once and is sent once it settles")
  func pickDuringJoinIsHeldThenSent() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.join(roomID: 9)
      // Never dropped, never disabled: the newest pick is yours right away.
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 9))
      #expect(ownedRoomID(fixture.service) == 9)
      #expect(control.submissions.count == 1)

      control.succeed(0, with: joined(fixture, roomID: 8, membershipID: "membership-b", revision: 2))
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(fixture.service.pendingMembership == .join(spaceID: 42, roomID: 9))
      #expect(ownedRoomID(fixture.service) == 9)
      #expect(!fixture.service.hasLocalAdmission)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("picking the room already being joined again sends it once more, since the call may have moved meanwhile")
  func pickingBackTheJoiningRoomIsSentAgain() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8, 9])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.join(roomID: 9)
      fixture.service.join(roomID: 8)
      #expect(ownedRoomID(fixture.service) == 8)

      let landed = joined(fixture, roomID: 8, membershipID: "membership-b", revision: 2)
      control.succeed(0, with: landed)
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(ownedRoomID(fixture.service) == 8)
      // Nothing changed hands, so the server answers with the same call.
      control.succeed(1, with: landed)
      try await eventuallyGridAuthority { fixture.service.hasLocalAdmission }
      #expect(!fixture.service.membershipMutationInFlight)
      #expect(control.submissions.count == 2)
      #expect(ownedRoomID(fixture.service) == 8)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("leaving and picking the same room again while it is being joined ends in the room")
  func pickingTheRoomAgainAfterLeaveIsSent() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.join(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.leaveCurrentRoom(spaceID: 42)
      fixture.service.join(roomID: 8)
      #expect(ownedRoomID(fixture.service) == 8)

      let landed = joined(fixture, roomID: 8, membershipID: "membership-b", revision: 2)
      control.succeed(0, with: landed)
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(control.submissions[1].expectedMembershipID == "membership-b")
      control.succeed(1, with: landed)
      try await eventuallyGridAuthority { fixture.service.hasLocalAdmission }
      #expect(ownedRoomID(fixture.service) == 8)
      #expect(control.submissions.count == 2)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a new room shows as a stand-in with you in it, and a failure puts you back")
  func newRoomShowsAsStandIn() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit()
      try await fixture.enableTransferForPublicActions()

      fixture.service.createAndJoin(spaceID: 42)
      // Plain values: `#expect` can't decompose calls that take a key path.
      let placeholder = fixture.service.grid(spaceID: 42)?.rooms.first(where: \.isLocalPlaceholder)
      let standIn = try #require(placeholder)
      let ownsStandIn = standIn.avatars.contains(where: \.ownedByCurrentSession)
      #expect(ownsStandIn)
      // Controls outside the room, like the Mac's floating call, find your microphone through this.
      #expect(standIn.spaceID == 42)
      #expect(ownedRoomID(fixture.service) == standIn.id)

      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.fail(0)
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      #expect(fixture.service.grid(spaceID: 42)?.rooms.contains(where: \.isLocalPlaceholder) == false)
      #expect(ownedRoomID(fixture.service) == 7)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("bringing the call here puts you in the room from the tap, with the microphone and Leave")
  func moveIsInTheRoomFromTheTap() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, defaultsValues: ["grid.microphoneEnabled": true])
    let sounds = SoundLog()
    fixture.service.configurePlatformEffects(sounds.effects)
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control)
      let phone = try #require(fixture.service.currentCall)
      #expect(GridLocalCall(store: fixture.service) == .elsewhere(phone))

      fixture.service.enter(roomID: 7)
      #expect(GridLocalCall(store: fixture.service) == .joining(spaceID: 42, roomID: 7))
      #expect(ownedRoomID(fixture.service) == 7)
      #expect(fixture.service.currentSessionRoom?.id == 7)
      // Your face stays where it was, shown once and muted.
      #expect(roomUserIDs(fixture.service, roomID: 7) == [1, 2])
      #expect(!fixture.service.media.isMicrophoneEnabled)
      #expect(ownedMicrophone(fixture.service) == false)
      #expect(sounds.played == [.join])

      fixture.service.toggleMicrophone(spaceID: 42)
      #expect(fixture.service.media.isMicrophoneEnabled)
      #expect(ownedMicrophone(fixture.service) == true)

      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(control.submissions[0].method == .moveGridCallHere)
      let here = fixture.claimResult(membershipID: "membership-here", revision: 3, extraRoomIDs: [8])
      control.setupHome?.currentCall = try #require(here.currentCall)
      control.succeed(0, with: here)
      try await eventuallyGridAuthority { fixture.service.hasLocalAdmission }
      // What you chose while waiting is what the room gets.
      #expect(fixture.service.media.isMicrophoneEnabled)
      #expect(ownedMicrophone(fixture.service) == true)
      #expect(ownedRoomID(fixture.service) == 7)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("leaving while the call is still on its way here leaves at once")
  func leaveDuringMove() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    let sounds = SoundLog()
    fixture.service.configurePlatformEffects(sounds.effects)
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control)

      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.leaveCurrentRoom(spaceID: 42)
      fixture.service.leaveCurrentRoom(spaceID: 42)
      #expect(GridLocalCall(store: fixture.service) == .none)
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(sounds.played == [.join, .leave])

      // The move landed anyway. A read that says so before its answer comes
      // doesn't put you back on screen.
      let here = fixture.claimResult(membershipID: "membership-here", revision: 3, extraRoomIDs: [8])
      control.setupGrid = .with {
        $0.grid = here.grids[0]
        $0.grid.callTransferEnabled = true
        $0.currentCall = here.currentCall!
      }
      await readGrid(fixture)
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(fixture.service.currentSessionRoom == nil)
      #expect(roomUserIDs(fixture.service, roomID: 7) == [2])

      // The call ends at the server too.
      control.succeed(0, with: here)
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .leaveGridRoom)
      #expect(!fixture.service.hasLocalAdmission)
      // Its answer never puts you back on screen.
      #expect(roomUserIDs(fixture.service, roomID: 7) == [2])
      #expect(GridLocalCall(store: fixture.service) == .none)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a refused move gives the call back to the device that has it", arguments: [true, false])
  func refusedMoveGivesCallBack(canReadAgain: Bool) async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control)
      let phone = try #require(fixture.service.currentCall)

      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(ownedRoomID(fixture.service) == 7)
      if !canReadAgain {
        control.setupHome = nil
        control.setupGrid = nil
      }
      control.fail(0)
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      #expect(GridLocalCall(store: fixture.service) == .elsewhere(phone))
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(roomUserIDs(fixture.service, roomID: 7) == [1, 2])
      #expect(control.submissions.count == 1)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a move answered after the phone took the call again leaves it on the phone")
  func lateMoveGivesCallBack() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control)

      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      let phone = servePhoneCall(fixture, control, membershipID: "membership-phone-again", revision: 5)
      await readGrid(fixture)
      #expect(ownedRoomID(fixture.service) == 7)

      // Older than what is already showing, so its grid can't correct the screen.
      control.succeed(0, with: fixture.claimResult(membershipID: "membership-here", revision: 3, extraRoomIDs: [8]))
      try await eventuallyGridAuthority { GridLocalCall(store: fixture.service) == .elsewhere(phone) }
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(roomUserIDs(fixture.service, roomID: 7) == [1, 2])
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a room tapped during a move goes out after it, even if the phone took the call meanwhile: the newest tap wins")
  func tapDuringMoveIsSentAfterIt() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control)

      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.enter(roomID: 8)
      fixture.service.enter(roomID: 7)
      #expect(ownedRoomID(fixture.service) == 7)
      // The phone takes the call before this device sends the room it tapped.
      servePhoneCall(fixture, control, membershipID: "membership-phone-again", revision: 5)
      await readGrid(fixture)

      control.succeed(0, with: fixture.claimResult(membershipID: "membership-here", revision: 3, extraRoomIDs: [8]))
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(ownedRoomID(fixture.service) == 7)
      // The join takes the call back, and the reads after it say so.
      let here = fixture.claimResult(membershipID: "membership-here-again", revision: 6, extraRoomIDs: [8])
      serveOwnCall(control, here)
      control.succeed(1, with: here)
      try await eventuallyGridAuthority { fixture.service.hasLocalAdmission }
      #expect(fixture.service.currentCall?.membershipID == "membership-here-again")
      #expect(ownedRoomID(fixture.service) == 7)
      #expect(roomUserIDs(fixture.service, roomID: 7) == [1, 2])
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test(
    "a room tapped again after the phone took the call is sent, whatever the first tap's late answer says",
    arguments: [Int64(3), 5]
  )
  func tapAfterPhoneTookTheCallIsSent(answerRevision: Int64) async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.enter(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      // That join landed, and then the phone took the call.
      servePhoneCall(fixture, control, membershipID: "membership-phone", revision: 5)
      await readGrid(fixture)
      fixture.service.enter(roomID: 7)
      fixture.service.enter(roomID: 8)

      // Its rooms were read either before the phone came in or after.
      let claim = joined(fixture, roomID: 8, membershipID: "membership-b", revision: answerRevision)
      let grids = answerRevision == 5 ? [try #require(control.setupGrid).grid] : claim.grids
      control.succeed(0, with: GridRoomMutationResult(grids: grids, credentials: nil, currentCall: claim.currentCall))
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      // The server takes the newest join whatever call it names.
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(ownedRoomID(fixture.service) == 8)
      // The server no longer says the phone has it.
      control.setupHome = nil
      control.setupGrid = nil
      control.succeed(1, with: joined(fixture, roomID: 8, membershipID: "membership-c", revision: 6))
      try await eventuallyGridAuthority { fixture.service.hasLocalAdmission }
      #expect(ownedRoomID(fixture.service) == 8)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a friend who walks in while your join is being answered is heard")
  func friendWalkingInDuringJoinIsHeard() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()

      fixture.service.enter(roomID: 8)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      let alone = joined(fixture, roomID: 8, membershipID: "membership-b", revision: 2)
      var grid = alone.grids[0]
      grid.revision = 3
      grid.callTransferEnabled = true
      let index = try #require(grid.rooms.firstIndex { $0.id == 8 })
      grid.rooms[index].avatars.append(.with {
        $0.user = .with { $0.id = 5 }
        $0.membershipID = "friend"
      })
      grid.rooms[index].connection = .with {
        $0.roomID = 8
        $0.generation = 1
      }
      control.setupGrid = .with {
        $0.grid = grid
        $0.currentCall = alone.currentCall!
      }
      // The server says it once, and that read is on its way when the answer arrives.
      control.holdsNextGridRead = true
      let news = Task { await readGrid(fixture) }
      try await eventuallyGridAuthority { control.heldGridRead != nil }
      control.succeed(0, with: alone)
      try await eventuallyGridAuthority { fixture.service.hasLocalAdmission }
      #expect(fixture.service.mediaSessionIdentity == nil)

      control.releaseGridRead()
      try await eventuallyGridAuthority { fixture.service.mediaSessionIdentity != nil }
      #expect(roomUserIDs(fixture.service, roomID: 8) == [1, 5])
      await news.value
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a move sent again after its answer was lost keeps the microphone you opened while waiting")
  func resentMoveKeepsMicrophone() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control)

      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.toggleMicrophone(spaceID: 42)
      #expect(fixture.service.media.isMicrophoneEnabled)

      control.loseReply(0)
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .moveGridCallHere)
      #expect(ownedRoomID(fixture.service) == 7)
      #expect(fixture.service.media.isMicrophoneEnabled)
      #expect(ownedMicrophone(fixture.service) == true)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a move answered that its call changed meanwhile is final: the call shows where it went")
  func moveForChangedCallIsFinal() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control)

      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      // The phone switched rooms first: a new call, so the server moves nothing
      // and answers with the rooms as they are.
      let phone = servePhoneCall(fixture, control, membershipID: "membership-phone-again", revision: 5, roomID: 8)
      var unmoved = GridRoomMutationResult(
        grids: [try #require(control.setupGrid).grid], credentials: nil, currentCall: phone
      )
      unmoved.moved = false
      control.succeed(0, with: unmoved)
      try await eventuallyGridAuthority { GridLocalCall(store: fixture.service) == .elsewhere(phone) }
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(control.submissions.count == 1)
      #expect(fixture.service.lastError == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a room picked during a move shows your own microphone choice from the tap")
  func pickDuringMoveShowsSavedMicrophone() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, defaultsValues: ["grid.microphoneEnabled": true])
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control)

      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(ownedMicrophone(fixture.service) == false)
      fixture.service.enter(roomID: 8)
      #expect(ownedRoomID(fixture.service) == 8)
      #expect(fixture.service.media.isMicrophoneEnabled)
      #expect(ownedMicrophone(fixture.service) == true)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("rooms that load while the call is on its way show you in it, until a refusal")
  func gridLoadsDuringMove() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await carryCallOnPhone(fixture, control, loadsGrid: false)
      let phone = try #require(fixture.service.currentCall)
      #expect(fixture.service.grid(spaceID: 42) == nil)

      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      await readGrid(fixture)
      #expect(ownedRoomID(fixture.service) == 7)
      #expect(roomUserIDs(fixture.service, roomID: 7) == [1, 2])
      #expect(ownedMicrophone(fixture.service) == false)

      control.fail(0)
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      #expect(GridLocalCall(store: fixture.service) == .elsewhere(phone))
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(roomUserIDs(fixture.service, roomID: 7) == [1, 2])
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("an automatic resume that lost the call to the phone takes you off the screen")
  func refusedResumeGivesCallBack() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      let mine = fixture.claimResult(membershipID: "membership-before-restart", revision: 2, extraRoomIDs: [8])
      servePhoneCall(fixture, control, membershipID: "membership-phone", revision: 3)
      let phoneHome = control.setupHome
      control.setupHome?.currentCall = try #require(mine.currentCall)
      try await fixture.goOnline()
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      #expect(control.submissions[0].method == .moveGridCallHere)
      await readGrid(fixture)
      #expect(ownedRoomID(fixture.service) == 7)

      // The server's refusal carries no grid.
      control.setupHome = phoneHome
      let phone = try #require(phoneHome?.currentCall)
      control.succeed(0, with: GridRoomMutationResult(grids: [], credentials: nil, currentCall: phone, moved: false))
      try await eventuallyGridAuthority { GridLocalCall(store: fixture.service) == .elsewhere(phone) }
      #expect(ownedRoomID(fixture.service) == nil)
      #expect(roomUserIDs(fixture.service, roomID: 7) == [1, 2])
      #expect(control.submissions.count == 1)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  #if os(macOS)
  @Test("without call transfer, leaving a room never offers to resume it")
  func leaveWithoutCallTransfer() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      #expect(!fixture.service.callTransferEnabled)
      #expect(GridLocalCall(store: fixture.service) == .active(spaceID: 42, roomID: 7, link: .live))
      var left = try #require(fixture.service.grid(spaceID: 42))

      fixture.service.leaveCurrentRoom(spaceID: 42)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      left.clearCurrentRoomID()
      left.revision += 1
      left.rooms[0].avatars.removeAll(where: \.ownedByCurrentSession)
      control.succeed(0, with: GridRoomMutationResult(grids: [left], credentials: nil, currentCall: nil))
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      #expect(GridLocalCall(store: fixture.service) == .none)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }
  #endif

  @Test("tapping the room you just left joins it again, whichever comes first")
  func reenteringTheRoomJustLeft() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      let joined = try #require(fixture.service.grid(spaceID: 42))

      fixture.service.leaveCurrentRoom(spaceID: 42)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      fixture.service.enter(roomID: 7)
      #expect(GridLocalCall(store: fixture.service) == .joining(spaceID: 42, roomID: 7))
      #expect(ownedRoomID(fixture.service) == 7)

      var left = joined
      left.clearCurrentRoomID()
      left.revision += 1
      left.rooms[0].avatars.removeAll(where: \.ownedByCurrentSession)
      control.succeed(0, with: GridRoomMutationResult(grids: [left], credentials: nil, currentCall: nil))
      try await eventuallyGridAuthority { control.submissions.count == 2 }
      #expect(control.submissions[1].method == .joinGridRoom)
      #expect(ownedRoomID(fixture.service) == 7)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("your face on a first join is the photo the server's answer will name")
  func ownFaceCarriesItsPhoto() {
    var user = InlineKit.User(id: 1, email: nil, firstName: "Mo", lastName: nil, username: "mo")
    user.profileCdnUrl = "https://cdn.invalid/mo"
    user.profileFileUniqueId = "unique"
    user.profilePhotoId = 55
    user.profileStrippedThumb = Data([1, 2, 3])
    user.profilePhotoTransparent = true
    let face = InlineKit.User(from: GridRoomService.gridFace(of: user, id: 1))
    #expect(face.firstName == "Mo")
    #expect(face.profilePhotoId == 55)
    #expect(face.profileStrippedThumb == Data([1, 2, 3]))
    #expect(face.profilePhotoTransparent == true)
    #expect(face.profileFileUniqueId == "unique")
    #expect(!GridRoomService.gridFace(of: nil, id: 1).hasProfilePhoto)
  }

  @Test("joining is a wait, being alone in a room is not")
  func aloneInARoomIsNotPending() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      try await fixture.admit(extraRoomIDs: [8])
      try await fixture.enableTransferForPublicActions()
      #expect(GridLocalCall(store: fixture.service) == .active(spaceID: 42, roomID: 7, link: .live))
      #expect(!GridLocalCall(store: fixture.service).isPending)

      fixture.service.enter(roomID: 8)
      #expect(GridLocalCall(store: fixture.service).isPending)
      try await eventuallyGridAuthority { control.submissions.count == 1 }
      control.succeed(0, with: joined(fixture, roomID: 8, membershipID: "membership-b", revision: 2))
      try await eventuallyGridAuthority { fixture.service.hasLocalAdmission }
      #expect(GridLocalCall(store: fixture.service) == .active(spaceID: 42, roomID: 8, link: .alone))
      #expect(!GridLocalCall(store: fixture.service).isPending)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }
}

@MainActor
private final class SoundLog {
  private(set) var played: [GridPlatformEffects.Sound] = []

  var effects: GridPlatformEffects {
    var effects = GridPlatformEffects()
    effects.playSound = { [weak self] in self?.played.append($0) }
    return effects
  }
}

/// The user's phone carries the call in room 7, first in the row, and this
/// device has read that.
@MainActor
private func carryCallOnPhone(
  _ fixture: GridAuthorityTestFixture,
  _ control: GridAuthorityMembershipControl,
  loadsGrid: Bool = true
) async throws {
  servePhoneCall(fixture, control, membershipID: "membership-phone", revision: 2)
  try await fixture.goOnline()
  await fixture.service.loadHome()
  #expect(fixture.service.currentCall?.membershipID == "membership-phone")
  if loadsGrid {
    await readGrid(fixture)
    #expect(roomUserIDs(fixture.service, roomID: 7) == [1, 2])
    #expect(ownedRoomID(fixture.service) == nil)
  }
}

/// What the server says while the phone has the call.
@MainActor
@discardableResult
private func servePhoneCall(
  _ fixture: GridAuthorityTestFixture,
  _ control: GridAuthorityMembershipControl,
  membershipID: String,
  revision: Int64,
  roomID: Int64 = 7
) -> GridCurrentCall {
  let base = fixture.claimResult(membershipID: membershipID, revision: revision, extraRoomIDs: [8])
  var call = base.currentCall!
  call.ownedByCurrentSession = false
  call.roomID = roomID
  var grid = base.grids[0]
  grid.callTransferEnabled = true
  grid.rooms[0].avatars[0].ownedByCurrentSession = false
  if roomID != 7, let index = grid.rooms.firstIndex(where: { $0.id == roomID }) {
    grid.rooms[index].avatars.append(grid.rooms[0].avatars.removeFirst())
  }
  grid.clearCurrentRoomID()
  control.setupHome = .with {
    $0.spaces = [.with { $0.spaceID = 42
      $0.activeAvatarCount = 2
    }]
    $0.currentCall = call
    $0.callTransferEnabled = true
  }
  control.setupGrid = .with {
    $0.grid = grid
    $0.currentCall = call
  }
  return call
}

/// What the server says once a claim of this device landed.
@MainActor
private func serveOwnCall(_ control: GridAuthorityMembershipControl, _ claim: GridRoomMutationResult) {
  var grid = claim.grids[0]
  grid.callTransferEnabled = true
  control.setupHome = .with {
    $0.spaces = [.with { $0.spaceID = 42
      $0.activeAvatarCount = 2
    }]
    if let call = claim.currentCall { $0.currentCall = call }
    $0.callTransferEnabled = true
  }
  control.setupGrid = .with {
    $0.grid = grid
    if let call = claim.currentCall { $0.currentCall = call }
  }
}

/// Reads the rooms the way the app does when the server says they changed.
@MainActor
private func readGrid(_ fixture: GridAuthorityTestFixture) async {
  await fixture.service.handle(GridEvent.with { $0.changed = .with { $0.spaceIds = [42] } })
}

@MainActor
private func roomUserIDs(_ service: GridRoomService, roomID: Int64) -> [Int64] {
  service.grid(spaceID: 42)?.rooms.first { $0.id == roomID }?.avatars.map(\.user.id) ?? []
}

@MainActor
private func ownedMicrophone(_ service: GridRoomService) -> Bool? {
  service.grid(spaceID: 42)?.rooms.lazy.flatMap(\.avatars).first(where: \.ownedByCurrentSession)?.microphoneEnabled
}

@MainActor
private func ownedRoomID(_ service: GridRoomService) -> Int64? {
  service.grid(spaceID: 42)?.rooms.first(where: { $0.avatars.contains(where: \.ownedByCurrentSession) })?.id
}

/// The server's answer to a join: you in `roomID`, rooms 7–9 still listed.
@MainActor
private func joined(
  _ fixture: GridAuthorityTestFixture,
  roomID: Int64,
  membershipID: String,
  revision: Int64
) -> GridRoomMutationResult {
  let base = fixture.claimResult(membershipID: membershipID, revision: revision, extraRoomIDs: [8, 9])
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
