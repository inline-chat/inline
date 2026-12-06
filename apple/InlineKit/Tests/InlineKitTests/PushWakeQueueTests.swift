import Foundation
import Testing
@testable import InlineKit

@MainActor
@Suite("Push wake catch-up queue")
struct PushWakeQueueTests {
  /// A run that takes its first batch, then waits until the test lets it take the rest.
  @MainActor
  final class GatedRun {
    var runs: [[Int]] = []
    private var gate: CheckedContinuation<Void, Never>?
    private var gateArmed: CheckedContinuation<Void, Never>?

    func run(next: @escaping @MainActor @Sendable () -> [Int]) async -> Bool {
      var items = next()
      await withCheckedContinuation { continuation in
        gate = continuation
        gateArmed?.resume()
        gateArmed = nil
      }
      var batch = next()
      while !batch.isEmpty {
        items += batch
        batch = next()
      }
      runs.append(items)
      return true
    }

    func waitUntilGated() async {
      if gate != nil { return }
      await withCheckedContinuation { gateArmed = $0 }
    }

    func open() {
      gate?.resume()
      gate = nil
    }
  }

  @Test func pushesDuringARunJoinItAndAllCompleteOnce() async {
    let gated = GatedRun()
    let queue = PushWakeQueue<Int> { await gated.run(next: $0) }
    var completions: [Int: [Bool]] = [:]

    queue.enqueue(1) { completions[1, default: []].append($0) }
    await gated.waitUntilGated()
    queue.enqueue(2) { completions[2, default: []].append($0) }
    queue.enqueue(3) { completions[3, default: []].append($0) }
    gated.open()
    while completions.count < 3 { await Task.yield() }

    #expect(gated.runs == [[1, 2, 3]])
    #expect(completions == [1: [true], 2: [true], 3: [true]])
  }

  @Test func aPushAfterTheRunTookItsLastBatchStartsAnotherRun() async {
    var released: [CheckedContinuation<Void, Never>] = []
    var runs: [[Int]] = []
    var taken = 0
    let queue = PushWakeQueue<Int> { next in
      let items = next()
      taken += 1
      // Holds the run after its last take, so a push now cannot join it.
      await withCheckedContinuation { released.append($0) }
      runs.append(items)
      return items != [2]
    }
    var completions: [Int: Bool] = [:]

    queue.enqueue(1) { completions[1] = $0 }
    while taken < 1 { await Task.yield() }
    queue.enqueue(2) { completions[2] = $0 }
    released.removeFirst().resume()
    while taken < 2 { await Task.yield() }
    released.removeFirst().resume()
    while completions.count < 2 { await Task.yield() }

    #expect(runs == [[1], [2]])
    #expect(completions == [1: true, 2: false])
  }
}
