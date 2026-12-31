import InlineProtocol
import Testing

@testable import InlineKit

@MainActor
@Suite("Send after this turn")
struct AgentQueuedSendTests {
  private static let peer = Peer.thread(id: 7)

  private static func state(_ run: AgentWorkRunState, bot: Int64 = 9, revision: Int64 = 1) -> AgentWorkState {
    AgentWorkState(key: .init(peer: peer, botUserID: bot), sessionID: bot, runState: run, revision: revision)
  }

  private static func entities(_ offset: Int64, _ length: Int64, mention: Int64? = nil) -> MessageEntities {
    .with {
      $0.entities = [.with {
        $0.type = mention == nil ? .bold : .mention
        $0.offset = offset
        $0.length = length
        if let mention { $0.mention = .with { $0.userID = mention } }
      }]
    }
  }

  @Test("only while one agent is at work")
  func agent() {
    let store = AgentWorkStateStore()
    let agent = { AgentQueuedSend.agent(in: Self.peer, store: store, access: { _ in nil }, commands: .init()) }
    #expect(agent() == nil)
    store.apply(Self.state(.working))
    #expect(agent() == 9)
    store.apply(Self.state(.waiting(.approval), revision: 2))
    #expect(agent() == 9)
    store.apply(Self.state(.waiting(.limit), revision: 3))
    #expect(agent() == nil)
    store.apply(Self.state(.idle, revision: 4))
    #expect(agent() == nil)
    store.apply(Self.state(.working, revision: 5))
    store.apply(Self.state(.working, bot: 10))
    #expect(agent() == nil)
  }

  @Test("only an agent that has the command, for a person who may send into its turn")
  func allowed() {
    let store = AgentWorkStateStore()
    store.apply(Self.state(.working))
    let access = { (operations: Set<InlineProtocol.AgentGrantOperation>) in
      AgentGrantAccess(botUserID: 9, ownerUserID: 1, viewerUserID: 42, operations: operations, revision: 1)
    }
    let commands = { (names: [String]) in
      let store = PeerBotCommandsStore()
      store.store([.with {
        $0.bot.id = 9
        $0.commands = names.map { name in .with { $0.command = name } }
      }], for: Self.peer, at: .now)
      return store
    }
    let agent = {
      AgentQueuedSend.agent(in: Self.peer, store: store, access: { _ in access($0) }, commands: commands($1))
    }
    #expect(agent([.invoke, .steer], ["queue", "stop"]) == 9)
    #expect(agent([.invoke], ["queue"]) == nil)
    #expect(agent([.steer], ["help"]) == nil)
  }

  @Test("a command, a message for somebody else and an empty one can't wait")
  func canWait() {
    #expect(AgentQueuedSend.canWait("then run the tests", entities: .init(), for: 9))
    #expect(!AgentQueuedSend.canWait("/stop", entities: .init(), for: 9))
    #expect(!AgentQueuedSend.canWait("  \n", entities: .init(), for: 9))
    #expect(AgentQueuedSend.canWait("@claude next", entities: Self.entities(0, 7, mention: 9), for: 9))
    #expect(!AgentQueuedSend.canWait("@dena next", entities: Self.entities(0, 5, mention: 5), for: 9))
    #expect(AgentQueuedSend.canWait("ask @dena next", entities: Self.entities(4, 5, mention: 5), for: 9))
  }

  @Test("every name it starts with counts, and what follows them")
  func names() {
    let both = MessageEntities.with { $0.entities = Self.entities(8, 6, mention: 10).entities + Self.entities(0, 7, mention: 9).entities }
    #expect(!AgentQueuedSend.canWait("@claude @codex compare", entities: both, for: 9))
    let group = MessageEntities.with {
      $0.entities = [.with { $0.type = .groupMention; $0.length = 5; $0.groupMention = .init() }]
    }
    #expect(!AgentQueuedSend.canWait("@team look", entities: group, for: 9))
    #expect(!AgentQueuedSend.canWait("@claude /compact", entities: Self.entities(0, 7, mention: 9), for: 9))
    #expect(!AgentQueuedSend.canWait("@claude", entities: Self.entities(0, 7, mention: 9), for: 9))
    #expect(AgentQueuedSend.canWait("👍 @dena agrees", entities: Self.entities(3, 5, mention: 5), for: 9))
  }

  @Test("a reply waits only when it is to that agent or to yourself")
  func replies() {
    let canWait = { AgentQueuedSend.canWait("next", entities: .init(), replyTo: $0, for: 9, viewer: 42) }
    #expect(canWait(nil) && canWait(9) && canWait(42))
    #expect(!canWait(10))
  }

  @Test("the command goes in front and bold words stay bold")
  func message() {
    let (text, entities) = AgentQueuedSend.message("run 👍 tests", entities: Self.entities(7, 5), for: 9)
    #expect(text == "/queue run 👍 tests")
    let bold = entities.entities[1]
    let utf16 = Array(text.utf16)
    #expect(String(decoding: utf16[Int(bold.offset) ..< Int(bold.offset + bold.length)], as: UTF16.self) == "tests")
    #expect(entities.entities[0].type == .botCommand)
    #expect(entities.entities[0].offset == 0 && entities.entities[0].length == 6)
    #expect(entities.entities[0].botCommand.botUserID == 9)
    // A plain Send leaves it as it is.
    let plain = AgentQueuedSend.message("run 👍 tests", entities: Self.entities(7, 5), for: nil)
    #expect(plain.text == "run 👍 tests" && plain.entities == Self.entities(7, 5))
  }
}
