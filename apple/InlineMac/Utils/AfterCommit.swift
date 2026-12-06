import AppKit

/// Main-thread work that should not share a frame with what the user just did: it runs once the frame being built now
/// has committed, keeping only the latest work per key (a burst of changes runs once).
///
/// For views off the critical path, such as the sidebar following the database: a send's message, its composer and the
/// list make their frame alone, and the sidebar's update (a SwiftUI pass and a column layout) comes in the next.
@MainActor
enum AfterCommit {
  private static var pending: [AnyHashable: () -> Void] = [:]
  private static var order: [AnyHashable] = []
  private static var observer: CFRunLoopObserver?

  static func run(key: AnyHashable, _ work: @escaping @MainActor () -> Void) {
    if pending.updateValue(work, forKey: key) == nil {
      order.append(key)
    }
    guard observer == nil else { return }
    // Before the run loop waits, after Core Animation's commit observer (order 2_000_000).
    let observer = CFRunLoopObserverCreateWithHandler(
      nil, CFRunLoopActivity.beforeWaiting.rawValue, false, 2_100_000
    ) { _, _ in
      MainActor.assumeIsolated { scheduleDrain() }
    }
    CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
    self.observer = observer
  }

  /// The frame has committed. The work runs on the next turn (the main queue wakes the run loop): changes made now,
  /// after the commit, would otherwise wait for whatever wakes it next.
  private static func scheduleDrain() {
    if let observer {
      CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes)
      CFRunLoopObserverInvalidate(observer)
    }
    observer = nil
    let works = order.compactMap { pending[$0] }
    pending.removeAll(keepingCapacity: true)
    order.removeAll(keepingCapacity: true)
    DispatchQueue.main.async {
      for work in works {
        work()
      }
    }
  }
}
