import Testing
@testable import InlineTranslation

@Suite("LanguageDetectionCache")
struct LanguageDetectionCacheTests {
  private func request(_ id: Int64, revision: Int64 = 0, _ text: String) -> LanguageDetectionCache.Request {
    .init(key: .init(chatID: 1, messageID: id, revision: revision), text: text)
  }

  @Test("detects once per message and revision")
  func cachesByRevision() async {
    let cache = LanguageDetectionCache()
    let first = await cache.detection(for: request(1, "Can you take a look at the PR before standup tomorrow?"))
    let again = await cache.detection(for: request(1, "ignored: served from cache"))
    let edited = await cache.detection(for: request(1, revision: 1, "Kannst du dir den PR vor dem Standup morgen anschauen?"))

    #expect(!first.wasCached && first.detection.language == .english)
    #expect(again.wasCached && again.detection.language == .english)
    #expect(!edited.wasCached && edited.detection.language?.identifier == "de")
  }

  @Test("stays within capacity")
  func bounded() async {
    let cache = LanguageDetectionCache(capacity: 8)
    for id in 0 ..< 50 { _ = await cache.detection(for: request(Int64(id), "ok")) }
    #expect(await cache.count <= 8)
    // The newest entry survives eviction.
    #expect(await cache.detection(for: request(49, "ok")).wasCached)
  }

  @Test("batch results keep request order")
  func batchOrder() async {
    let cache = LanguageDetectionCache()
    let results = await cache.detections(for: [request(1, "👍"), request(2, "ممنون"), request(3, "Can you take a look at the PR before standup tomorrow?")])
    #expect(results.map(\.detection.outcome) == [.noLanguage, .tooShort, .detected(.english)])
  }
}
