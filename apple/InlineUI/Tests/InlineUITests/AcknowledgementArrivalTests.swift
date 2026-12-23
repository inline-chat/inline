import InlineKit
@testable import InlineUI
import QuartzCore
import Testing

@MainActor
struct AcknowledgementArrivalTests {
  private func actors(_ ids: [Int64], revision: Int64 = 1) -> [FullAcknowledgement] {
    ids.map {
      FullAcknowledgement(acknowledgement: Acknowledgement(chatId: 1, userId: $0, maxId: 10, revision: revision))
    }
  }

  @Test func firstAckSurvivesHydrationAndConfirmationBeforeLayout() {
    var pending = AcknowledgementArrival()
    let optimistic = actors([1], revision: -1)
    var confirmed = actors([1])
    confirmed[0].userInfo = UserInfo(user: User(id: 1, email: "one@example.com", firstName: "Dena"))
    pending.update(from: [], to: optimistic, animated: true)
    pending.update(from: optimistic, to: confirmed, animated: false)
    pending.update(from: confirmed, to: confirmed, animated: true)
    #expect(pending.enters && pending.userIds == [1])

    var next = AcknowledgementArrival()
    next.update(from: optimistic, to: confirmed, animated: true)
    #expect(next.userIds.isEmpty)
    pending.update(from: confirmed, to: [], animated: true)
    #expect(pending.userIds.isEmpty && !pending.enters)
  }

  @Test func onlyJoiningActorsPopIncludingCounts() {
    var pending = AcknowledgementArrival()
    let three = actors([1, 2, 3])
    let four = actors([1, 2, 3, 4])
    pending.update(from: [], to: three, animated: false)
    #expect(pending.userIds.isEmpty)
    pending.update(from: three, to: four, animated: true)
    #expect(!pending.enters && pending.userIds == [4])
    pending.update(from: four, to: three, animated: true)
    #expect(pending.userIds.isEmpty)
    pending.update(from: four, to: actors([1, 2, 3, 4, 5]), animated: true)
    #expect(!pending.enters && pending.userIds == [5])
  }

  @Test(arguments: [true, false])
  func popsAndReturnsToTheSameSizeAndColors(entering: Bool) throws {
    let pill = CALayer()
    pill.bounds = CGRect(x: 0, y: 0, width: 28, height: 16)
    pill.anchorPoint = .zero
    let fill = CGColor(gray: 0, alpha: 0.09)
    let stamp = CGColor(gray: 0, alpha: 1)
    let inverted = CGColor(gray: 1, alpha: 1)
    pill.backgroundColor = fill
    let check = CAShapeLayer()
    let ink = CGColor(gray: 0, alpha: 0.5)
    check.strokeColor = ink
    check.lineWidth = 1.5
    let count = CATextLayer()
    count.foregroundColor = ink
    var arrival = AcknowledgementArrival()
    arrival.update(from: entering ? [] : actors([1]), to: actors([1, 2]), animated: true)
    arrival.play(on: pill, check: check, count: count, fill: stamp, ink: inverted, openingSide: 1, reduceMotion: false)
    let pop = try #require(pill.animation(forKey: "ack.motion") as? CAKeyframeAnimation)
    let scales = try #require((pop.values as? [NSValue])?.map { $0.caTransform3DValue.m11 })
    #expect(scales.max() == (entering ? 1.21 : 1.16))
    #expect(scales.contains(0.95))
    #expect(scales.last == 1)
    #expect(pop.duration == 0.48)
    #expect((scales.first == 1) == !entering)
    let highlight = try #require(pill.animation(forKey: "ack.highlight") as? CAKeyframeAnimation)
    let colors = try #require(highlight.values as? [CGColor])
    #expect(colors.contains(stamp) && colors.last == fill)
    #expect(highlight.duration == pop.duration)
    let mark = try #require(check.animation(forKey: "ack.highlight") as? CAAnimationGroup)
    let stroke = try #require(mark.animations?.first as? CAKeyframeAnimation)
    let digits = try #require(count.animation(forKey: "ack.highlight") as? CAKeyframeAnimation)
    let textColors = try #require(digits.values as? [CGColor])
    let strokeColors = try #require(stroke.values as? [CGColor])
    #expect(textColors == strokeColors)
    #expect(textColors.contains(inverted) && textColors.last == ink)
    #expect(digits.keyTimes == highlight.keyTimes)
    #expect(count.foregroundColor == ink)
    #expect((check.animation(forKey: "ack.motion") != nil) == entering)
    #expect(check.lineWidth == 1.5 && check.strokeColor == ink)
    #expect(pill.backgroundColor == fill && CATransform3DIsIdentity(pill.transform))
  }

  @Test func reduceMotionKeepsContrastWithoutScaleOrNod() {
    var arrival = AcknowledgementArrival()
    arrival.update(from: [], to: actors([1]), animated: true)
    let pill = CALayer()
    let check = CAShapeLayer()
    let ink = CGColor(gray: 0, alpha: 1)
    pill.backgroundColor = CGColor(gray: 0, alpha: 0.09)
    arrival.play(on: pill, check: check, fill: ink, ink: ink, openingSide: 0, reduceMotion: true)
    #expect((pill.animation(forKey: "ack.motion") as? CABasicAnimation)?.keyPath == "opacity")
    #expect(pill.animation(forKey: "ack.nod") == nil)
    #expect(pill.animation(forKey: "ack.highlight") != nil)
    #expect(check.animation(forKey: "ack.motion") == nil)
  }
}
