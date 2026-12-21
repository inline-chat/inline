@testable import InlineKit
import Testing
@testable import InlineIOS

@Suite("Reply thread redirect")
@MainActor
struct ReplyThreadRedirectTests {
  private let parent = Destination.chat(peer: .thread(id: 10))
  private let reserved = Destination.chat(peer: .thread(id: 70))
  private let existing = Destination.chat(peer: .thread(id: 80))
  private let redirect = ReplyThreadRedirect(reservedChatId: 70, chatId: 80)

  private func makeRouter(tracksHistory: Bool = false) -> Router {
    let router = Router(initialTab: .allChats, persistence: .externallyManaged, restoresPersistedState: false)
    router.tracksHistory = tracksHistory
    return router
  }

  @Test("the open thread is swapped in place in every tab")
  func swapsOpenThread() {
    let router = makeRouter()
    router[.allChats] = [parent, reserved]
    router[.inbox] = [.externalChat(peer: .thread(id: 70), contextSpaceID: 5, messageID: 3)]
    router.redirectThread(redirect)
    #expect(router[.allChats] == [parent, existing])
    #expect(router[.inbox] == [.externalChat(peer: .thread(id: 80), contextSpaceID: 5, messageID: 3)])
  }

  @Test("Back and Forward follow the swap, which is not a visit of its own")
  func swapsHistory() {
    let router = makeRouter(tracksHistory: true)
    router[.allChats] = [parent]
    router[.allChats] = [reserved]
    router.redirectThread(redirect)
    #expect(router.selectedTabPath == [existing])
    router.goBack()
    #expect(router.selectedTabPath == [parent])
    router.goForward()
    #expect(router.selectedTabPath == [existing])

    router[.allChats] = [parent]
    router.goBack()
    #expect(router.selectedTabPath == [existing])
  }

  @Test("a thread redirected while it is still being prepared opens as the existing one")
  func swapsPendingThread() async {
    let router = makeRouter()
    router[.allChats] = [parent]
    router.openPrimaryDestination(reserved)
    #expect(router.pendingPreparedDestination == reserved)
    router.redirectThread(redirect)
    #expect(router.pendingPreparedDestination == existing)
    while router.pendingPreparedDestination != nil { await Task.yield() }
    #expect(router[.allChats] == [parent, existing])
  }

  @Test("a chat the user is opening from the swapped thread still opens")
  func keepsUnrelatedPendingNavigation() async {
    let router = makeRouter()
    let other = Destination.chat(peer: .user(id: 9))
    router[.allChats] = [parent, reserved]
    router.openPrimaryDestination(other)
    router.redirectThread(redirect)
    while router.pendingPreparedDestination != nil { await Task.yield() }
    #expect(router[.allChats] == [parent, existing, other])
  }
}
