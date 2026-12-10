import Combine
import Foundation
import GRDB

/// A declared-region observation that fetches at most once per `interval`.
///
/// `ValueObservation.tracking(regions:fetch:)` refetches on a reader after every commit that touches its region. A
/// sent message is four commits, a sync page dozens, so a heavy fetch (the forward catalog, a chat's full item, the
/// toolbar participants) runs once per commit. Here the commit only flags the change, on the writer; the fetch runs
/// on a reader, right away when the observation was quiet for `interval` and otherwise once at the end of the window,
/// covering every commit in it. A lone change shows as fast as before; a burst costs one or two fetches.
///
/// The first value: `immediate` fetches it on a reader during subscription, on the subscribing thread, like
/// GRDB's `.immediate` scheduling, so a view can render it in its first frame. Later values arrive on the main
/// queue, only when they differ from the last one delivered.
enum ThrottledObservation {
  static let defaultInterval: DispatchTimeInterval = .milliseconds(100)

  static func publisher<Value: Equatable & Sendable>(
    in writer: any DatabaseWriter,
    regions: [any DatabaseRegionConvertible],
    interval: DispatchTimeInterval = defaultInterval,
    immediate: Bool,
    fetch: @escaping @Sendable (Database) throws -> Value
  ) -> AnyPublisher<Value, Error> {
    Deferred { () -> AnyPublisher<Value, Error> in
      let fetcher = ThrottledRegionFetcher(writer: writer, regions: regions, interval: interval, fetch: fetch)
      // Changes are watched once the subject has its subscriber, so no later value is sent to nobody.
      let later = fetcher.subject.handleEvents(
        receiveSubscription: { _ in fetcher.start() },
        receiveCancel: { fetcher.cancel() }
      )
      guard immediate else { return later.eraseToAnyPublisher() }
      do {
        let first = try fetcher.fetchInitial()
        return later.prepend(first).eraseToAnyPublisher()
      } catch {
        fetcher.cancel()
        return Fail(error: error).eraseToAnyPublisher()
      }
    }
    .eraseToAnyPublisher()
  }
}

final class ThrottledRegionFetcher<Value: Equatable & Sendable>: @unchecked Sendable {
  let subject = PassthroughSubject<Value, Error>()

  private let writer: any DatabaseWriter
  private let regions: [any DatabaseRegionConvertible]
  private let interval: DispatchTimeInterval
  private let fetch: @Sendable (Database) throws -> Value
  private let queue = DispatchQueue(label: "chat.inline.ThrottledObservation", qos: .userInitiated)

  private let lock = NSLock()
  private var scheduled = false
  private var cancelled = false
  private var lastFetchStart: DispatchTime?
  private var lastValue: Value?
  private var observation: AnyDatabaseCancellable?

  init(
    writer: any DatabaseWriter,
    regions: [any DatabaseRegionConvertible],
    interval: DispatchTimeInterval,
    fetch: @escaping @Sendable (Database) throws -> Value
  ) {
    self.writer = writer
    self.regions = regions
    self.interval = interval
    self.fetch = fetch
  }

  /// Reads the first value on the calling thread.
  func fetchInitial() throws -> Value {
    let started = DispatchTime.now()
    let value = try writer.read(fetch)
    lock.withLock {
      lastValue = value
      lastFetchStart = started
    }
    return value
  }

  /// Installs the change flag on the writer, off the calling thread (a busy writer must not hold up a first frame),
  /// then fetches once, which covers commits between the first value and the install. That fetch delivers nothing
  /// when the value is unchanged.
  func start() {
    let observation = DatabaseRegionObservation(tracking: regions)
    writer.asyncWriteWithoutTransaction { [weak self] _ in
      guard let self, !isCancelled else { return }
      let cancellable = observation.start(
        in: writer,
        onError: { [weak self] error in self?.fail(error) },
        onChange: { [weak self] _ in self?.changed() }
      )
      lock.withLock {
        if cancelled {
          cancellable.cancel()
        } else {
          self.observation = cancellable
        }
      }
      changed()
    }
  }

  func cancel() {
    let observation = lock.withLock {
      cancelled = true
      let observation = self.observation
      self.observation = nil
      return observation
    }
    observation?.cancel()
  }

  private var isCancelled: Bool {
    lock.withLock { cancelled }
  }

  /// Called on the writer, inside the commit: only schedules.
  private func changed() {
    let delay: DispatchTime? = lock.withLock {
      guard !cancelled, !scheduled else { return nil }
      scheduled = true
      guard let lastFetchStart else { return .now() }
      return max(.now(), lastFetchStart + interval)
    }
    guard let delay else { return }
    queue.asyncAfter(deadline: delay) { [weak self] in self?.runFetch() }
  }

  private func runFetch() {
    let proceed = lock.withLock {
      scheduled = false
      lastFetchStart = .now()
      return !cancelled
    }
    guard proceed else { return }
    let value: Value
    do {
      value = try writer.read(fetch)
    } catch {
      fail(error)
      return
    }
    let deliver = lock.withLock {
      guard !cancelled, value != lastValue else { return false }
      lastValue = value
      return true
    }
    guard deliver else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, !isCancelled else { return }
      subject.send(value)
    }
  }

  private func fail(_ error: Error) {
    guard !isCancelled else { return }
    cancel()
    DispatchQueue.main.async { [subject] in subject.send(completion: .failure(error)) }
  }
}
