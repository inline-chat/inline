import type { ChatRow, MemberRow, UserGroupRow, UserRow } from "@inline/core-protocol"
import { chatId as toChatId, spaceId as toSpaceId, userId as toUserId, type UserID } from "@inline/ids"
import { computed, effect, signal } from "@inline/reactive"
import { afterEach, describe, expect, it } from "vitest"
import { createParticipantsModel, type ParticipantsModel } from "../chat-info/participants-model"
import { testHarness, type TestHarness } from "../chat-info/testing"
import {
  canRemoveParticipants,
  createMentionSuggestions,
  mentionAddContext,
  mentionAddDecision,
  mentionedByEdit,
  mentionedIn,
  policyMessageCount,
  recentSenders,
  type DirectPeer,
  type MentionSuggestions,
} from "./index"

const uid = (n: number) => toUserId(String(n))
const cid = (n: number) => toChatId(String(n))
const space = toSpaceId("7")
const me = uid(1)

const users: UserRow[] = [
  { kind: "user", id: me, firstName: "Mo", lastName: "Rajabi", username: "mo" },
  { kind: "user", id: uid(2), firstName: "Ada", lastName: "Lovelace", username: "ada" },
  { kind: "user", id: uid(3), firstName: "Zoë", username: "zoe" },
  { kind: "user", id: uid(4), firstName: "Helper", bot: true, username: "helper_bot" },
  { kind: "user", id: uid(5), firstName: "مریم", lastName: "میرزاخانی" },
  { kind: "user", id: uid(6), firstName: "Émile", lastName: "Borel", username: "emile" },
  { kind: "user", id: uid(8), firstName: "Yuki", lastName: "由紀" },
  { kind: "user", id: uid(9), firstName: "Grace", lastName: "Hopper", username: "grace" },
]

const design: UserGroupRow = {
  kind: "userGroup",
  id: "500",
  spaceId: space,
  name: "Design",
  description: "Product design",
  memberCount: 1,
  userIds: [uid(3)],
  currentUserIsMember: false,
}
const engineering: UserGroupRow = { ...design, id: "501", name: "Engineering", description: "Builds things", memberCount: 4, userIds: [uid(6)] }

const thread: ChatRow = { kind: "chat", id: cid(10), title: "Plans", spaceId: space }

let h: TestHarness | undefined
let participants: ParticipantsModel | undefined
let mentions: MentionSuggestions | undefined
afterEach(() => {
  mentions?.dispose()
  participants?.dispose()
  h?.dispose()
  mentions = undefined
  participants = undefined
  h = undefined
})

const setup = async (options: { recent?: UserID[]; direct?: DirectPeer[]; membersComplete?: boolean } = {}) => {
  h = testHarness({ me })
  h.core.setUsers(users)
  h.core.setChat(thread)
  h.core.setGroups([design, engineering])
  h.core.setParticipants(cid(10), [me, uid(2), uid(5)], { groupIds: ["500"] })
  h.core.setSpaceMembers(
    space,
    options.membersComplete === false ? [{ userId: me }] : [me, 2, 3, 4, 5, 6, 8].map((n) => ({ userId: typeof n === "number" ? uid(n) : n })),
    { complete: options.membersComplete !== false, loading: options.membersComplete === false },
  )
  // Direct-chat peers' user rows come with the sidebar in the app.
  h.client.subscribe({ kind: "user", userId: uid(9) })
  participants = createParticipantsModel({ client: h.client, chatId: cid(10), viewerId: me, clock: h.time })
  mentions = createMentionSuggestions({
    client: h.client,
    viewerId: me,
    participants,
    recentSenders: signal(options.recent ?? []),
    directPeers: signal(options.direct ?? []),
  })
  const stop = effect(() => void mentions!.candidates.get())
  await h.flush()
  return { t: h, m: mentions, stop }
}

const titles = (rows: readonly { title: string }[]) => rows.map((row) => row.title)
const at = (query: string) => ({ kind: "mention" as const, query, range: { from: 0, to: 1 + query.length } })

describe("mention suggestions: order (Mac MentionCompletionCandidate.precedes)", () => {
  it("puts access first, then recent speakers, pinned and recent direct chats, groups, participants, members; never the viewer", async () => {
    const { m, stop } = await setup({
      recent: [uid(5), me, uid(4)],
      direct: [
        { userId: uid(9), lastMessageDate: 100 },
        { userId: uid(2), lastMessageDate: 50, pinned: true },
      ],
    })
    expect(titles(m.suggest(at("")))).toEqual([
      "مریم میرزاخانی", // access, spoke last
      "Ada Lovelace", // access, pinned direct chat
      "Design", // a group with access, before people at the same rank
      "Zoë", // access through the Design group
      "Helper", // a member who spoke recently
      "Engineering", // a group without access, before members
      "Émile Borel",
      "Yuki 由紀",
    ])
    // Grace is known only from a direct chat: offered when searched.
    expect(titles(m.suggest(at("gr")))).toEqual(["Grace Hopper"])
    expect(m.suggest({ kind: "emoji", query: "gr", range: { from: 0, to: 3 } })).toEqual([])
    stop()
  })

  it("puts a pinned direct chat before one written to later", async () => {
    const direct = (pinned: boolean): DirectPeer[] => [
      { userId: uid(6), lastMessageDate: 100 },
      { userId: uid(8), lastMessageDate: 50, pinned },
    ]
    for (const [pinned, order] of [
      [true, ["Yuki 由紀", "Émile Borel"]],
      [false, ["Émile Borel", "Yuki 由紀"]],
    ] as const) {
      const { m, stop, t } = await setup({ direct: direct(pinned) })
      expect(titles(m.suggest(at(""))).filter((title) => (order as readonly string[]).includes(title))).toEqual(order)
      stop()
      m.dispose()
      participants?.dispose()
      t.dispose()
    }
  })

  it("buckets matches the Mac way: exact username, exact name, whole words, prefix, then descriptions", async () => {
    const { m, stop } = await setup()
    expect(titles(m.rows("zoe"))).toEqual(["Zoë"])
    expect(titles(m.rows("helper"))).toEqual(["Helper"])
    // "design" is a whole word of the group's name (exact) and of its description (detail).
    expect(titles(m.rows("design"))).toEqual(["Design"])
    // "build" is only in Engineering's description: it ranks with details.
    expect(titles(m.rows("build"))).toEqual(["Engineering"])
    // "e": word prefixes first, then substrings, each bucket in the base order (access first, groups before people).
    expect(titles(m.rows("e"))).toEqual(["Engineering", "Émile Borel", "Design", "Ada Lovelace", "Zoë", "Helper"])
    // "ada l": whole words of a name beat a username prefix.
    expect(titles(m.rows("ada l"))).toEqual(["Ada Lovelace"])
    // Punctuation alone matches nothing.
    expect(m.rows(".")).toEqual([])
    stop()
  })

  it("folds scripts and accents with the shared matcher", async () => {
    const { m, stop } = await setup()
    // Arabic yeh typed for the Persian one.
    expect(titles(m.rows("مريم"))).toEqual(["مریم میرزاخانی"])
    expect(titles(m.rows("emile"))).toEqual(["Émile Borel"])
    expect(titles(m.rows("由紀"))).toEqual(["Yuki 由紀"])
    stop()
  })
})

describe("mention suggestions: people from outside the chat", () => {
  const bots = [
    { userId: uid(4), name: "Helper", username: "helper_bot" },
    { userId: uid(40), name: "Scout", username: "scout_bot" },
  ]
  const scoped = async (spaceId: typeof space | undefined, options: { access?: UserID[]; direct?: DirectPeer[] } = {}) => {
    h = testHarness({ me })
    h.core.setUsers(users)
    h.core.setSpaceMembers(space, [{ userId: me }, { userId: uid(2) }, { userId: uid(4) }])
    h.client.subscribe({ kind: "user", userId: uid(9) })
    mentions = createMentionSuggestions({
      client: h.client,
      viewerId: me,
      // A thread that does not exist yet: who was picked for it, and its space.
      participants: { access: signal({ userIds: new Set([me, ...(options.access ?? [])]), groupIds: new Set<string>() }), spaceId: signal(spaceId) },
      ownBots: signal(bots),
      directPeers: signal(options.direct ?? []),
    })
    effect(() => void mentions!.candidates.get())
    await h.flush()
    return mentions
  }

  it("offers the account's own bots outside a space, also ones the device does not have", async () => {
    const m = await scoped(undefined)
    expect(titles(m.suggest(at("")))).toEqual(["Helper", "Scout"])
    expect(m.suggest(at("scout"))[0]).toMatchObject({ subtitle: "@scout_bot", item: { atom: { type: "mention", userId: uid(40) }, label: "@Scout" }, mention: { source: "ownedBot", bot: true } })
  })

  it("offers in a space only the bots that are in it, before its other members", async () => {
    const m = await scoped(space)
    expect(titles(m.suggest(at("")))).toEqual(["Helper", "Ada Lovelace"])
    expect(m.suggest(at("scout"))).toEqual([])
  })

  it("offers each once, never the viewer, and people of direct chats only when searched", async () => {
    const m = await scoped(undefined, { access: [uid(4)], direct: [{ userId: me }, { userId: uid(4) }, { userId: uid(9) }] })
    expect(titles(m.suggest(at("")))).toEqual(["Helper", "Scout"])
    expect(m.suggest(at("helper"))).toMatchObject([{ mention: { source: "participant" } }])
    expect(titles(m.suggest(at("gra")))).toEqual(["Grace Hopper"])
    expect(m.suggest(at("mo"))).toEqual([])
  })
})

describe("mention suggestions: what a row carries", () => {
  it("gives the composer a mention atom and label, and the list what it draws", async () => {
    const { m, stop } = await setup()
    const [ada] = m.rows("ada")
    expect(ada).toMatchObject({
      id: `user:${uid(2)}`,
      title: "Ada Lovelace",
      subtitle: "@ada",
      avatar: { name: "Ada Lovelace", seed: "Ada Lovelace" },
      item: { kind: "mention", atom: { type: "mention", userId: uid(2) }, label: "@Ada" },
      mention: { kind: "user", userId: uid(2), bot: false, source: "participant", hasAccess: true },
    })
    expect(m.rows("helper")[0]?.item).toEqual({ kind: "mention", atom: { type: "mention", userId: uid(4) }, label: "@Helper" })
    expect(m.rows("design")[0]).toMatchObject({
      subtitle: "Product design - 1 person",
      item: { kind: "mention", atom: { type: "groupMention", groupId: "500" }, label: "@Design" },
      mention: { kind: "group", groupId: "500", hasAccess: true },
    })
    // Rows keep their identity between calls, so the composer's list does not re-render.
    expect(m.rows("")[0]).toBe(m.rows("")[0])
    stop()
  })
})

describe("mention suggestions: updating", () => {
  it("is synchronous for what is on the device and grows when the member list completes", async () => {
    const { t, m, stop } = await setup({ membersComplete: false })
    const seen: number[] = []
    const watch = effect(() => void seen.push(m.suggest(at("")).length))
    // Participants and both groups are on the device; Zoë (access through Design) has no user row yet.
    expect(titles(m.rows(""))).toEqual(["Design", "Ada Lovelace", "مریم میرزاخانی", "Engineering"])
    t.core.setSpaceMembers(space, [me, 2, 3, 4, 5, 6, 8].map((n) => ({ userId: typeof n === "number" ? uid(n) : n })), { complete: true })
    await t.flush()
    expect(titles(m.rows(""))).toEqual(["Design", "Ada Lovelace", "Zoë", "مریم میرزاخانی", "Engineering", "Émile Borel", "Helper", "Yuki 由紀"])
    expect(seen).toEqual([4, 8])
    watch()
    stop()
  })

  it("reads recent speakers from a chat window, newest first, each once", () => {
    const keys = signal(["m:1", "m:2", "m:3", "m:4"] as never[])
    const rows: Record<string, { fromId: UserID }> = {
      "m:1": { fromId: uid(2) },
      "m:2": { fromId: uid(5) },
      "m:3": { fromId: uid(2) },
      "m:4": { fromId: me },
    }
    const recent = recentSenders({ rowKeys: keys, row: (key) => computed(() => rows[key]) })
    expect(recent.peek()).toEqual([me, uid(2), uid(5)])
  })
})

describe("mention add policy", () => {
  const base = {
    isThread: true,
    isPublic: false,
    isReplyThread: false,
    viewerId: me,
    messageCount: 3,
    takesGroups: true,
    participantIds: new Set([me, uid(2)]),
    participantGroupIds: new Set(["500"]),
  }
  const both = { userIds: [uid(3), uid(12)], groupIds: ["501", "1000"] }

  it.each([
    ["a private thread with few messages adds", base, { kind: "autoAdd", ...both }],
    ["a private thread with 10 messages asks", { ...base, messageCount: 10 }, { kind: "prompt", ...both }],
    ["a reply thread adds whatever its length", { ...base, isReplyThread: true, messageCount: 500 }, { kind: "autoAdd", ...both }],
    ["a sender who cannot remove is asked", { ...base, canRemoveParticipants: false }, { kind: "prompt", ...both }],
    ["a public thread does nothing", { ...base, isPublic: true }, { kind: "none" }],
    ["a direct message does nothing", { ...base, isThread: false }, { kind: "none" }],
    ["no viewer does nothing", { ...base, viewerId: undefined }, { kind: "none" }],
    ["people already in or being added are left out", { ...base, settledIds: { userIds: new Set([uid(3), uid(12)]), groupIds: new Set(["501", "1000"]) } }, { kind: "none" }],
    ["a thread that takes no group adds the people", { ...base, takesGroups: false }, { kind: "autoAdd", userIds: both.userIds, groupIds: [] }],
  ] as const)("%s", (_, context, expected) => {
    const mentioned = { userIds: [uid(12), uid(3), uid(2), me, uid(3), "0" as UserID], groupIds: ["1000", "500", "501", "501"] }
    expect(mentionAddDecision(mentioned, context)).toEqual(expected)
  })

  it("counts messages from the window, judging a window with older messages as long", () => {
    expect(policyMessageCount({ loaded: 4, hasOlder: false })).toBe(4)
    expect(policyMessageCount({ loaded: 4, hasOlder: true })).toBe(10)
    expect(mentionAddDecision({ userIds: [uid(3)], groupIds: [] }, { ...base, messageCount: policyMessageCount({ loaded: 4, hasOlder: true }) }).kind).toBe("prompt")
  })

  it("lets the creator and the space's owners and admins remove", () => {
    const chat: ChatRow = { kind: "chat", id: cid(10), spaceId: space, createdBy: uid(2) }
    const membership = (role: MemberRow["role"]): MemberRow => ({ kind: "member", id: "m", userId: me, spaceId: space, ...(role ? { role } : {}) })
    expect(canRemoveParticipants({ chat, viewerId: uid(2) })).toBe(true)
    expect(canRemoveParticipants({ chat, viewerId: me, membership: membership("admin") })).toBe(true)
    expect(canRemoveParticipants({ chat, viewerId: me, membership: membership("owner") })).toBe(true)
    expect(canRemoveParticipants({ chat, viewerId: me, membership: membership("member") })).toBe(false)
    expect(canRemoveParticipants({ chat: { ...chat, peerUserId: uid(2) }, viewerId: uid(2) })).toBe(false)
  })

  it("builds the context from a chat row and reads mentions from entities", () => {
    const reply: ChatRow = { kind: "chat", id: cid(11), parentChatId: cid(10), parentMessageId: "5" as never, spaceId: space, createdBy: me }
    const context = mentionAddContext({ chat: reply, viewerId: me, messageCount: 40, participantIds: new Set([me]), participantGroupIds: new Set() })
    expect(context).toMatchObject({ isThread: true, isPublic: false, isReplyThread: true, canRemoveParticipants: true })
    const mentioned = mentionedIn([
      { type: "mention", offset: 0, length: 4, userId: uid(3) },
      { type: "mention", offset: 0, length: 4, userId: uid(4), agentId: "9" },
      { type: "groupMention", offset: 5, length: 7, groupId: "500" },
      { type: "bold", offset: 0, length: 2 },
    ])
    expect(mentionAddDecision(mentioned, context)).toEqual({ kind: "autoAdd", userIds: [uid(3)], groupIds: ["500"] })
  })

  it("lets somebody outside into a thread under a public one, and asks for no group where the server takes none", () => {
    const context = (chat: Partial<ChatRow>) => {
      const row: ChatRow = { kind: "chat", id: cid(11), spaceId: space, createdBy: me, ...chat }
      const { isPublic, takesGroups } = mentionAddContext({ chat: row, viewerId: me, messageCount: 1, participantIds: new Set([me]), participantGroupIds: new Set() })
      return { isPublic, takesGroups }
    }
    expect(context({})).toEqual({ isPublic: false, takesGroups: true })
    expect(context({ isPublic: true })).toEqual({ isPublic: true, takesGroups: false })
    expect(context({ isPublic: true, parentChatId: cid(10) })).toEqual({ isPublic: false, takesGroups: false })
  })

  it("takes from an edit only whom the message did not mention before", () => {
    const ada = { type: "mention", offset: 0, length: 4, userId: uid(2) } as const
    const zoe = { type: "mention", offset: 5, length: 4, userId: uid(3) } as const
    const group = { type: "groupMention", offset: 10, length: 7, groupId: "500" } as const
    expect(mentionedByEdit([ada, zoe, group], [ada])).toEqual({ userIds: [uid(3)], groupIds: ["500"] })
    expect(mentionedByEdit([ada, group], [group, ada])).toEqual({ userIds: [], groupIds: [] })
    expect(mentionedByEdit([ada], undefined)).toEqual({ userIds: [uid(2)], groupIds: [] })
  })
})
