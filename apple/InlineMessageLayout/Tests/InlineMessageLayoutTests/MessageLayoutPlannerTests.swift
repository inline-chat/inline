import CoreGraphics
import Testing
@testable import InlineMessageLayout

@Suite("Message layout planner")
struct MessageLayoutPlannerTests {
  let metrics = MessageLayoutMetrics()

  @Test("Gold standard: adding a reaction narrows the bubble, drops the time to the bottom corner and puts the reaction bottom-left")
  func goldStandard() throws {
    // Wide enough that the inline time costs real width.
    let string = "Sounds good, see you tomorrow"
    let before = MessageLayoutPlanner.layout(Fixtures.message(string))
    let after = MessageLayoutPlanner.layout(Fixtures.message(string, reactions: [Fixtures.reaction]))

    #expect(before.timePlacement == .inline)
    #expect(before.text?.lineCount == 1)
    #expect(after.timePlacement == .reactionsRow)
    #expect(after.text?.lineCount == 1)

    #expect(after.bubble.frame.width < before.bubble.frame.width)
    #expect(after.bubble.frame.height > before.bubble.frame.height)

    let text = try #require(after.frame(.text))
    let time = try #require(after.frame(.time))
    let reaction = try #require(after.frame(.reaction("👍")))
    #expect(time.minY >= text.maxY)
    #expect(reaction.minY >= text.maxY + metrics.reactionsTopSpacing - 0.5)
    #expect(reaction.minX == text.minX)
    #expect(abs(time.maxY - reaction.maxY) <= 0.5)
    #expect(abs(after.bubble.body.maxY - time.maxY - metrics.bubbleInsets.bottom) <= 0.5)
    #expect(abs(time.maxX - (after.bubble.body.maxX - metrics.bubbleInsets.trailing)) <= 0.5)

    let transition = MessageLayoutTransition(from: before, to: after)
    #expect(transition.changes[.reaction("👍")] == .inserted(reaction))
    #expect(transition.changes[.time] == .moved(from: try #require(before.frame(.time)), to: time))
    #expect(transition.changes[.bubble] != nil)
    #expect(transition.changesHeight)
    #expect(MessageLayoutTransition(from: after, to: after).isEmpty)
  }

  @Test("The time stays inline after a short last line and moves below a long one")
  func timePlacement() throws {
    let short = MessageLayoutPlanner.layout(Fixtures.message(
      "This message has enough words to wrap onto a second line. Yes"
    ))
    #expect((short.text?.lineCount ?? 0) > 1)
    #expect(short.timePlacement == .inline)

    // Grow the last line until the time no longer fits beside it.
    var string = "This message has enough words to wrap onto a second line."
    var layout = MessageLayoutPlanner.layout(Fixtures.message(string))
    while layout.timePlacement == .inline {
      string += " more"
      layout = MessageLayoutPlanner.layout(Fixtures.message(string))
    }
    #expect(layout.timePlacement == .below)
    let text = try #require(layout.frame(.text))
    let time = try #require(layout.frame(.time))
    #expect(abs(time.minY - (text.maxY + metrics.timeRowSpacing)) <= 0.5)
    #expect(layout.bubble.body.maxY - time.maxY == metrics.bubbleInsets.bottom)
  }

  @Test("Inline time shares the last line's baseline")
  func inlineBaseline() throws {
    let layout = MessageLayoutPlanner.layout(Fixtures.message("Hi"))
    let text = try #require(layout.frame(.text))
    let time = try #require(layout.frame(.time))
    let bodyBaseline = text.minY + (layout.text?.lastBaseline ?? 0)
    let timeBaseline = time.minY + layout.time.firstBaseline
    #expect(abs(bodyBaseline - timeBaseline) <= 0.5)
    #expect(time.maxY <= layout.bubble.body.maxY - metrics.bubbleInsets.bottom + 0.5)
  }

  @Test("An Ack follows the time on its line, as near the bubble's side as its bottom", arguments: [false, true])
  func acknowledgementAfterTime(outgoing: Bool) throws {
    var input = Fixtures.message("Sounds good", outgoing: outgoing)
    let before = MessageLayoutPlanner.layout(input)
    input.acknowledgementSize = CGSize(width: 28, height: 16)
    let after = MessageLayoutPlanner.layout(input)

    let timeBefore = try #require(before.frame(.time))
    let time = try #require(after.frame(.time))
    let pill = try #require(after.frame(.acknowledgement))
    let body = after.bubble.body
    #expect(after.timePlacement == .inline)
    #expect(after.size.height == before.size.height)
    #expect(abs(pill.minX - time.maxX - metrics.acknowledgementSpacing) <= 0.5)
    #expect(abs(pill.midY - time.midY) <= 0.5)
    #expect(abs((body.maxX - pill.maxX) - (body.maxY - pill.maxY)) <= 1)
    if outgoing {
      #expect(body.maxX == before.bubble.body.maxX)
      #expect(time.minX < timeBefore.minX)
    } else {
      // The bubble grows past the time, which stays put.
      #expect(body.minX == before.bubble.body.minX)
      #expect(abs(time.minX - timeBefore.minX) <= 0.5)
    }
  }

  @Test("An Ack takes a row of its own with the time only when the last line is full")
  func acknowledgementOnFullLine() throws {
    var string = "This message has enough words to wrap onto a second line."
    var input = Fixtures.message(string)
    input.acknowledgementSize = CGSize(width: 28, height: 16)
    #expect(MessageLayoutPlanner.layout(input).timePlacement == .inline)
    var layout = MessageLayoutPlanner.layout(input)
    while layout.timePlacement == .inline {
      string += " more"
      input.body = .text(Fixtures.text(string))
      layout = MessageLayoutPlanner.layout(input)
    }
    let text = try #require(layout.frame(.text))
    let time = try #require(layout.frame(.time))
    let pill = try #require(layout.frame(.acknowledgement))
    #expect(pill.minY >= text.maxY)
    #expect(time.maxX < pill.minX)
    #expect(abs(layout.bubble.body.maxX - pill.maxX - (metrics.bubbleInsets.trailing - metrics.acknowledgementOutset)) <= 0.5)
  }

  @Test("Bubbles respect the width cap and line up across a group")
  func widthAndAlignment() throws {
    let long = String(repeating: "Wide message ", count: 30)
    let rowWidth: CGFloat = 390
    let lane = rowWidth - metrics.rowLeadingInset - metrics.rowTrailingInset
    let layout = MessageLayoutPlanner.layout(Fixtures.message(long, rowWidth: rowWidth))
    #expect(layout.bubble.body.width <= lane * metrics.maximumBubbleWidthFraction + 0.5)

    let tailed = MessageLayoutPlanner.layout(Fixtures.message("Last", tail: .leading))
    let grouped = MessageLayoutPlanner.layout(Fixtures.message("Earlier", tail: BubbleTailSide.none))
    #expect(tailed.bubble.body.minX == grouped.bubble.body.minX)
    #expect(tailed.bubble.frame.minX == tailed.bubble.body.minX - metrics.tailWidth)
    #expect(grouped.bubble.frame == grouped.bubble.body)

    let outgoing = MessageLayoutPlanner.layout(Fixtures.message("Mine", outgoing: true))
    #expect(outgoing.bubble.body.maxX == rowWidth - metrics.rowTrailingInset - metrics.bodyEdgeInset)
    #expect(outgoing.bubble.frame.maxX == outgoing.bubble.body.maxX + metrics.tailWidth)
    #expect(tailed.bubble.body.minX == metrics.rowLeadingInset + metrics.bodyEdgeInset)
  }

  @Test("A footer wider than the bubble wraps inside it instead of widening it past the row")
  func longFooterWraps() throws {
    let rowWidth: CGFloat = 390
    let lane = rowWidth - metrics.rowLeadingInset - metrics.rowTrailingInset
    var input = Fixtures.message("ok", rowWidth: rowWidth, outgoing: true)
    // "Sent via Codex · 10:04" at the largest accessibility text size.
    input.footer.time = Fixtures.text("Sent via Codex · 10:04", font: Fixtures.font(40))
    let layout = MessageLayoutPlanner.layout(input)
    #expect(layout.bubble.body.width <= lane * metrics.maximumBubbleWidthFraction + 0.5)
    #expect(layout.time.lineCount == 2)
    let time = try #require(layout.frame(.time))
    #expect(time.maxX <= layout.bubble.body.maxX + 0.5)
    #expect(time.minX >= layout.bubble.body.minX - 0.5)
  }

  @Test("An absolute width cap bounds wide rows, and the default leaves them unbounded")
  func absoluteWidthCap() {
    let long = String(repeating: "Wide message ", count: 60)
    let wideRow: CGFloat = 900
    let unbounded = MessageLayoutPlanner.layout(Fixtures.message(long, rowWidth: wideRow))
    #expect(unbounded.bubble.body.width > 600)

    var input = Fixtures.message(long, rowWidth: wideRow)
    input.metrics.maximumBubbleWidth = 600
    let capped = MessageLayoutPlanner.layout(input)
    #expect(capped.bubble.body.width <= 600.5)
    #expect(input.maximumContentWidth <= 600 - input.metrics.bubbleInsets.horizontal + 0.5)
  }

  @Test("Right-to-left interfaces mirror the row")
  func mirroring() throws {
    let ltr = MessageLayoutPlanner.layout(Fixtures.message("Hello"))
    let rtl = MessageLayoutPlanner.layout(Fixtures.message("Hello", direction: .rightToLeft))
    #expect(rtl.bubble.frame.maxX == ltr.size.width - ltr.bubble.frame.minX)
    #expect(rtl.bubble.frame.width == ltr.bubble.frame.width)
    let time = try #require(rtl.frame(.time))
    let text = try #require(rtl.frame(.text))
    #expect(time.maxX <= text.minX + 0.5) // trailing is now on the left
  }

  @Test("A multi-line right-to-left message puts the time below; a single line keeps it inline")
  func rightToLeftText() {
    let single = MessageLayoutPlanner.layout(Fixtures.message("سلام"))
    #expect(single.timePlacement == .inline)
    #expect(single.text?.lines.first?.frame.minX == 0)

    let multi = MessageLayoutPlanner.layout(Fixtures.message(
      String(repeating: "این یک پیام طولانی است که باید شکسته شود ", count: 3)
    ))
    #expect((multi.text?.lineCount ?? 0) > 1)
    #expect(multi.timePlacement == .below)

    // In a right-to-left interface the same text reads from the leading edge, so the time fits
    // beside a short last line.
    let rtlInterface = MessageLayoutPlanner.layout(Fixtures.message(
      "این یک پیام طولانی است که باید شکسته شود و در خط آخر کوتاه باشد. بله",
      direction: .rightToLeft
    ))
    #expect((rtlInterface.text?.lineCount ?? 0) > 1)
    #expect(rtlInterface.timePlacement == .inline)
  }

  @Test("Large emoji have no bubble and carry the time in a pill over their corner", arguments: [false, true])
  func emoji(outgoing: Bool) throws {
    let layout = MessageLayoutPlanner.layout(Fixtures.message("😀", outgoing: outgoing, emoji: true))
    #expect(!layout.bubble.isVisible)
    #expect(layout.frame(.bubble) == nil)
    #expect(layout.bubble.tail == .none)
    #expect(layout.timePlacement == .overlay)
    let text = try #require(layout.frame(.text))
    let time = try #require(layout.frame(.time))
    #expect(abs(time.maxY - text.maxY) <= 0.5)
    #expect(time.intersects(text))
    #expect(abs(time.maxX - layout.bubble.body.maxX) <= 0.5)
    #expect(time.width >= layout.time.size.width + metrics.timeOverlayPadding.width * 2)
  }

  @Test("A label or time that would hide large emoji goes under them, above the reactions", arguments: [false, true])
  func emojiUnderPill(outgoing: Bool) throws {
    var via = Fixtures.message(
      "😀", outgoing: outgoing, reactions: [.init(id: "👍", size: CGSize(width: 52, height: 26))], emoji: true
    )
    via.footer.time = Fixtures.text("Sent via Claude Code · 10:04", font: Fixtures.font(11))
    var large = Fixtures.message("😀😀", outgoing: outgoing, emoji: true)
    large.footer.time = Fixtures.text("10:04", font: Fixtures.font(32))
    for input in [via, large] {
      let layout = MessageLayoutPlanner.layout(input)
      let text = try #require(layout.frame(.text))
      let time = try #require(layout.frame(.time))
      #expect(layout.timePlacement == .overlay)
      #expect(time.minY >= text.maxY)
      #expect(time.maxY <= layout.size.height)
      #expect(outgoing ? abs(time.maxX - text.maxX) <= 0.5 : abs(time.minX - text.minX) <= 0.5)
      if let reaction = layout.frame(.reaction("👍")) { #expect(reaction.minY >= time.maxY) }
    }
  }

  @Test("A reply stands over large emoji, which keep to the message's side with their time and reactions", arguments: [false, true])
  func emojiReply(outgoing: Bool) throws {
    let reaction = MessageLayoutInput.Reaction(id: "👍", size: CGSize(width: 52, height: 26))
    var input = Fixtures.message("😀", outgoing: outgoing, reactions: [reaction], emoji: true)
    let alone = MessageLayoutPlanner.layout(input)
    input.blocks = [
      .init(id: "reply", position: .aboveText, width: .flexible(preferred: 220, minimum: 120), height: 40),
      // Only what stands over the emoji shows; a link preview or a photo puts them in a bubble instead.
      .init(id: "preview", position: .belowText, width: .fixed(200), height: 60),
    ]
    let layout = MessageLayoutPlanner.layout(input)
    #expect(!layout.bubble.isVisible)
    #expect(layout.blockOrder == ["reply"])
    let reply = try #require(layout.frame(.block("reply")))
    let text = try #require(layout.frame(.text))
    #expect(reply.width == 220)
    #expect(text.minY == reply.maxY + metrics.blockSpacing)
    #expect(outgoing ? abs(reply.maxX - text.maxX) <= 0.5 : abs(reply.minX - text.minX) <= 0.5)
    // Everything else is where it is without the reply, that much lower.
    let shift = text.minY - (try #require(alone.frame(.text))).minY
    for node in [MessageLayoutNode.text, .time, .reaction("👍")] {
      let before = try #require(alone.frame(node))
      let after = try #require(layout.frame(node))
      #expect(abs(after.minX - before.minX) <= 0.5 && abs(after.minY - before.minY - shift) <= 0.5, "\(node)")
    }
  }

  @Test(
    "However wide their reactions, large emoji keep to the message's side and their time stays with them",
    arguments: [false, true], [false, true]
  )
  func emojiReactionsSide(outgoing: Bool, hasReply: Bool) throws {
    for count in [1, 5] {
      let reactions = (0 ..< count).map { MessageLayoutInput.Reaction(id: "\($0)", size: CGSize(width: 52, height: 26)) }
      var input = Fixtures.message("😀", outgoing: outgoing, reactions: reactions, emoji: true)
      if hasReply {
        input.blocks = [.init(id: "reply", position: .aboveText, width: .flexible(preferred: 150, minimum: 120), height: 40)]
      }
      let layout = MessageLayoutPlanner.layout(input)
      let text = try #require(layout.frame(.text))
      let time = try #require(layout.frame(.time))
      let first = try #require(layout.frame(.reaction("0")))
      let last = try #require(layout.frame(.reaction("\(count - 1)")))
      let reply = layout.frame(.block("reply"))
      if let reply { #expect(reply.width == 150) }
      if outgoing {
        #expect(abs(last.maxX - text.maxX) <= 0.5)
        if let reply { #expect(abs(reply.maxX - text.maxX) <= 0.5) }
      } else {
        #expect(abs(first.minX - text.minX) <= 0.5)
        if let reply { #expect(abs(reply.minX - text.minX) <= 0.5) }
      }
      #expect(abs(time.maxX - max(text.maxX, text.minX + time.width)) <= 0.5)
    }
  }

  @Test("A reserved footer keeps the same geometry and only hides the time")
  func reservedFooter() {
    let visible = MessageLayoutPlanner.layout(Fixtures.message("Streaming"))
    let reserved = MessageLayoutPlanner.layout(Fixtures.message("Streaming", footer: .reserved))
    #expect(visible.frames == reserved.frames)
    #expect(reserved.hiddenNodes == [.time])
    let reveal = MessageLayoutTransition(from: reserved, to: visible)
    #expect(reveal.changes.isEmpty)
    #expect(reveal.shown == [.time])
  }

  @Test("Many reactions wrap, and the time moves below a full last row")
  func reactionWrapping() throws {
    let reactions = (0 ..< 9).map { MessageLayoutInput.Reaction(id: "r\($0)", size: CGSize(width: 52, height: 26)) }
    let layout = MessageLayoutPlanner.layout(Fixtures.message("Party", reactions: reactions))
    let frames = try reactions.map { try #require(layout.frame(.reaction($0.id))) }
    #expect(Set(frames.map(\.minY)).count > 1)
    let content = layout.bubble.body.inset(by: metrics.bubbleInsets)
    #expect(frames.allSatisfy { content.insetBy(dx: -0.5, dy: -0.5).contains($0) })
    #expect(layout.reactionOrder == reactions.map(\.id))
    if layout.timePlacement == .below {
      #expect(try #require(layout.frame(.time)).minY >= frames.map(\.maxY).max()!)
    }
  }

  @Test("The avatar sits at the bubble's bottom in its own column")
  func avatar() throws {
    let layout = MessageLayoutPlanner.layout(Fixtures.message("With avatar", avatar: .visible))
    let avatar = try #require(layout.frame(.avatar))
    #expect(avatar.maxY == layout.bubble.body.maxY)
    #expect(avatar.minX == metrics.rowLeadingInset)
    #expect(layout.bubble.body.minX >= avatar.maxX + metrics.avatarSpacing)
    let reserved = MessageLayoutPlanner.layout(Fixtures.message("With avatar", avatar: .reserved))
    #expect(reserved.frame(.avatar) == nil)
    #expect(reserved.bubble.frame == layout.bubble.frame)
  }

  @Test("A sender name sits above the bubble and pushes it down")
  func senderName() throws {
    var input = Fixtures.message("Hello group", avatar: .reserved)
    let plain = MessageLayoutPlanner.layout(input)
    input.name = Fixtures.text("Ava", font: Fixtures.font(13))
    let named = MessageLayoutPlanner.layout(input)
    let name = try #require(named.frame(.name))
    #expect(name.minY == metrics.nameTopSpacing)
    #expect(name.height >= metrics.nameMinimumHeight)
    #expect(named.bubble.body.minY == name.maxY + metrics.nameBottomSpacing)
    #expect(name.minX == named.bubble.body.minX + metrics.nameLeadingInset)
    #expect(named.size.height > plain.size.height)
    #expect(named.accessibilityOrder.first == .name)
  }

  @Test("Every frame is finite, pixel-aligned and deterministic", arguments: [false, true])
  func invariants(outgoing: Bool) {
    let strings = ["Hi", "سلام", String(repeating: "Wrap me please ", count: 12), "😀😀", "A\n\nB\n"]
    for rowWidth: CGFloat in [320, 375, 390, 430, 768] {
      for string in strings {
        for reactions in [[], [Fixtures.reaction]] {
          let input = Fixtures.message(string, rowWidth: rowWidth, outgoing: outgoing, reactions: reactions)
          let layout = MessageLayoutPlanner.layout(input)
          let again = MessageLayoutPlanner.layout(input)
          #expect(layout.frames == again.frames)
          #expect(layout.size.height == again.size.height)
          for (node, frame) in layout.frames {
            #expect(Fixtures.isFinite(frame), "\(node) \(frame)")
            #expect(Fixtures.grid.isAligned(frame), "\(node) \(frame) not on the pixel grid")
            #expect(frame.minX >= 0 && frame.maxX <= rowWidth + 0.01, "\(node) outside the row")
            if node != .bubble, node != .avatar, node != .name {
              #expect(layout.bubble.body.insetBy(dx: -0.01, dy: -0.01).contains(frame), "\(node) outside the bubble")
            }
          }
          #expect(layout.size.height >= layout.bubble.frame.maxY)
          #expect(layout.bubble.body.height >= metrics.cornerRadius * 2)
        }
      }
    }
  }

  @Test("Cached and uncached plans match")
  func cachedPlans() {
    let cache = TextLayoutCache()
    let input = Fixtures.message(String(repeating: "Cache me ", count: 10), reactions: [Fixtures.reaction])
    let cached = MessageLayoutPlanner.layout(input, cache: cache)
    let fresh = MessageLayoutPlanner.layout(input)
    #expect(cached.frames == fresh.frames)
    #expect(MessageLayoutPlanner.layout(input, cache: cache).frames == cached.frames)
  }
}

private extension CGRect {
  func inset(by insets: MessageLayoutMetrics.Insets) -> CGRect {
    CGRect(
      x: minX + insets.leading,
      y: minY + insets.top,
      width: width - insets.horizontal,
      height: height - insets.vertical
    )
  }
}
