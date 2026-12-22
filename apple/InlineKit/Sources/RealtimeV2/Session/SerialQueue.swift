/// Runs jobs one at a time, in the order they were added.
final class SerialQueue: Sendable {
  typealias Job = @Sendable () async -> Void

  private let jobs: AsyncStream<Job>.Continuation
  private let loop: Task<Void, Never>

  init() {
    let (stream, continuation) = AsyncStream.makeStream(of: Job.self)
    jobs = continuation
    loop = Task {
      for await job in stream { await job() }
    }
  }

  deinit {
    jobs.finish()
  }

  func add(_ job: @escaping Job) {
    jobs.yield(job)
  }

  /// Runs a job in its turn and returns its value, or nil once finished.
  func run<Value: Sendable>(_ job: @escaping @Sendable () async -> Value?) async -> Value? {
    await withCheckedContinuation { continuation in
      let added = jobs.yield { continuation.resume(returning: await job()) }
      if case .terminated = added { continuation.resume(returning: nil) }
    }
  }

  /// Returns once the jobs added so far are done.
  func drain() async {
    _ = await run { true }
  }

  /// Takes no more jobs, and returns once those it has are done.
  func finish() async {
    jobs.finish()
    await loop.value
  }
}
