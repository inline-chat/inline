import Foundation
import Testing
@testable import InlineTranslation

@Suite("Performance")
struct PerformanceTests {
  @Test("detects a screenful of messages in a few milliseconds")
  func detectionCost() {
    let detector = TextLanguageDetector()
    let texts = [
      "Can you take a look at the PR before standup tomorrow?",
      "فیکس رو پوش کردم، چند دقیقه دیگه روی استیجینگ میاد",
      "我已經推送了修復，幾分鐘後測試環境就會更新",
      "ok", "👍", "https://inline.chat/docs",
    ]
    _ = detector.detect(texts[0]) // warm the recognizer's model
    let clock = ContinuousClock()
    let elapsed = clock.measure {
      for _ in 0 ..< 50 { for text in texts { _ = detector.detect(text) } }
    }
    let perMessage = elapsed / 300
    print("detection: \(perMessage) per message")
    // Tens of microseconds locally; shared CI runners measured 1.15 ms under load. The bound
    // catches a real regression (a model reload per message costs far more), not runner noise.
    #expect(perMessage < .milliseconds(5), "\(perMessage) per message")
  }
}
