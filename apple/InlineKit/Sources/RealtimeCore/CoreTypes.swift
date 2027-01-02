import InlineProtocol

/// Milliseconds: a point on the host's monotonic clock, or a span of it.
public typealias Millis = Int64

/// The server's answer to a call.
public enum Answer: Equatable, Sendable {
  case result(RpcResult)
  case error(RpcError)
}

/// SplitMix64. The core draws from it for jitter only, so a run repeats from
/// its seed; nothing secret depends on it.
public struct CoreRandom: Sendable {
  private var state: UInt64

  public init(seed: UInt64) {
    state = seed ^ 0x9E37_79B9_7F4A_7C15
  }

  public static func system() -> CoreRandom {
    CoreRandom(seed: .random(in: .min ... .max))
  }

  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }

  mutating func nextUInt32() -> UInt32 {
    UInt32(truncatingIfNeeded: next())
  }

  mutating func split() -> CoreRandom {
    CoreRandom(seed: next())
  }

  /// `base` varied by up to `permille` thousandths both ways, from one draw.
  mutating func jitter(_ base: Millis, permille: Int64) -> Millis {
    let spread = Int64(nextUInt32()) % (2 * permille + 1)
    return base * (1000 - permille + spread) / 1000
  }

  /// A uniform delay in `low ... high`.
  mutating func uniform(_ low: Millis, _ high: Millis) -> Millis {
    low + Int64(nextUInt32()) % (high - low + 1)
  }
}

/// `base` doubled for each failure after the first, up to `limit`.
func backoff(_ base: Millis, failures: Int, limit: Millis) -> Millis {
  min(base << min(max(failures - 1, 0), 16), limit)
}

/// The earliest of the times that are set.
func earliest(_ times: Millis?...) -> Millis? {
  times.lazy.compactMap(\.self).min()
}

/// A first-in, first-out queue that does not shift its elements on every take.
struct Queue<Element> {
  private var items: [Element] = []
  private var head = 0

  var isEmpty: Bool { head == items.count }
  var count: Int { items.count - head }

  mutating func append(_ element: Element) {
    items.append(element)
  }

  mutating func popFirst() -> Element? {
    guard head < items.count else { return nil }
    let element = items[head]
    head += 1
    if head == items.count {
      items.removeAll(keepingCapacity: true)
      head = 0
    }
    return element
  }

  /// The elements not taken yet, from `offset` on.
  func suffix(from offset: Int) -> ArraySlice<Element> {
    items[(head + offset)...]
  }
}
