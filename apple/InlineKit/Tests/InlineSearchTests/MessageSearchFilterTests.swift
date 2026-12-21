import Foundation
import InlineKit
import Testing

@testable import InlineSearch

@Suite("Message search filters")
struct MessageSearchFilterTests {
  @Test("a filter is recognized at the end of the query")
  func recognizesTrailingFilter() throws {
    let from = try #require(MessageSearchFilterInput("budget from:sa"))
    #expect(from.key == .from)
    #expect(from.value == "sa")
    #expect(from.text == "budget ")

    let first = try #require(MessageSearchFilterInput("HAS:"))
    #expect(first.key == .kind)
    #expect(first.value.isEmpty)
    #expect(first.text.isEmpty)
  }

  @Test("names can have spaces, other values can't")
  func namesHaveSpaces() throws {
    let chat = try #require(MessageSearchFilterInput("budget in:Design Team"))
    #expect(chat.key == .chat)
    #expect(chat.value == "Design Team")
    #expect(chat.text == "budget ")

    #expect(MessageSearchFilterInput("has:files budget") == nil)
  }

  @Test("ordinary words are not filters", arguments: [
    "", " ", "budget", "from", "login:", "https://inline.chat", "note: from sam", "at 10:30",
    "bug in: design", "in: ",
  ])
  func leavesWordsAlone(query: String) {
    #expect(MessageSearchFilterInput(query) == nil)
  }

  @Test("a filter typed in full is taken out once a space ends it")
  func takesCompletedFilters() throws {
    let day = try #require(MessageSearchFilterInput.day("2026-12-01"))

    var pasted = "budget after:2026-12-01 has:file report from:sam x"
    #expect(MessageSearchFilterInput.takeCompleted(from: &pasted) == [.since(day), .kind(.files)])
    #expect(pasted == "budget report from:sam x")

    for query in ["budget has:files", "has:nothing budget", "after:soon ", "budget ", ""] {
      var text = query
      #expect(MessageSearchFilterInput.takeCompleted(from: &text).isEmpty)
      #expect(text == query)
    }
  }

  @Test("days are read as written, and only real ones")
  func readsDays() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try #require(TimeZone(identifier: "America/New_York"))
    let day = try #require(MessageSearchFilterInput.day("2026-12-01", calendar: calendar))
    #expect(calendar.dateComponents([.year, .month, .day, .hour], from: day)
      == DateComponents(year: 2026, month: 12, day: 1, hour: 0))

    for value in ["2026-02-30", "2026-12", "26-12-01", "tomorrow", ""] {
      #expect(MessageSearchFilterInput.day(value, calendar: calendar) == nil)
    }
  }

  @Test("chips become the filters a search applies")
  func combinesChips() {
    let day = Date(timeIntervalSince1970: 1_780_000_000)
    #expect(MessageSearchFilters([.from(userId: 7, name: "Sam"), .chat(.thread(id: 5), title: "Design"), .since(day)])
      == MessageSearchFilters(peer: .thread(id: 5), fromUserId: 7, since: day))
    #expect(MessageSearchFilters([]).isEmpty)
  }
}
