import Combine
import Foundation

public enum RealtimeConnectionDisplayPhase: Sendable {
  case coldStart
  case reconnect
}

public struct RealtimeConnectionDisplayPolicy: Sendable {
  public let coldStartDelaySeconds: TimeInterval
  public let reconnectDelaySeconds: TimeInterval
  public let hideDelaySeconds: TimeInterval
  /// How long sync work that starts while connected (a live update being applied, a gap fill) runs before
  /// "Updating" shows. Most of it finishes in a few hundred milliseconds, after every send and every incoming
  /// message; showing it then is a flicker, not news.
  public let connectedUpdatingDelaySeconds: TimeInterval

  public init(
    coldStartDelaySeconds: TimeInterval,
    reconnectDelaySeconds: TimeInterval,
    hideDelaySeconds: TimeInterval,
    connectedUpdatingDelaySeconds: TimeInterval = 1
  ) {
    self.coldStartDelaySeconds = coldStartDelaySeconds
    self.reconnectDelaySeconds = reconnectDelaySeconds
    self.hideDelaySeconds = hideDelaySeconds
    self.connectedUpdatingDelaySeconds = connectedUpdatingDelaySeconds
  }

  public static let iOS = RealtimeConnectionDisplayPolicy(
    coldStartDelaySeconds: 0,
    reconnectDelaySeconds: 0.3,
    hideDelaySeconds: 0,
    connectedUpdatingDelaySeconds: 1
  )

  public static let macOS = RealtimeConnectionDisplayPolicy(
    coldStartDelaySeconds: 0,
    reconnectDelaySeconds: 1,
    hideDelaySeconds: 0,
    connectedUpdatingDelaySeconds: 1
  )

  #if os(macOS)
  public static let `default` = macOS
  #else
  public static let `default` = iOS
  #endif

  public func showDelaySeconds(for phase: RealtimeConnectionDisplayPhase) -> TimeInterval {
    switch phase {
    case .coldStart:
      coldStartDelaySeconds
    case .reconnect:
      reconnectDelaySeconds
    }
  }
}

/// An ObservableObject class that represents the state of the Realtime connection for usage in SwiftUI views
public class RealtimeState: ObservableObject, @unchecked Sendable {
  // Private properties
  private weak var realtime: RealtimeV2?
  private var task: Task<Void, Never>?
  private var showTask: Task<Void, Never>?
  private var hideTask: Task<Void, Never>?
  /// The pending show is the connected-updating grace, which a lost connection doesn't wait out.
  private var showTaskIsConnectedUpdating = false
  /// UI-facing display policy. This only controls `displayedConnectionState`;
  /// it never feeds back into the engine's main `connectionState`.
  private let displayPolicy: RealtimeConnectionDisplayPolicy
  private var didReachConnectedState = false

  // Published properties
  @Published public var connectionState: RealtimeConnectionState = .connecting
  @Published public private(set) var displayedConnectionState: RealtimeConnectionState?

  // Publishers
  public var connectionStatePublisher: PassthroughSubject<RealtimeConnectionState, Never> = .init()
  public var displayedConnectionStatePublisher: PassthroughSubject<RealtimeConnectionState?, Never> = .init()

  public init(displayPolicy: RealtimeConnectionDisplayPolicy = .default) {
    self.displayPolicy = displayPolicy
  }

  public convenience init(
    displayDelaySeconds: TimeInterval,
    hideDelaySeconds: TimeInterval = 1
  ) {
    self.init(displayPolicy: RealtimeConnectionDisplayPolicy(
      coldStartDelaySeconds: displayDelaySeconds,
      reconnectDelaySeconds: displayDelaySeconds,
      hideDelaySeconds: hideDelaySeconds,
      connectedUpdatingDelaySeconds: displayDelaySeconds
    ))
  }

  @MainActor
  public func start(realtime: RealtimeV2) {
    self.realtime = realtime
    task?.cancel()
    showTask?.cancel()
    showTask = nil
    hideTask?.cancel()
    hideTask = nil

    // Subscribe to the realtime connection state
    task = Task { [weak self, weak realtime] in
      guard let states = await realtime?.connectionStates() else { return }
      for await state in states {
        guard let self, !Task.isCancelled else { return }
        self.applyConnectionState(state)
      }
    }
  }

  @MainActor
  public func stop() async {
    realtime = nil
    let stateTask = task
    task = nil
    stateTask?.cancel()
    showTask?.cancel()
    showTask = nil
    hideTask?.cancel()
    hideTask = nil
    await stateTask?.value
  }

  @MainActor
  func applyConnectionState(_ state: RealtimeConnectionState) {
    let displayPhase = currentDisplayPhase
    let wasConnected = connectionState == .connected
    connectionState = state
    connectionStatePublisher.send(state)
    updateDisplayedConnectionState(for: state, displayPhase: displayPhase, wasConnected: wasConnected)
    if state == .connected || state == .updating {
      didReachConnectedState = true
    }
  }

  @MainActor
  private func updateDisplayedConnectionState(
    for state: RealtimeConnectionState,
    displayPhase: RealtimeConnectionDisplayPhase,
    wasConnected: Bool
  ) {
    switch state {
      case .connected:
        showTask?.cancel()
        showTask = nil

        guard displayedConnectionState != nil else { return }
        let hideDelaySeconds = displayPolicy.hideDelaySeconds
        hideTask?.cancel()
        if hideDelaySeconds <= 0 {
          hideTask = nil
          setDisplayedConnectionState(nil)
          return
        }
        hideTask = Task { [weak self] in
          do {
            try await Task.sleep(for: .seconds(hideDelaySeconds))
          } catch {
            return
          }
          await MainActor.run {
            guard let self, !Task.isCancelled else { return }
            guard self.connectionState == .connected else { return }
            self.setDisplayedConnectionState(nil)
            self.hideTask = nil
          }
        }
      case .connecting, .updating:
        hideTask?.cancel()
        hideTask = nil

        if displayedConnectionState != nil {
          setDisplayedConnectionState(state)
          return
        }

        if showTask != nil {
          guard showTaskIsConnectedUpdating, state == .connecting else { return }
          showTask?.cancel()
          showTask = nil
        }
        let isConnectedUpdating = state == .updating && wasConnected && displayPhase == .reconnect
        let phaseDelaySeconds = displayPolicy.showDelaySeconds(for: displayPhase)
        let displayDelaySeconds = isConnectedUpdating
          ? max(phaseDelaySeconds, displayPolicy.connectedUpdatingDelaySeconds)
          : phaseDelaySeconds
        showTaskIsConnectedUpdating = isConnectedUpdating
        if displayDelaySeconds <= 0 {
          setDisplayedConnectionState(state)
          return
        }
        showTask = Task { [weak self] in
          do {
            try await Task.sleep(for: .seconds(displayDelaySeconds))
          } catch {
            return
          }
          await MainActor.run {
            guard let self, !Task.isCancelled else { return }
            guard self.connectionState != .connected else { return }
            self.setDisplayedConnectionState(self.connectionState)
            self.showTask = nil
          }
        }
    }
  }

  private var currentDisplayPhase: RealtimeConnectionDisplayPhase {
    didReachConnectedState ? .reconnect : .coldStart
  }

  @MainActor
  private func setDisplayedConnectionState(_ state: RealtimeConnectionState?) {
    guard displayedConnectionState != state else { return }
    displayedConnectionState = state
    displayedConnectionStatePublisher.send(state)
  }

  deinit {
    task?.cancel()
    task = nil
    showTask?.cancel()
    showTask = nil
    hideTask?.cancel()
    hideTask = nil
  }
}
