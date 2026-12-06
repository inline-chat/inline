import Auth
import Foundation
import GRDB
import Logger
import RealtimeV2

/// Message pushes carry `content-available`, so iOS wakes the suspended app for each one. As
/// Telegram and Signal do, the wake is used to sync: the realtime connection is held, the pushed
/// chat's latest page is fetched, and the catch-up every session open starts gets time to settle.
/// A tap then opens the chat on messages already stored instead of waiting for a reconnect.
///
/// Best effort: iOS may not wake an app the user swiped away, and budgets wakes.
@MainActor
public final class PushWakeCatchUp {
  public static let shared = PushWakeCatchUp()

  public struct Request: Sendable {
    public let target: MessageNotificationTarget
    public let account: AuthAccountMutationToken

    public init(target: MessageNotificationTarget, account: AuthAccountMutationToken) {
      self.target = target
      self.account = account
    }
  }

  /// Under the ~30 s iOS gives a remote-notification wake, with room to call the handlers.
  static let connectionTimeout: Duration = .seconds(20)
  /// How long the session-open catch-up may run after the pushed chats are fetched.
  static let settleTimeout: Duration = .seconds(10)

  private let queue: PushWakeQueue<Request>

  init(queue: PushWakeQueue<Request>) {
    self.queue = queue
  }

  private convenience init() {
    self.init(queue: PushWakeQueue { next in await Self.catchUp(next: next) })
  }

  /// `completion` gets whether the run that covered this push finished.
  public func handle(_ request: Request, completion: @escaping @MainActor (Bool) -> Void) {
    queue.enqueue(request, completion: completion)
  }

  private static func catchUp(next: @escaping @MainActor @Sendable () -> [Request]) async -> Bool {
    let log = Log.scoped("PushWakeCatchUp")
    let first = next()
    guard let account = first.first?.account else { return false }
    let startedAt = ContinuousClock.now
    do {
      try await Api.realtime.withUserInitiatedConnection(
        accountToken: account,
        timeout: connectionTimeout
      ) { realtime in
        // Pushes keep joining while the earlier ones are fetched. A push for another account
        // (signed out and in meanwhile) has nothing to fetch on this connection.
        func drain(_ initial: [Request]) async {
          var batch = initial
          while !batch.isEmpty {
            await fetchLatest(batch.filter { $0.account == account })
            batch = await next()
          }
        }
        await drain(first)
        await settle(realtime)
        await drain(await next())
      }
      log.debug("Push wake catch-up finished in \(startedAt.duration(to: .now))")
      return true
    } catch {
      log.debug("Push wake catch-up ended early after \(startedAt.duration(to: .now)): \(error)")
      return false
    }
  }

  /// Only chats stored locally: a chat the app has never seen arrives through the catch-up.
  private static func fetchLatest(_ requests: [Request]) async {
    let targets = requests.map(\.target)
    guard !targets.isEmpty else { return }
    let peers = (try? await AppDatabase.shared.reader.read { db in
      try targets.compactMap { target -> Peer? in
        if let peer = target.peer {
          return try Chat.getByPeerId(db: db, peerId: peer) == nil ? nil : peer
        }
        guard let chatID = target.chatID else { return nil }
        return try Chat.fetchOne(db, id: chatID)?.peerId.toPeer()
      }
    }) ?? []
    await withTaskGroup(of: Void.self) { group in
      for peer in Set(peers) {
        // Joins the fetch a tap on the same chat starts meanwhile.
        group.addTask { await MessageHistoryRepairCoordinator.shared.loadLatest(peer: peer) }
      }
    }
  }

  /// Waits until the session's catch-up stops reporting `.updating`, or the settle timeout.
  private static func settle(_ realtime: RealtimeV2) async {
    let states = await realtime.connectionStates()
    await withTaskGroup(of: Void.self) { group in
      group.addTask {
        for await state in states where state != .updating {
          return
        }
      }
      group.addTask { try? await Task.sleep(for: settleTimeout) }
      await group.next()
      group.cancelAll()
    }
  }
}

/// Runs one job at a time for queued items. Items that arrive during a run join it through
/// `next`; the run's completions are called when it ends. Items still queued then start the
/// next run.
@MainActor
final class PushWakeQueue<Item: Sendable> {
  typealias Run = @MainActor (_ next: @escaping @MainActor @Sendable () -> [Item]) async -> Bool

  private var queued: [(item: Item, completion: @MainActor (Bool) -> Void)] = []
  private var runCompletions: [@MainActor (Bool) -> Void] = []
  private var isRunning = false
  private let run: Run

  init(run: @escaping Run) {
    self.run = run
  }

  func enqueue(_ item: Item, completion: @escaping @MainActor (Bool) -> Void) {
    queued.append((item, completion))
    guard !isRunning else { return }
    startRun()
  }

  private func startRun() {
    isRunning = true
    Task { @MainActor in
      let result = await run { [self] in takeQueued() }
      let completions = runCompletions
      runCompletions = []
      isRunning = false
      for completion in completions {
        completion(result)
      }
      if !queued.isEmpty { startRun() }
    }
  }

  private func takeQueued() -> [Item] {
    let batch = queued
    queued = []
    runCompletions += batch.map(\.completion)
    return batch.map(\.item)
  }
}
