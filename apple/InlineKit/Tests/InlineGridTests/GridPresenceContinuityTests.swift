import Foundation
@testable import InlineGrid
import InlineProtocol
@testable import InlineRTC
import Testing

/// A restart, staying alone, or a long connected call must never push the user
/// out of a room by itself.
@Suite("Grid presence continuity", .serialized)
@MainActor
struct GridPresenceContinuityTests {
  @MainActor
  final class ActiveFlag {
    var isActive: Bool
    init(_ isActive: Bool) { self.isActive = isActive }
  }

  private func listOwnedCall(_ control: GridAuthorityMembershipControl) {
    control.setupHome = .with {
      $0.spaces = [.with { $0.spaceID = 42
        $0.activeAvatarCount = 1
      }]
      $0.currentCall = .with {
        $0.callID = "call-a"
        $0.membershipID = "membership-a"
        $0.spaceID = 42
        $0.roomID = 7
        $0.ownedByCurrentSession = true
      }
      $0.callTransferEnabled = true
    }
  }

  private func moves(_ control: GridAuthorityMembershipControl) -> Int {
    control.submissions.filter { $0.method == .moveGridCallHere }.count
  }

  @Test("a restart resumes this session's call once, listen-only, keeping the saved preference")
  func restartResumesOnceListenOnly() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control, defaultsValues: ["grid.microphoneEnabled": true])
    do {
      try await fixture.seedAccount()
      listOwnedCall(control)
      try await fixture.goOnline()
      try await eventuallyGridAuthority { moves(control) == 1 }
      #expect(!fixture.service.media.isMicrophoneEnabled)
      #expect(fixture.defaults.bool(forKey: "grid.microphoneEnabled"))

      // A failed resume leaves the call to the user's Resume, never a loop.
      control.fail(0)
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      await fixture.service.loadHome()
      #expect(fixture.service.currentCall?.ownedByCurrentSession == true)
      #expect(!fixture.service.hasLocalAdmission)
      try await Task.sleep(for: .milliseconds(100))
      #expect(moves(control) == 1)

      // An explicit Resume is listen-only too, and never rewrites the choice.
      fixture.service.moveCallHere()
      try await eventuallyGridAuthority { moves(control) == 2 }
      #expect(!fixture.service.media.isMicrophoneEnabled)
      #expect(fixture.defaults.bool(forKey: "grid.microphoneEnabled"))
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a restart's resume whose answer is lost is never sent again on its own, however long the connection is gone")
  func lostResumeIsNotSentAgain() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      listOwnedCall(control)
      try await fixture.goOnline()
      try await eventuallyGridAuthority { moves(control) == 1 }

      await fixture.service.handle(GridRoomLifecycleEvent.realtimeConnection(.connecting))
      control.loseReply(0)
      try await eventuallyGridAuthority { !fixture.service.membershipMutationInFlight }
      try await fixture.goOnline()
      try await Task.sleep(for: .milliseconds(200))
      #expect(moves(control) == 1)
      #expect(!fixture.service.hasLocalAdmission)
      #expect(fixture.service.lastError == nil)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a background app resumes only once it is active")
  func resumeWaitsForActiveApp() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    let flag = ActiveFlag(false)
    var effects = GridPlatformEffects()
    effects.isApplicationActive = { flag.isActive }
    fixture.service.configurePlatformEffects(effects)
    do {
      try await fixture.seedAccount()
      listOwnedCall(control)
      try await fixture.goOnline()
      try await Task.sleep(for: .milliseconds(100))
      #expect(moves(control) == 0)

      flag.isActive = true
      await fixture.service.loadHome()
      try await eventuallyGridAuthority { moves(control) == 1 }
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("an explicit Grid action in this process prevents an automatic resume")
  func explicitActionPreventsResume() async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      try await fixture.seedAccount()
      fixture.service.join(roomID: 999)
      listOwnedCall(control)
      try await fixture.goOnline()
      try await Task.sleep(for: .milliseconds(100))
      #expect(moves(control) == 0)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }

  @Test("a wrong clock cannot make a new token look expired, or an old one look valid", arguments: [
    (serverSays: -600.0, believed: 60.0),
    (serverSays: 240.0, believed: 240.0),
    (serverSays: 3_600.0, believed: 300.0),
  ])
  func tokenExpirySurvivesAWrongClock(serverSays: Double, believed: Double) {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let expiry = GridRoomService.localExpiry(of: 1_800_000_000 + Int64(serverSays), receivedAt: now)
    #expect(expiry.timeIntervalSince(now) == believed)
  }

  @Test("a connected call refreshes credentials before they expire without reconnecting", arguments: [
    (expiresIn: 60.0, refreshes: 1),
    (expiresIn: 240.0, refreshes: 0),
  ])
  func connectedCredentialsStayFresh(expiresIn: Double, refreshes: Int) async throws {
    let control = GridAuthorityMembershipControl()
    let fixture = GridAuthorityTestFixture(control: control)
    do {
      let token = try await fixture.seedAccount()
      // iOS joins only once the server says calls can move between devices.
      let base = fixture.claimResult(membershipID: "membership-a")
      listOwnedCall(control)
      control.setupHome?.currentCall = try #require(base.currentCall)
      fixture.service.join(roomID: 999)
      try await fixture.goOnline()
      var expiring = try #require(base.credentials)
      expiring.expiresAt = Int64(Date().addingTimeInterval(expiresIn).timeIntervalSince1970)
      let response = GridRoomMutationResult(grids: base.grids, credentials: expiring, currentCall: base.currentCall)
      let operation = GridMembershipOperation(
        kind: .join(roomID: 7), spaceID: 42, expectedMembershipID: "",
        intentRevision: 0, accountToken: token, microphoneEnabled: false,
        automaticMicrophoneChange: nil, accessRevision: 0, revision: 1, startedAt: Date()
      )
      await fixture.service.handle(.joined(operation, response))
      try await eventuallyGridAuthority { fixture.service.media.connectionState == .connected }

      var fresh = try #require(response.credentials)
      fresh.expiresAt = Int64(Date().addingTimeInterval(300).timeIntervalSince1970)
      control.setupConnection = fresh
      control.setupGrid = .with {
        $0.grid = response.grids[0]
        $0.grid.callTransferEnabled = true
        if let call = response.currentCall {
          $0.currentCall = call
        }
      }
      await fixture.service.handle(GridRoomLifecycleEvent.heartbeat)
      try await eventuallyGridAuthority { control.prepareConnectionCount == refreshes }
      try await Task.sleep(for: .milliseconds(100))
      #expect(control.prepareConnectionCount == refreshes)
      #expect(fixture.service.media.connectionState == .connected)
      #expect(await fixture.rtc.connectedIdentities.count == 1)
    } catch {
      await fixture.close()
      throw error
    }
    await fixture.close()
  }
}
