#if DEBUG
import AppKit
import InlineKit
import QuartzCore

/// Chat switch spike (2026-12-01): the same five seeded chats switched four ways, measured alike.
///
/// - `route`: today's path in the main window (prepare off main, then the SwiftUI route commits).
/// - `appkit`: a plain AppKit container in a second window; prepare off main, then build the chat view
///   controller and replace the old one in one turn, tearing the old one down in the same turn.
/// - `gated`: the same container, but the new chat is built in steps behind the old one (init, view, layout,
///   first rows), each its own run-loop turn; the old chat stays on screen until the new one has rows, then
///   one swap, and the old chat is torn down a turn later.
/// - `warm`: `gated` with every chat's payload prepared before the run (an in-memory hit).
///
/// Per switch: request → first display frame showing the new chat's rows (`glassMs`), the longest the main
/// thread went without servicing its queue (`maxStallMs`), main-thread CPU until settled (`mainCpuMs`), and
/// the prepare's share (`prepareMs`).
@MainActor
enum ChatSwitchSpike {
  typealias List = TimelineJourneyRunner.List

  static var variants: [String] {
    (TimelineJourneyRunner.argument("--switch-spike-variants") ?? "route,appkit,gated,warm")
      .components(separatedBy: ",")
  }

  static var rounds: Int { Int(TimelineJourneyRunner.argument("--switch-spike-rounds") ?? "3") ?? 3 }

  static func run(_ j: Journey) async {
    guard let dependencies = (NSApp.delegate as? AppDelegate)?.dependencies else {
      j.fail("no dependencies")
      return
    }
    let chats = TimelineJourneyRunner.switchChats
    await j.show(chats[chats.count - 1])

    // The chat pane's size in the main window, so the container matches it.
    let chatPane = chatPaneSize(in: j.window) ?? NSSize(width: 900, height: 760)
    j.result["pane"] = "\(Int(chatPane.width))x\(Int(chatPane.height))"

    // Rounds outermost, variants interleaved within each, so host load drifts alike for all of them.
    var rows: [String: [[String: Any]]] = [:]
    for round in 0 ..< rounds {
      for variant in variants {
        j.note("switch-spike round \(round) \(variant) load \(Journey.loadAverage())")
        switch variant {
          case "route":
            rows[variant, default: []] += await runRoute(j, chats: chats, round: round)
          case "appkit", "gated", "warm":
            rows[variant, default: []] += await runContainer(
              j, variant: variant, chats: chats, size: chatPane, dependencies: dependencies, round: round
            )
          default:
            j.note("unknown variant \(variant)")
        }
      }
    }
    var byVariant: [String: Any] = [:]
    for (variant, switches) in rows {
      byVariant[variant] = summary(switches)
      byVariant["\(variant)-switches"] = switches
    }
    j.result["variants"] = byVariant
  }

  // MARK: - Variants

  private static func runRoute(_ j: Journey, chats: [Peer], round: Int) async -> [[String: Any]] {
    var out: [[String: Any]] = []
    do {
      for peer in chats {
        let previous = j.list().map(ObjectIdentifier.init)
        let m = SwitchMeter(window: j.window)
        m.isShowing = {
          guard let list = j.list() else { return false }
          return ObjectIdentifier(list) != previous && list.diagnostics.placedCount > 0
        }
        m.start()
        j.open(peer)
        var row = await m.finish()
        row["peer"] = "\(peer)"
        row["round"] = round
        out.append(row)
        await Journey.sleep(ms: 350)
      }
    }
    return out
  }

  private static func runContainer(
    _ j: Journey, variant: String, chats: [Peer], size: NSSize, dependencies: AppDependencies, round: Int
  ) async -> [[String: Any]] {
    let host = SpikeHost(size: size, over: j.window)
    defer { host.close() }

    var warm: [Peer: PreparedChatPayload] = [:]
    if variant == "warm" {
      for peer in chats {
        warm[peer] = try? await ChatOpenPreloader.shared.prepare(peer: peer, database: dependencies.database)
      }
    }

    // Seed the container with the last chat so the first switch has an outgoing chat to replace.
    if let payload = try? await ChatOpenPreloader.shared.prepare(peer: chats[chats.count - 1], database: dependencies.database) {
      let first = ChatViewAppKit(peerId: payload.peer, preparedPayload: payload, dependencies: dependencies)
      host.install(first)
      _ = await Journey.settle(from: Journey.now())
      await Journey.sleep(ms: 500)
    }

    var out: [[String: Any]] = []
    do {
      for peer in chats {
        let m = SwitchMeter(window: host.window)
        var incoming: ChatViewAppKit?
        m.isShowing = {
          guard let incoming, incoming.view.superview != nil, !incoming.view.isHidden,
                host.current === incoming, let list = findList(in: incoming.view)
          else { return false }
          return list.diagnostics.placedCount > 0
        }
        m.start()
        let t0 = Journey.now()

        let payload: PreparedChatPayload?
        if variant == "warm" {
          payload = warm[peer]
        } else {
          payload = try? await ChatOpenPreloader.shared.prepare(peer: peer, database: dependencies.database)
        }
        m.prepareMs = Journey.now() - t0
        guard let payload else { continue }
        let revisionAtUse = MessagesPublisher.shared.publicationRevision(for: peer)
        m.extra["revStale"] = payload.messagesInitialState.publicationRevision.map { $0 != revisionAtUse } ?? false
        var stepCpu = SwitchMeter.threadCpuMs()
        func step(_ name: String) {
          let now = SwitchMeter.threadCpuMs()
          m.extra["cpu.\(name)"] = Journey.round(now - stepCpu)
          stepCpu = now
        }

        switch variant {
          case "appkit":
            let controller = ChatViewAppKit(peerId: peer, preparedPayload: payload, dependencies: dependencies)
            incoming = controller
            step("init")
            host.replaceNow(with: controller)
            step("attach")
          default:
            // Each step its own run-loop turn: input and display get serviced between them.
            let controller = ChatViewAppKit(peerId: peer, preparedPayload: payload, dependencies: dependencies)
            incoming = controller
            step("init")
            await yieldTurn()
            stepCpu = SwitchMeter.threadCpuMs()
            _ = controller.view // loadView: list, compose
            step("loadView")
            await yieldTurn()
            stepCpu = SwitchMeter.threadCpuMs()
            host.insertBehind(controller)
            step("insert")
            await yieldTurn()
            step("layoutTurn") // includes the run loop's display cycle between
            let readyBy = Journey.now() + 1000
            var waits = 0
            while Journey.now() < readyBy {
              if let list = findList(in: controller.view), list.diagnostics.placedCount > 0 { break }
              waits += 1
              await yieldTurn()
            }
            m.extra["rowWaits"] = waits
            step("untilRows")
            host.swapToBehind()
            step("swap")
            await yieldTurn()
            step("swapTurn")
            host.tearDownOutgoing()
            step("teardown")
        }
        var row = await m.finish()
        row["peer"] = "\(peer)"
        row["round"] = round
        out.append(row)
        await Journey.sleep(ms: 350)
      }
    }
    return out
  }

  // MARK: - Helpers

  /// One full run-loop turn (a timer fire, so events and the display cycle run in between).
  static func yieldTurn() async {
    await Journey.sleep(ms: 0.5)
  }

  static func findList(in root: NSView) -> List? {
    var stack = [root]
    var best: List?
    while let view = stack.popLast() {
      if let list = view as? List, list.bounds.width * list.bounds.height > (best.map { $0.bounds.width * $0.bounds.height } ?? 0) {
        best = list
      }
      stack.append(contentsOf: view.subviews)
    }
    return best
  }

  /// The detail pane of the main window: the chat view controller's view.
  static func chatPaneSize(in window: NSWindow) -> NSSize? {
    var stack: [NSView] = window.contentView.map { [$0] } ?? []
    while let view = stack.popLast() {
      if view is ChatDropView, view.frame.width > 200 { return view.frame.size }
      stack.append(contentsOf: view.subviews)
    }
    return nil
  }

  static func summary(_ rows: [[String: Any]]) -> [String: Any] {
    func values(_ key: String, warmOnly: Bool = false) -> [Double] {
      rows.filter { !warmOnly || (($0["round"] as? Int) ?? 0) > 0 }.compactMap { $0[key] as? Double }.filter { $0 >= 0 }
    }
    var out: [String: Any] = [:]
    for key in ["glassMs", "maxStallMs", "mainCpuMs", "prepareMs", "settleMs", "worstFrameMs"] {
      out[key] = Journey.stats(values(key, warmOnly: true))
    }
    out["cold"] = rows.filter { ($0["round"] as? Int) == 0 }.compactMap { $0["glassMs"] as? Double }
    return out
  }
}

/// A plain titled window over the main window's frame, holding one chat view controller at a time.
@MainActor
final class SpikeHost {
  let window: NSWindow
  private let container: NSView
  private(set) var current: ChatViewAppKit?
  private var behind: ChatViewAppKit?
  private var outgoing: ChatViewAppKit?

  init(size: NSSize, over main: NSWindow) {
    let frame = NSRect(x: main.frame.minX + main.frame.width - size.width, y: main.frame.minY, width: size.width, height: size.height + 28)
    window = NSWindow(contentRect: frame, styleMask: [.titled, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.titlebarAppearsTransparent = true
    container = NSView(frame: NSRect(origin: .zero, size: frame.size))
    container.wantsLayer = true
    container.autoresizingMask = [.width, .height]
    window.contentView = container
    window.setFrame(window.frameRect(forContentRect: frame), display: false)
    window.orderFront(nil)
  }

  func install(_ controller: ChatViewAppKit) {
    attach(controller, below: nil)
    current = controller
  }

  /// Today's container shape: build, attach, and take the old chat out in one turn.
  func replaceNow(with controller: ChatViewAppKit) {
    let old = current
    attach(controller, below: nil)
    current = controller
    old?.dispose()
    old?.view.removeFromSuperview()
  }

  /// Attaches behind the current chat (covered by it), so it lays out and places rows unseen.
  func insertBehind(_ controller: ChatViewAppKit) {
    attach(controller, below: current?.view)
    behind = controller
  }

  /// One cheap swap: hide the old chat; the new one is already laid out underneath.
  func swapToBehind() {
    guard let behind else { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    current?.view.isHidden = true
    CATransaction.commit()
    outgoing = current
    current = behind
    self.behind = nil
  }

  func tearDownOutgoing() {
    outgoing?.dispose()
    outgoing?.view.removeFromSuperview()
    outgoing = nil
  }

  func close() {
    current?.dispose()
    behind?.dispose()
    outgoing?.dispose()
    window.orderOut(nil)
  }

  private func attach(_ controller: ChatViewAppKit, below sibling: NSView?) {
    let view = controller.view
    view.translatesAutoresizingMaskIntoConstraints = true
    view.frame = container.bounds
    view.autoresizingMask = [.width, .height]
    if let sibling {
      container.addSubview(view, positioned: .below, relativeTo: sibling)
    } else {
      container.addSubview(view)
    }
  }
}

/// Measures one switch: frames, main-thread stalls, main-thread CPU.
@MainActor
final class SwitchMeter {
  private let window: NSWindow
  private let probe = FrameProbe()
  private var startedAt = 0.0
  private var glassMs = -1.0
  private var cpu0: UInt64 = 0
  private var stall: DispatchSourceTimer?
  private var lastTick = 0.0
  private var maxStall = 0.0
  var prepareMs = -1.0
  var extra: [String: Any] = [:]
  var isShowing: () -> Bool = { false }

  init(window: NSWindow) {
    self.window = window
  }

  func start() {
    startedAt = Journey.now()
    cpu0 = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
    lastTick = startedAt
    let timer = DispatchSource.makeTimerSource(flags: .strict, queue: .main)
    timer.schedule(deadline: .now(), repeating: .milliseconds(1), leeway: .nanoseconds(0))
    timer.setEventHandler { [weak self] in
      MainActor.assumeIsolated {
        guard let self else { return }
        let t = Journey.now()
        self.maxStall = max(self.maxStall, t - self.lastTick - 1)
        self.lastTick = t
      }
    }
    timer.resume()
    stall = timer
    probe.perFrame = { [weak self] in
      guard let self, self.glassMs < 0, self.isShowing() else { return }
      self.glassMs = Journey.now() - self.startedAt
    }
    probe.start(on: window)
  }

  static func threadCpuMs() -> Double { Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)) / 1e6 }

  func finish() async -> [String: Any] {
    while glassMs < 0, Journey.now() - startedAt < 4000 {
      await Journey.sleep(ms: 2)
    }
    let settle = await Journey.settle(from: startedAt)
    let cpu = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - cpu0) / 1e6
    stall?.cancel()
    stall = nil
    let frames = probe.stop()
    return extra.merging([
      "glassMs": Journey.round(glassMs),
      "maxStallMs": Journey.round(maxStall),
      "mainCpuMs": Journey.round(cpu),
      "prepareMs": Journey.round(prepareMs),
      "settleMs": Journey.round(settle),
      "worstFrameMs": frames["worstIntervalMs"] ?? -1,
      "hitches": frames["hitches"] ?? -1,
    ]) { _, new in new }
  }
}
#endif
