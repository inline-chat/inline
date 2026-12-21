@testable import InlineMacSidebarModel
import Testing

@Suite("Sidebar unread navigation")
struct SidebarUnreadNavigationTests {
  private func target(from open: Int?, unread: Set<Int>, forward: Bool) -> Int? {
    SidebarUnreadNavigation.target(from: open, count: 6, forward: forward, isUnread: unread.contains)
  }

  @Test func skipsReadChats() {
    #expect(target(from: 1, unread: [0, 4], forward: true) == 4)
    #expect(target(from: 4, unread: [0, 2], forward: false) == 2)
  }

  @Test func goesAroundTheEnds() {
    #expect(target(from: 4, unread: [1], forward: true) == 1)
    #expect(target(from: 1, unread: [5], forward: false) == 5)
  }

  @Test func startsAtTheNearEndWithNoChatOpen() {
    #expect(target(from: nil, unread: [0, 5], forward: true) == 0)
    #expect(target(from: nil, unread: [0, 5], forward: false) == 5)
  }

  @Test func staysWhenOnlyTheOpenChatIsUnread() {
    #expect(target(from: 3, unread: [3], forward: true) == nil)
    #expect(target(from: 3, unread: [], forward: false) == nil)
    #expect(SidebarUnreadNavigation.target(from: nil, count: 0, forward: true) { _ in true } == nil)
  }
}
