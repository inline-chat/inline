/// Detects each message once. Keyed by chat, message and revision, so an edit re-detects.
public actor LanguageDetectionCache {
  public struct Key: Hashable, Sendable {
    public let chatID: Int64
    public let messageID: Int64
    public let revision: Int64

    public init(chatID: Int64, messageID: Int64, revision: Int64) {
      self.chatID = chatID
      self.messageID = messageID
      self.revision = revision
    }
  }

  public struct Request: Sendable {
    public let key: Key
    public let text: String

    public init(key: Key, text: String) {
      self.key = key
      self.text = text
    }
  }

  public struct Result: Sendable {
    public let detection: LanguageDetection
    /// False when this call computed it; lets callers act once per message (e.g. learning).
    public let wasCached: Bool
  }

  public static let shared = LanguageDetectionCache()

  private let detector: TextLanguageDetector
  private let capacity: Int
  private var entries: [Key: LanguageDetection] = [:]
  private var order: [Key] = []

  public init(detector: TextLanguageDetector = TextLanguageDetector(), capacity: Int = 4096) {
    self.detector = detector
    self.capacity = max(capacity, 1)
  }

  public func detection(for request: Request) -> Result {
    if let cached = entries[request.key] {
      return Result(detection: cached, wasCached: true)
    }
    let detection = detector.detect(request.text)
    insert(detection, for: request.key)
    return Result(detection: detection, wasCached: false)
  }

  /// Results in request order.
  public func detections(for requests: [Request]) -> [Result] {
    requests.map { detection(for: $0) }
  }

  public var count: Int { entries.count }

  public func removeAll() {
    entries.removeAll()
    order.removeAll()
  }

  private func insert(_ detection: LanguageDetection, for key: Key) {
    entries[key] = detection
    order.append(key)
    guard order.count > capacity else { return }
    // Drop the oldest quarter in one pass rather than one entry per insert.
    let drop = max(order.count - capacity, capacity / 4)
    for key in order.prefix(drop) { entries[key] = nil }
    order.removeFirst(drop)
  }
}
