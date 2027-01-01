import Auth
import Combine
import Foundation
import InlineProtocol
import Logger
#if os(macOS)
import AppKit
#endif

/// Zen: only urgent nudges reach the user and there is no badge, on any of their devices.
///
/// The server keeps it as a value that ends by itself. The Mac that starts Zen renews it until that Mac
/// is locked or asleep, so nothing stays in Zen for long after a Mac that is gone.
@MainActor
public final class ZenMode: ObservableObject {
  public static let shared = ZenMode(
    accounts: Auth.shared.$currentUserId.eraseToAnyPublisher(),
    send: ZenMode.sendToServer
  )

  enum Request: Equatable, Sendable { case start, renew, end }
  /// Answers whether Zen is on.
  typealias Send = @Sendable (Request) async throws -> Bool

  /// How long a start or a renewal lasts, and how much of it is left when the next one is due.
  nonisolated static let lease: TimeInterval = 15 * 60
  static let renewWhenLeft: TimeInterval = 10 * 60
  private static let checkEvery: TimeInterval = 60
  private static let storageKey = "zenMode"

  @Published public private(set) var isOn = false

  /// Changes with every start, end and server value, so an older answer can't undo a newer one.
  private(set) var revision = 0

  private var until: Date?
  /// This device started it and keeps it going.
  private(set) var isKept = false
  private var userID: Int64?
  private var timer: Task<Void, Never>?
  private var cancellables = Set<AnyCancellable>()
  private let defaults: UserDefaults
  private let send: Send
  private let now: @MainActor () -> Date
  private let log = Log.scoped("ZenMode")

  /// What a restart of the app needs to show Zen from the first moment and go on with it.
  private struct Stored: Codable {
    var userID: Int64
    var until: Date
    var isKept: Bool
  }

  init(
    accounts: AnyPublisher<Int64?, Never>,
    defaults: UserDefaults = .shared,
    send: @escaping Send,
    now: @escaping @MainActor () -> Date = { Date() }
  ) {
    self.defaults = defaults
    self.send = send
    self.now = now

    accounts
      .removeDuplicates()
      .sink { [weak self] userID in
        MainActor.assumeIsolated { self?.load(for: userID) }
      }
      .store(in: &cancellables)
    #if os(macOS)
    endWhenUserLeaves()
    #endif
  }

  deinit {
    timer?.cancel()
  }

  // MARK: - Actions

  /// Shows the change at once and takes it back when the server can't be reached.
  public func setOn(_ on: Bool) async throws {
    guard on != isOn, userID != nil else { return }
    let before = (until: until, isKept: isKept)
    let revision = change(until: on ? now().addingTimeInterval(Self.lease) : nil, isKept: on)
    do {
      let isOn = try await send(on ? .start : .end)
      guard revision == self.revision, isOn != on else { return }
      change(until: nil, isKept: false)
    } catch {
      if revision == self.revision { change(until: before.until, isKept: before.isKept) }
      throw error
    }
  }

  /// A server value: an update from another device, or the state read with the settings.
  func take(_ zen: InlineProtocol.Zen, askedAt revision: Int? = nil) {
    guard userID != nil, revision == nil || revision == self.revision else { return }
    let until = zen.until > 0 ? Date(timeIntervalSince1970: TimeInterval(zen.until)) : nil
    change(until: until, isKept: isKept)
  }

  // MARK: - State

  @discardableResult
  private func change(until: Date?, isKept: Bool) -> Int {
    revision += 1
    self.until = until.flatMap { $0 > now() ? $0 : nil }
    self.isKept = isKept && self.until != nil
    let isOn = self.until != nil
    if isOn != self.isOn { self.isOn = isOn }
    store()
    schedule()
    return revision
  }

  private func schedule() {
    timer?.cancel()
    timer = nil
    guard let until else { return }
    let left = max(0, until.timeIntervalSince(now()))
    let wait = isKept ? min(left, Self.checkEvery) : left
    timer = Task { [weak self] in
      try? await Task.sleep(for: .seconds(wait))
      guard !Task.isCancelled else { return }
      await self?.check()
    }
  }

  /// Renews Zen when that is due, and ends it when its time has come.
  func check() async {
    if isKept, let until, until.timeIntervalSince(now()) <= Self.renewWhenLeft {
      let revision = revision
      do {
        let isOn = try await send(.renew)
        guard revision == self.revision else { return }
        change(until: isOn ? now().addingTimeInterval(Self.lease) : nil, isKept: isOn)
        return
      } catch {
        // The next check tries again, until the time is over.
        guard revision == self.revision else { return }
      }
    }
    change(until: until, isKept: isKept)
  }

  // MARK: - Storage

  private func load(for userID: Int64?) {
    guard userID != self.userID else { return }
    self.userID = userID
    let stored = defaults.data(forKey: Self.storageKey)
      .flatMap { try? JSONDecoder().decode(Stored.self, from: $0) }
      .flatMap { $0.userID == userID ? $0 : nil }
    change(until: stored?.until, isKept: stored?.isKept ?? false)
  }

  private func store() {
    guard let userID, let until else {
      defaults.removeObject(forKey: Self.storageKey)
      return
    }
    defaults.set(
      try? JSONEncoder().encode(Stored(userID: userID, until: until, isKept: isKept)),
      forKey: Self.storageKey
    )
  }

  // MARK: - Leaving the Mac

  /// Ends a Zen that this device keeps going. When the server can't be told, it runs out by itself.
  func userLeft() async {
    guard isKept else { return }
    isKept = false
    do {
      try await setOn(false)
    } catch {
      log.warning("Could not end Zen when the user left; it runs out by itself")
    }
  }

  #if os(macOS)
  private func endWhenUserLeaves() {
    let workspace = NSWorkspace.shared.notificationCenter
    Publishers.MergeMany(
      DistributedNotificationCenter.default().publisher(for: Notification.Name("com.apple.screenIsLocked")),
      workspace.publisher(for: NSWorkspace.screensDidSleepNotification),
      workspace.publisher(for: NSWorkspace.willSleepNotification),
      workspace.publisher(for: NSWorkspace.sessionDidResignActiveNotification)
    )
    .receive(on: DispatchQueue.main)
    .sink { [weak self] _ in
      Task { @MainActor in await self?.userLeft() }
    }
    .store(in: &cancellables)
  }
  #endif

  // MARK: - Server

  private struct InvalidResponse: Error {}

  private nonisolated static func sendToServer(_ request: Request) async throws -> Bool {
    let realtime = Api.realtime
    let seconds = Int32(lease)
    switch request {
      case .start:
        let response = try await realtime.callRpcDirect(
          method: .startZen, input: .startZen(.with { $0.seconds = seconds })
        )
        guard case let .startZen(result)? = response else { throw InvalidResponse() }
        return result.zen.until > 0
      case .renew:
        let response = try await realtime.callRpcDirect(
          method: .renewZen, input: .renewZen(.with { $0.seconds = seconds })
        )
        guard case let .renewZen(result)? = response else { throw InvalidResponse() }
        return result.zen.until > 0
      case .end:
        let response = try await realtime.callRpcDirect(method: .endZen, input: .endZen(.init()))
        guard case .endZen? = response else { throw InvalidResponse() }
        return false
    }
  }
}
