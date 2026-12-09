import Foundation
import Testing
@testable import RealtimeV2

@Suite("Sync connection presentation", .serialized)
struct SyncConnectionPresentationTests {
  @Test("platform policies expose sync status promptly and hide immediately")
  func platformPolicies() {
    #expect(RealtimeConnectionDisplayPolicy.iOS.showDelaySeconds(for: .coldStart) == 0)
    #expect(RealtimeConnectionDisplayPolicy.iOS.showDelaySeconds(for: .reconnect) == 0.3)
    #expect(RealtimeConnectionDisplayPolicy.iOS.hideDelaySeconds == 0)
    #expect(RealtimeConnectionDisplayPolicy.macOS.showDelaySeconds(for: .coldStart) == 0)
    #expect(RealtimeConnectionDisplayPolicy.macOS.showDelaySeconds(for: .reconnect) == 1)
    #expect(RealtimeConnectionDisplayPolicy.macOS.hideDelaySeconds == 0)
  }

  @Test("iOS cold connection is visible on the first state projection")
  @MainActor
  func immediateColdStart() {
    let state = RealtimeState(displayPolicy: .iOS)
    state.applyConnectionState(.connecting)
    #expect(state.displayedConnectionState == .connecting)
    state.applyConnectionState(.updating)
    #expect(state.displayedConnectionState == .updating)
    state.applyConnectionState(.connected)
    #expect(state.displayedConnectionState == nil)
  }

  @Test("a transient reconnect and catch-up never flash after recovery")
  @MainActor
  func transientReconnectStaysHidden() async throws {
    let state = RealtimeState(displayPolicy: .iOS)
    state.applyConnectionState(.connected)
    state.applyConnectionState(.connecting)
    try await Task.sleep(for: .milliseconds(50))
    state.applyConnectionState(.updating)
    #expect(state.displayedConnectionState == nil)
    state.applyConnectionState(.connected)
    #expect(state.displayedConnectionState == nil)
    try await Task.sleep(for: .milliseconds(350))
    #expect(state.displayedConnectionState == nil)
  }

  @Test("sync work that starts while connected stays hidden for its first second on both platforms")
  @MainActor
  func connectedUpdatingStaysHidden() async throws {
    #expect(RealtimeConnectionDisplayPolicy.iOS.connectedUpdatingDelaySeconds == 1)
    #expect(RealtimeConnectionDisplayPolicy.macOS.connectedUpdatingDelaySeconds == 1)

    let state = RealtimeState(displayPolicy: .iOS)
    state.applyConnectionState(.connected)
    state.applyConnectionState(.updating)
    try await Task.sleep(for: .milliseconds(500))
    #expect(state.displayedConnectionState == nil)
    state.applyConnectionState(.connected)
    try await Task.sleep(for: .milliseconds(600))
    #expect(state.displayedConnectionState == nil)
  }

  @Test("long sync work while connected shows Updating after the connected grace")
  @MainActor
  func longConnectedUpdatingShows() async throws {
    let state = RealtimeState(displayPolicy: .init(
      coldStartDelaySeconds: 0,
      reconnectDelaySeconds: 0.05,
      hideDelaySeconds: 0,
      connectedUpdatingDelaySeconds: 0.3
    ))
    state.applyConnectionState(.connected)
    state.applyConnectionState(.updating)
    try await Task.sleep(for: .milliseconds(150))
    #expect(state.displayedConnectionState == nil)
    try await Task.sleep(for: .milliseconds(400))
    #expect(state.displayedConnectionState == .updating)
  }

  @Test("a lost connection during the connected grace shows Connecting at the reconnect delay")
  @MainActor
  func connectingCutsConnectedGraceShort() async throws {
    let state = RealtimeState(displayPolicy: .init(
      coldStartDelaySeconds: 0,
      reconnectDelaySeconds: 0.1,
      hideDelaySeconds: 0,
      connectedUpdatingDelaySeconds: 5
    ))
    state.applyConnectionState(.connected)
    state.applyConnectionState(.updating)
    try await Task.sleep(for: .milliseconds(50))
    state.applyConnectionState(.connecting)
    try await Task.sleep(for: .milliseconds(400))
    #expect(state.displayedConnectionState == .connecting)
  }

  @Test("catch-up after a reconnect keeps the reconnect grace, not the connected one")
  @MainActor
  func reconnectCatchUpUsesReconnectGrace() async throws {
    let state = RealtimeState(displayPolicy: .init(
      coldStartDelaySeconds: 0,
      reconnectDelaySeconds: 0.1,
      hideDelaySeconds: 0,
      connectedUpdatingDelaySeconds: 5
    ))
    state.applyConnectionState(.connected)
    state.applyConnectionState(.connecting)
    try await Task.sleep(for: .milliseconds(30))
    state.applyConnectionState(.updating)
    try await Task.sleep(for: .milliseconds(400))
    #expect(state.displayedConnectionState == .updating)
  }
}
