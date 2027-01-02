import Foundation
import GRDB
import InlineProtocol
import Testing
@testable import InlineKit

@Suite("Agent compose rule")
struct AgentComposeRuleTests {
  private static let bot: Int64 = 900
  private static let otherBot: Int64 = 901

  private static func mention(_ text: String, userID: Int64) -> NSAttributedString {
    NSAttributedString(string: text, attributes: [.mentionUserId: userID])
  }

  private static func draft(_ parts: NSAttributedString...) -> NSAttributedString {
    let value = NSMutableAttributedString()
    parts.forEach(value.append)
    return value
  }

  // MARK: Names

  @Test("the names a draft starts with, across spaces and punctuation, and every name in it")
  func names() {
    let text = Self.draft(
      NSAttributedString(string: "  "),
      Self.mention("@alice", userID: 7),
      NSAttributedString(string: ", "),
      Self.mention("@codex", userID: Self.bot),
      NSAttributedString(string: ": compare these with "),
      Self.mention("@claude", userID: Self.otherBot)
    )
    #expect(AgentComposeNames(text) == AgentComposeNames(
      leading: [7, Self.bot], all: [7, Self.bot, Self.otherBot]
    ))
    let later = Self.draft(NSAttributedString(string: "hey "), Self.mention("@codex", userID: Self.bot))
    #expect(AgentComposeNames(later) == AgentComposeNames(all: [Self.bot]))
    #expect(AgentComposeNames(NSAttributedString()) == AgentComposeNames())
  }

  @Test("a message's names read the same as its draft's, and broken entities are left out")
  func messageNames() {
    func entity(_ offset: Int64, _ length: Int64, _ userID: Int64) -> MessageEntity {
      .with {
        $0.type = .mention
        $0.offset = offset
        $0.length = length
        $0.mention = .with { $0.userID = userID }
      }
    }
    let entities = MessageEntities.with {
      // Not in order, as a server may send them.
      $0.entities = [entity(10, 7, Self.otherBot), entity(3, 6, Self.bot), entity(90, 4, 1), entity(-1, 4, 2)]
    }
    #expect(AgentComposeNames(text: "👋 @codex @claude hi", entities: entities) == AgentComposeNames(
      all: [Self.bot, Self.otherBot]
    ))
  }

  @Test("a group at the start keeps the message for it, and one later changes nothing")
  func groupNames() {
    func group(_ text: String) -> NSAttributedString {
      NSAttributedString(string: text, attributes: [.mentionGroupId: Int64(5)])
    }
    func answering(_ names: AgentComposeNames) -> [Int64] {
      AgentComposeRule.addressedBotUserIDs(
        names: names, replyToUserID: nil, followingBotUserIDs: [Self.otherBot], isBot: { $0 >= Self.bot }
      )
    }
    let first = AgentComposeNames(Self.draft(group("@design"), NSAttributedString(string: " can you look?")))
    #expect(first == AgentComposeNames(startsWithNames: true))
    #expect(answering(first) == [])

    let withAgent = AgentComposeNames(Self.draft(
      group("@design"), NSAttributedString(string: " "), Self.mention("@codex", userID: Self.bot),
      NSAttributedString(string: " look")
    ))
    #expect(withAgent == AgentComposeNames(leading: [Self.bot], all: [Self.bot]))
    #expect(answering(withAgent) == [Self.bot])

    let later = AgentComposeNames(Self.draft(NSAttributedString(string: "tell "), group("@design")))
    #expect(later == AgentComposeNames())
    #expect(answering(later) == [Self.otherBot])

    // The same in a message.
    let sent = AgentComposeNames(text: "@design can you look?", entities: .with {
      $0.entities = [.with { $0.type = .groupMention; $0.length = 7; $0.groupMention = .with { $0.groupID = 5 } }]
    })
    #expect(sent == first)
  }

  // MARK: Who answers

  /// The threads of the design page, by what each has: who follows it, who the draft names, who it replies to.
  struct Case: CustomTestStringConvertible, Sendable {
    let testDescription: String
    var follows: [String] = []
    var starts: [String] = []
    var names: [String] = []
    var replyTo: String?
    let row: AgentComposeRule.Row?

    init(
      _ name: String, follows: [String] = [], starts: [String] = [], names: [String] = [], replyTo: String? = nil,
      answers: [String] = [], quiet: [String] = [], noAccess: [String] = []
    ) {
      testDescription = name
      self.follows = follows
      self.starts = starts
      self.names = names
      self.replyTo = replyTo
      row = !answers.isEmpty ? .answers(answers.map(Case.id))
        : !quiet.isEmpty ? .quiet(quiet.map(Case.id))
        : !noAccess.isEmpty ? .noAccess(noAccess.map(Case.id)) : nil
    }

    private static let people = ["maya", "sam"]
    /// `mayas` is someone else's agent, and `muse` a bot without settings.
    private static let bots = ["claude", "codex", "amp", "air", "mini", "mayas", "muse"]

    static func id(_ name: String) -> Int64 {
      people.firstIndex(of: name).map { Int64($0 + 1) } ?? Int64(bots.firstIndex(of: name)! + 100)
    }
  }

  static let cases: [Case] = [
    // One person, one agent.
    Case("in the agent's DM", follows: ["claude"], answers: ["claude"]),
    Case("a new thread that names it", starts: ["claude"], answers: ["claude"]),
    Case("the next message there", follows: ["claude"], answers: ["claude"]),
    Case("a thread the agent made", follows: ["claude"], answers: ["claude"]),
    // One person, several agents.
    Case("a new thread that names two", starts: ["claude", "codex"], answers: ["claude", "codex"]),
    Case("the next message there, for both", follows: ["claude", "codex"], answers: ["claude", "codex"]),
    Case("another agent called into its thread", follows: ["claude"], starts: ["codex"], answers: ["codex"]),
    Case("the message after that", follows: ["claude"], answers: ["claude"]),
    Case("the same agent on two Macs", follows: ["mini"], starts: ["air"], answers: ["air"]),
    Case("another agent named midway joins in", follows: ["claude"], names: ["codex"], answers: ["claude", "codex"]),
    Case("the thread's own agent named midway", follows: ["claude"], names: ["claude"], answers: ["claude"]),
    // Several people, one agent.
    Case("people's thread, the agent named", starts: ["claude"], answers: ["claude"]),
    Case("people go on talking"),
    Case("a reply to the agent in people's thread", replyTo: "claude", answers: ["claude"]),
    Case("people's thread, a person named", starts: ["maya"]),
    Case("the agent's thread with a team", follows: ["claude"], answers: ["claude"]),
    Case("a person named first in the agent's thread", follows: ["claude"], starts: ["maya"], quiet: ["claude"]),
    Case(
      "a person named first, the agent midway",
      follows: ["claude"], starts: ["maya"], names: ["claude"], quiet: ["claude"]
    ),
    Case("a person named midway", follows: ["claude"], names: ["maya"], answers: ["claude"]),
    Case("a teammate's agent", follows: ["mayas"], noAccess: ["mayas"]),
    // Several people, several agents.
    Case(
      "a new thread with two agents and the team",
      starts: ["claude", "codex"], names: ["maya", "sam"], answers: ["claude", "codex"]
    ),
    Case("your agent's thread, a teammate's asked once", follows: ["codex"], answers: ["codex"]),
    Case("a reply to a person there", follows: ["codex"], replyTo: "maya", quiet: ["codex"]),
    Case("a reply to a person that names the agent", follows: ["codex"], names: ["codex"], replyTo: "maya", answers: ["codex"]),
    Case("a reply to another agent there", follows: ["codex"], replyTo: "claude", answers: ["claude"]),
    Case("three agents follow", follows: ["claude", "codex", "amp"], answers: ["claude", "codex", "amp"]),
    Case("yours and a teammate's both follow", follows: ["claude", "mayas"], answers: ["claude"]),
    // Bots without settings have no row.
    Case("a bot without settings", follows: ["muse"]),
    Case("a bot without settings called into the agent's thread", follows: ["claude"], starts: ["muse"], quiet: ["claude"]),
    Case("a bot without settings follows beside a teammate's agent", follows: ["muse", "mayas"]),
  ]

  @Test("the row shows the agents that answer, or that none does", arguments: cases)
  func row(_ test: Case) {
    let following = test.follows.map(Case.id)
    let leading = test.starts.map(Case.id)
    let addressed = AgentComposeRule.addressedBotUserIDs(
      names: AgentComposeNames(leading: leading, all: leading + test.names.map(Case.id)),
      replyToUserID: test.replyTo.map(Case.id),
      followingBotUserIDs: following,
      isBot: { $0 >= 100 }
    )
    #expect(AgentComposeRule.row(
      addressed: addressed,
      following: following,
      canAsk: { $0 != Case.id("mayas") },
      hasRow: { $0 != Case.id("muse") }
    ) == test.row)
  }

  // MARK: Who follows

  @Test("the chat keeps who follows it, tells none from not known, and takes changes")
  func followingBots() throws {
    let database = try AppDatabase(DatabaseQueue())
    try database.dbWriter.write { db in
      func sent(_ following: [Int64]?) -> InlineProtocol.Chat {
        .with {
          $0.id = 50
          $0.title = "Search"
          $0.peerID = .with { $0.chat = .with { $0.chatID = 50 } }
          if let following { $0.followingBots = .with { $0.userIds = following } }
        }
      }
      func stored() throws -> [Int64]? { try Chat.fetchOne(db, id: 50)?.followingBotUserIDs }

      try Chat(from: sent(nil)).saveFull(db)
      #expect(try stored() == nil)
      try Chat(from: sent([])).saveFull(db)
      #expect(try stored() == [])
      try Chat(from: sent([Self.bot])).saveFull(db)
      // A server that doesn't say leaves what is known.
      try Chat(from: sent(nil)).saveFull(db)
      #expect(try stored() == [Self.bot])

      try InlineProtocol.UpdateChatInfo.with {
        $0.chatID = 50
        $0.followingBots = .with { $0.userIds = [Self.bot, Self.otherBot] }
      }.apply(db)
      #expect(try stored() == [Self.bot, Self.otherBot])
      try InlineProtocol.UpdateChatInfo.with { $0.chatID = 50; $0.title = "Faster search" }.apply(db)
      #expect(try stored() == [Self.bot, Self.otherBot])
      try InlineProtocol.UpdateChatInfo.with { $0.chatID = 50; $0.followingBots = .init() }.apply(db)
      #expect(try stored() == [])
    }
  }

  @Test("the bots a thread's first message names follow until the next one")
  func openingMessage() throws {
    let database = try AppDatabase(DatabaseQueue())
    try database.dbWriter.write { db in
      for (id, isBot) in [(Self.bot, true), (Self.otherBot, true), (7, false)] {
        var user = User(id: id, email: nil, firstName: "User \(id)")
        user.bot = isBot
        try user.insert(db)
      }
      try Chat(
        id: 50, date: Date(), type: .thread, title: nil, spaceId: nil,
        followingBots: Chat.serializedFollowingBots([])
      ).insert(db)
      func following() throws -> [Int64]? {
        try AgentThreadToolbarModel.fetchSnapshot(db, chatID: 50).followingBotUserIDs
      }
      #expect(try following() == [])

      var message = Message(
        messageId: -5, randomId: 5, fromId: 7, date: Date(), text: "@a @b @c go", peerUserId: nil, peerThreadId: 50,
        chatId: 50
      )
      message.entities = .with {
        $0.entities = [Self.otherBot, 7, Self.bot].enumerated().map { index, userID in
          .with {
            $0.type = .mention
            $0.offset = Int64(index * 3)
            $0.length = 2
            $0.mention = .with { $0.userID = userID }
          }
        }
      }
      try message.save(db)
      try Chat.updateLastMsgId(db, chatId: 50, lastMsgId: -5, date: message.date)
      #expect(try following() == [Self.otherBot, Self.bot])

      // It arrived, and the server's list is still to come.
      try db.execute(sql: "UPDATE message SET messageId = 1 WHERE messageId = -5; UPDATE chat SET lastMsgId = 1")
      #expect(try following() == [Self.otherBot, Self.bot])

      // From the next message on, the server's list is the one that counts.
      try Message(
        messageId: 2, randomId: 6, fromId: 7, date: Date(), text: "and?", peerUserId: nil, peerThreadId: 50, chatId: 50
      ).insert(db)
      try Chat.updateLastMsgId(db, chatId: 50, lastMsgId: 2, date: Date())
      #expect(try following() == [])
    }
  }

  // MARK: Work and access

  @Test("work state ignores older revisions; output mode falls back to the agent default")
  @MainActor
  func workStateRevisions() {
    let store = AgentWorkStateStore()
    let peer = Peer.thread(id: 1)
    let key = AgentWorkState.Key(peer: peer, botUserID: Self.bot)
    #expect(store.outputMode(peer: peer, botUserID: Self.bot) == .detailed)
    store.apply(AgentWorkState(key: key, sessionID: 3, runState: .working, revision: 5))
    store.apply(AgentWorkState(key: key, sessionID: 3, runState: .idle, revision: 4))
    #expect(store.state(peer: peer, botUserID: Self.bot)?.runState == .working)
    store.setDefaultOutputMode(.friendly, botUserID: Self.bot)
    #expect(store.outputMode(peer: peer, botUserID: Self.bot) == .friendly)
    store.setOutputModeOverride(.detailed, peer: peer, botUserID: Self.bot)
    #expect(store.outputMode(peer: peer, botUserID: Self.bot) == .detailed)
  }

  @Test("picking the agent's default output clears the thread's choice, once the default is known")
  @MainActor
  func outputModePick() {
    let store = AgentWorkStateStore()
    // Shown as Detailed, but the agent's may turn out to be Friendly.
    #expect(store.outputModeOverride(picking: .detailed, botUserID: Self.bot) == .detailed)
    store.setDefaultOutputMode(.detailed, botUserID: Self.bot)
    #expect(store.outputModeOverride(picking: .detailed, botUserID: Self.bot) == nil)
    #expect(store.outputModeOverride(picking: .friendly, botUserID: Self.bot) == .friendly)
  }

  @Test("Output is offered to bots that report a runtime or declare the setting, until reset")
  @MainActor
  func outputModeOffer() {
    let store = AgentWorkStateStore()
    #expect(!store.offersOutputMode(botUserID: Self.bot))
    store.setDeclaresOutputMode(true, botUserID: Self.bot)
    #expect(store.offersOutputMode(botUserID: Self.bot))
    store.setDeclaresOutputMode(false, botUserID: Self.bot)
    #expect(!store.offersOutputMode(botUserID: Self.bot))
    store.setDeclaresOutputMode(true, botUserID: Self.bot)
    store.removeAll()
    #expect(!store.offersOutputMode(botUserID: Self.bot))
  }

  @Test("a moved work never moves back on a late update from the chat it left")
  @MainActor
  func movedWorkStaysMoved() {
    let store = AgentWorkStateStore()
    let source = Peer.thread(id: 10)
    let destination = Peer.thread(id: 11)
    let sourceKey = AgentWorkState.Key(peer: source, botUserID: Self.bot)
    let destinationKey = AgentWorkState.Key(peer: destination, botUserID: Self.bot)
    store.apply(AgentWorkState(key: sourceKey, sessionID: 3, runState: .working, revision: 5))
    // The move: same revision, into a subthread of the source.
    store.apply(AgentWorkState(
      key: destinationKey, sessionID: 3, runState: .working, revision: 5, parentChatID: 10
    ))
    #expect(store.state(peer: source, botUserID: Self.bot) == nil)
    #expect(store.state(peer: destination, botUserID: Self.bot)?.revision == 5)
    // A late source page, at the same or an older revision, is ignored.
    store.apply(AgentWorkState(key: sourceKey, sessionID: 3, runState: .idle, revision: 5))
    store.apply(AgentWorkState(key: sourceKey, sessionID: 3, runState: .idle, revision: 4))
    #expect(store.state(peer: source, botUserID: Self.bot) == nil)
    #expect(store.state(peer: destination, botUserID: Self.bot)?.runState == .working)
    // Newer state in the destination still applies.
    store.apply(AgentWorkState(
      key: destinationKey, sessionID: 3, runState: .idle, revision: 6, parentChatID: 10
    ))
    #expect(store.state(peer: destination, botUserID: Self.bot)?.runState == .idle)
  }

  @Test("server revisions order a DM move and an unseen intermediate thread")
  @MainActor
  func movedWorkSkipsUnseenAncestors() {
    let store = AgentWorkStateStore()
    let source = AgentWorkState.Key(peer: .user(id: 9), botUserID: Self.bot)
    let destination = AgentWorkState.Key(peer: .thread(id: 12), botUserID: Self.bot)
    store.apply(AgentWorkState(key: source, sessionID: 3, runState: .working, revision: 5))
    // The intermediate child (revision 6) has not synced to this device.
    store.apply(AgentWorkState(key: destination, sessionID: 3, runState: .working, revision: 7, parentChatID: 11))
    store.apply(AgentWorkState(key: source, sessionID: 3, runState: .idle, revision: 5))
    #expect(store.state(peer: source.peer, botUserID: Self.bot) == nil)
    #expect(store.state(peer: destination.peer, botUserID: Self.bot)?.revision == 7)
  }

  @Test("Stop controls the target's running work, else any running; paused work has no button")
  @MainActor
  func stopControlsRunningWork() {
    func work(_ botUserID: Int64, _ runState: AgentWorkRunState) -> AgentWorkState {
      AgentWorkState(
        key: .init(peer: .thread(id: 1), botUserID: botUserID), sessionID: botUserID, runState: runState, revision: 1
      )
    }
    func stops(_ states: [AgentWorkState], target: Int64?) -> Int64? {
      ComposeAgentChainModel.runWork(in: states, answering: [target].compactMap(\.self))?.key.botUserID
    }
    #expect(stops([work(1, .working), work(2, .waiting(.approval))], target: 2) == 2)
    #expect(stops([work(1, .working), work(2, .paused)], target: 2) == 1)
    #expect(stops([work(1, .working), work(2, .idle)], target: nil) == 1)
    #expect(stops([work(1, .paused), work(2, .idle)], target: 1) == nil)
  }

  @Test("grant requirements: owner always qualifies, access needs any grant")
  func grantRequirements() {
    let owner = AgentGrantAccess(botUserID: Self.bot, ownerUserID: 1, viewerUserID: 1, operations: [], revision: 1)
    let teammate = AgentGrantAccess(
      botUserID: Self.bot, ownerUserID: 1, viewerUserID: 2, operations: [.invoke], revision: 1
    )
    let stranger = AgentGrantAccess(botUserID: Self.bot, ownerUserID: 1, viewerUserID: 3, operations: [], revision: 1)
    #expect(owner.satisfies(.approve))
    #expect(teammate.satisfies(.access))
    #expect(!teammate.satisfies(.approve))
    #expect(!stranger.satisfies(.access))
    #expect(MessageActionPresentation.disabledReason(
      requirement: .approve, access: teammate, ownerName: "Bob", botName: "Codex"
    ) == "Only Bob can approve")
    #expect(MessageActionPresentation.disabledReason(
      requirement: .approve, access: nil, ownerName: "Bob", botName: "Codex"
    ) == nil)
  }

  @Test("open URL actions never open local files or scripts")
  func safeURLs() {
    #expect(MessageActionPresentation.safeURL("https://inline.chat") != nil)
    #expect(MessageActionPresentation.safeURL("codex://threads/abc") != nil)
    #expect(MessageActionPresentation.safeURL("file:///etc/passwd") == nil)
    #expect(MessageActionPresentation.safeURL("javascript:alert(1)") == nil)
  }
}
