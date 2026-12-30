/**
 * The settings of the agents in the chats on screen, after the Mac's
 * `BotChatSettingsCoordinator.swift`, `AgentThreadToolbarModel.swift` and
 * `AgentOutputModes.swift`.
 *
 * They come from three places: the settings the agent's own software keeps for
 * the chat (folder, model, reasoning, permissions, usage), what the server
 * keeps for a thread made for an agent (`ThreadAgent`), and how the agent
 * presents its work, in general and in this chat. An agent on screen is asked
 * once per connection, again when it ends a turn, and when somebody opens its
 * settings; which agents a chat has, also when somebody joins or leaves it. What it last said is kept on this device (`agentState` of the chat
 * and of the agent's user), so it shows at once the next time.
 *
 * A change shows at once and goes out one at a time per chat and agent; while
 * one is on its way, of several to the same setting only the last is sent. The
 * agent answers each with its settings as they are then. One made on settings
 * that had changed meanwhile is made once more on the new ones; one it refuses
 * goes back.
 */
import type { Update } from "@inline-chat/protocol/core"
import {
  AGENT_SETTING,
  type ActionAnswer,
  type AgentOutputMode,
  type AgentSettingControl,
  type AgentSettingsResource,
  type AgentSettingsSection,
  type ChatAgentsResource,
  type ThreadAgent,
} from "@inline/core-protocol"
import { chatId as makeChatId, spaceId as makeSpaceId, userId as makeUserId, type ChatID, type SpaceID, type UserID } from "@inline/ids"
import type { AgentDocument, AgentOverride, SavedAgent, SavedChatAgents } from "../database/models"
import { TransactionFailure } from "../realtime/transactions"
import { agentOverride, goesBackToDefaults, outputMode, type AgentRequests } from "./agent-requests"
import { chatOfPeer, type PeerContext } from "./peers"

export type AgentSettingsOptions = PeerContext & {
  requests: AgentRequests
  online: () => boolean
  now: () => number
  /** The chat this one is in, and its space: whoever is in those may be in this one too. */
  place: (chatId: ChatID) => { parent?: ChatID | undefined; space?: SpaceID | undefined }
  /** The agent a thread was made for, as stored. */
  thread: (chatId: ChatID) => ThreadAgent | undefined
  savedChat: (chatId: ChatID) => SavedChatAgents | undefined
  savedAgent: (botUserId: UserID) => SavedAgent | undefined
  saveChat: (chatId: ChatID, saved: SavedChatAgents) => void
  saveAgent: (botUserId: UserID, saved: SavedAgent) => void
  /** The settings of one agent in one chat changed, or, without an agent, which agents the chat has. */
  onChange: (chatId: ChatID, botUserId?: UserID) => void
}

/** Settings this old are asked for again when somebody opens them. */
const FRESH_MS = 15_000
/** A change lost on its way goes out once more after this. */
const RESEND_MS = 750

/** The agent did not take a change, and why. */
export class AgentRefusal extends Error {}

type Change = {
  /** Of several with the same key only the last is sent. */
  key: string
  /** Pressing it again while it is on its way is one press. */
  once?: boolean
  show: (shown: AgentSettingsResource) => AgentSettingsResource
  send: () => Promise<ActionAnswer | undefined>
}
type Waiting = Change & { asked: { resolve: (answer: ActionAnswer | undefined) => void; reject: (error: unknown) => void }[] }

/** Changes that go out one at a time, the first of them on its way. */
class ChangeQueue {
  readonly changes: Waiting[] = []

  constructor(private readonly onChange: () => void) {}

  add(change: Change): Promise<ActionAnswer | undefined> {
    return new Promise((resolve, reject) => {
      const asked = { resolve, reject }
      const same = this.changes.findIndex(({ key }, index) => key === change.key && (index > 0 || change.once))
      if (same < 0) this.changes.push({ ...change, asked: [asked] })
      else if (change.once) this.changes[same]!.asked.push(asked)
      else this.changes[same] = { ...change, asked: [...this.changes[same]!.asked, asked] }
      this.onChange()
      if (same < 0 && this.changes.length === 1) void this.run()
    })
  }

  private async run() {
    for (let change = this.changes[0]; change; change = this.changes[0]) {
      const settled = await change.send().then(
        (answer) => ({ answer }),
        (error: unknown) => ({ error }),
      )
      this.changes.shift()
      this.onChange()
      for (const { resolve, reject } of change.asked) {
        if ("error" in settled) reject(settled.error)
        else resolve(settled.answer)
      }
    }
  }
}

/** One agent in one chat. */
type Entry = {
  document?: AgentDocument
  chosen?: AgentOverride
  started?: boolean
  problem?: string
  /** The question that is on its way. */
  asking?: object
  askedAt?: number
  /** The connection it was last asked on. */
  asked: number
  askedStarted: number
  /** Changes the agent answered: a question asked before one of them has an old answer. */
  answered: number
  readonly queue: ChangeQueue
}

type ChatState = {
  agents?: ChatAgentsResource["agents"]
  suggested?: UserID
  /** The last question who they are, unless it was refused or lost. */
  askingAgents?: object
  askedAgents: number
  askedOverrides: number
  readonly entries: Map<UserID, Entry>
}

type AgentState = { saved: SavedAgent; asked: number; readonly queue: ChangeQueue }

const valued = (control: AgentSettingControl, value: boolean | string): AgentSettingControl => {
  if (control.kind === "toggle" && typeof value === "boolean") return { ...control, value }
  if ((control.kind === "select" || control.kind === "folder") && typeof value === "string") return { ...control, value }
  return control
}

const withValue = (sections: AgentSettingsSection[] | undefined, itemId: string, value: boolean | string) =>
  sections?.map((section) => ({
    ...section,
    items: section.items.map((item) => (item.id === itemId ? { ...item, control: valued(item.control, value) } : item)),
  }))

/** It says how much of its limits, or of its context, is used. */
const reportsUsage = ({ sections }: AgentDocument) =>
  sections.some(({ items }) =>
    items.some(
      ({ id, description }) =>
        id.startsWith(`${AGENT_SETTING.usageWindow}:`) || id.startsWith(`${AGENT_SETTING.context}:`) || (id === AGENT_SETTING.usage && !!description),
    ),
  )

export class AgentSettingsStore {
  private readonly chats = new Map<ChatID, ChatState>()
  private readonly agents = new Map<UserID, AgentState>()
  private connection = 1
  private stopped = false

  constructor(private readonly options: AgentSettingsOptions) {}

  // What is shown

  settings(chatId: ChatID, botUserId: UserID): AgentSettingsResource {
    const chat = this.chat(chatId)
    const entry = this.entry(chatId, botUserId)
    const { saved, queue } = this.agent(botUserId)
    const thread = this.options.thread(chatId)
    const own = thread?.botUserId === botUserId ? thread : undefined
    const shown: AgentSettingsResource = {
      kind: "agentSettings",
      ...(entry.document ? { sections: entry.document.sections } : {}),
      ...(saved.catalog ? { catalog: saved.catalog } : {}),
      ...(own ? { thread: own } : {}),
      pending: entry.queue.changes.flatMap(({ key }) => (key.startsWith(ITEM) ? key.slice(ITEM.length) : [])),
      loading: entry.asking !== undefined,
      ...(entry.problem ? { problem: entry.problem } : {}),
      output: {
        ...(entry.chosen?.mode ? { chosen: entry.chosen.mode } : {}),
        ...(saved.usual ? { usual: saved.usual } : {}),
        offered: saved.runtime === true || chat.agents?.some((agent) => agent.botUserId === botUserId && agent.output) === true,
      },
      owner: saved.owner === true,
      manages: saved.manages === true,
      reportsUsage: saved.usage === true,
      folderOpen: own !== undefined && saved.owner === true && entry.started === false,
      defaultsByName: !goesBackToDefaults(saved.bridgeVersion),
    }
    return [...queue.changes, ...entry.queue.changes].reduce((before, change) => change.show(before), shown)
  }

  chatAgents(chatId: ChatID): ChatAgentsResource {
    const { agents = [], suggested } = this.chat(chatId)
    return { kind: "chatAgents", agents, ...(suggested ? { suggested } : {}) }
  }

  // Asking

  /** An agent's settings are on screen: ask for all of them, once per connection. */
  want(chatId: ChatID, botUserId: UserID) {
    const entry = this.entry(chatId, botUserId)
    // `reconnected` has them asked.
    if (this.stopped || !this.options.online()) return
    this.askAgent(chatId, botUserId)
    this.askOverrides(chatId)
    if (entry.asked !== this.connection) this.askDocument(chatId, botUserId, entry)
    this.askStarted(chatId, botUserId, entry)
  }

  /** A chat's agents are on screen: ask who they are, once per connection. */
  wantAgents(chatId: ChatID) {
    const chat = this.chat(chatId)
    if (this.stopped || !this.options.online() || chat.askedAgents === this.connection) return
    chat.askedAgents = this.connection
    const asking = {}
    chat.askingAgents = asking
    this.ask(
      this.options.requests.chatAgents(chatId),
      ({ agents, suggested }) => {
        // Somebody joined or left since, and that question has the answer.
        if (chat.askingAgents !== asking) return
        chat.agents = agents
        if (suggested) chat.suggested = suggested
        else delete chat.suggested
        this.saveChat(chatId)
        this.options.onChange(chatId)
        for (const botUserId of chat.entries.keys()) this.options.onChange(chatId, botUserId)
      },
      () => {
        if (chat.askingAgents === asking) delete chat.askingAgents
      },
    )
  }

  /** A chat is opened: ask again who its agents are when the last question had no answer. */
  reopenAgents(chatId: ChatID) {
    const chat = this.chats.get(chatId)
    if (chat && !chat.askingAgents) chat.askedAgents = 0
  }

  /** Somebody opens an agent's settings, or looks at its usage. */
  refresh(chatId: ChatID, botUserId: UserID, force = false) {
    const entry = this.entry(chatId, botUserId)
    if (this.stopped || !this.options.online() || entry.asking || entry.queue.changes.length > 0) return
    if (!force && entry.askedAt !== undefined && this.options.now() - entry.askedAt < FRESH_MS) return
    this.askDocument(chatId, botUserId, entry)
  }

  /** An agent ended a turn: its usage changed, and the thread has its folder. */
  turnEnded(chatId: ChatID, botUserId: UserID) {
    const entry = this.chats.get(chatId)?.entries.get(botUserId)
    if (!entry) return
    entry.started = true
    this.saveChat(chatId)
    this.options.onChange(chatId, botUserId)
    if (entry.asked === this.connection) this.refresh(chatId, botUserId, true)
  }

  /** A new connection: updates may have been missed, and what is on screen asks again. */
  reconnected() {
    this.connection += 1
    for (const [chatId, { entries }] of this.chats) {
      this.options.onChange(chatId)
      for (const [botUserId, entry] of entries) {
        // Its answer went with the connection.
        delete entry.asking
        this.options.onChange(chatId, botUserId)
      }
    }
  }

  /** Updates delivered by a push or a catch-up page. */
  observe(updates: readonly Update[]) {
    if (this.stopped) return
    for (const { update } of updates) {
      if (update.oneofKind === "agentParticipation" && update.agentParticipation.participation) {
        const { participation } = update.agentParticipation
        const botUserId = makeUserId(participation.botUserId)
        const chatId = chatOfPeer(participation.peerId, botUserId, this.options)
        if (chatId && (this.chats.has(chatId) || this.options.savedChat(chatId))) this.override(chatId, botUserId, agentOverride(participation))
      } else if (update.oneofKind === "agentSettings" && update.agentSettings.settings) {
        const { botUserId, defaultOutputMode, revision } = update.agentSettings.settings
        this.learn(makeUserId(botUserId), { usual: outputMode(defaultOutputMode) ?? "detailed", settingsRevision: Number(revision) })
      } else if (update.oneofKind === "agentRuntime" && update.agentRuntime.runtime) {
        const { botUserId, bridgeVersion } = update.agentRuntime.runtime
        this.learn(makeUserId(botUserId), { runtime: true, ...(bridgeVersion ? { bridgeVersion } : {}) })
      } else this.membersChanged(update)
    }
  }

  /** Somebody joined or left, or a chat went elsewhere: the agents of the chats that changes may be others now. */
  private membersChanged(update: Update["update"]) {
    const changed = whoseMembers(update)
    if (!changed) return
    for (const [chatId, chat] of this.chats) {
      if (chat.askedAgents !== this.connection || !this.isWithin(chatId, changed)) continue
      if (changed.left && !chat.agents?.some(({ botUserId }) => botUserId === changed.left)) continue
      chat.askedAgents = 0
      this.options.onChange(chatId)
    }
  }

  private isWithin(chatId: ChatID, { chatId: changed, spaceId }: Members) {
    const seen = new Set<ChatID>()
    for (let at: ChatID | undefined = chatId; at && !seen.has(at); ) {
      const { parent, space } = this.options.place(at)
      if (at === changed || (spaceId !== undefined && space === spaceId)) return true
      seen.add(at)
      at = parent
    }
    return false
  }

  // Changing

  /** Set an item, or press it when it takes no value. Rejects with why it was not taken. */
  set(chatId: ChatID, botUserId: UserID, itemId: string, value?: boolean | string): Promise<ActionAnswer | undefined> {
    const entry = this.entry(chatId, botUserId)
    return entry.queue.add({
      key: `${ITEM}${itemId}`,
      ...(value === undefined ? { once: true } : {}),
      show: (shown) => {
        const sections = value === undefined ? shown.sections : withValue(shown.sections, itemId, value)
        return sections ? { ...shown, sections } : shown
      },
      send: () => this.sendItem(chatId, botUserId, entry, itemId, value),
    })
  }

  /** Set what a thread's own agent runs with. */
  setThread(chatId: ChatID, agent: ThreadAgent): Promise<ActionAnswer | undefined> {
    return this.entry(chatId, agent.botUserId).queue.add({
      key: "thread",
      show: (shown) => ({ ...shown, thread: agent }),
      send: () => this.options.requests.setThread(chatId, agent).then(() => undefined),
    })
  }

  /** Set an agent's output in a chat, or, without one, in every chat that has no choice of its own. */
  setOutput(botUserId: UserID, mode: AgentOutputMode | undefined, chatId?: ChatID): Promise<ActionAnswer | undefined> {
    if (chatId === undefined) {
      const usual = mode ?? "detailed"
      return this.agent(botUserId).queue.add({
        key: "output",
        show: (shown) => ({ ...shown, output: { ...shown.output, usual } }),
        send: async () => {
          this.learn(botUserId, { usual, settingsRevision: await this.options.requests.setUsualOutput(botUserId, usual) })
          return undefined
        },
      })
    }
    return this.entry(chatId, botUserId).queue.add({
      key: "output",
      show: (shown) => {
        const { chosen: _, ...output } = shown.output
        return { ...shown, output: { ...output, ...(mode ? { chosen: mode } : {}) } }
      },
      send: async () => {
        this.override(chatId, botUserId, await this.options.requests.setOutput(chatId, botUserId, mode))
        return undefined
      },
    })
  }

  stop() {
    this.stopped = true
    this.chats.clear()
    this.agents.clear()
  }

  // What is held

  private chat(chatId: ChatID): ChatState {
    let chat = this.chats.get(chatId)
    if (!chat) {
      const saved = this.options.savedChat(chatId)
      chat = {
        ...(saved?.agents ? { agents: saved.agents } : {}),
        ...(saved?.suggested ? { suggested: saved.suggested } : {}),
        askedAgents: 0,
        askedOverrides: 0,
        entries: new Map(),
      }
      this.chats.set(chatId, chat)
    }
    return chat
  }

  private entry(chatId: ChatID, botUserId: UserID): Entry {
    const { entries } = this.chat(chatId)
    let entry = entries.get(botUserId)
    if (!entry) {
      entry = {
        ...this.options.savedChat(chatId)?.settings?.[botUserId],
        asked: 0,
        askedStarted: 0,
        answered: 0,
        queue: new ChangeQueue(() => this.options.onChange(chatId, botUserId)),
      }
      entries.set(botUserId, entry)
    }
    return entry
  }

  private agent(botUserId: UserID): AgentState {
    let agent = this.agents.get(botUserId)
    if (!agent) {
      agent = { saved: this.options.savedAgent(botUserId) ?? {}, asked: 0, queue: new ChangeQueue(() => this.agentChanged(botUserId)) }
      this.agents.set(botUserId, agent)
    }
    return agent
  }

  private agentChanged(botUserId: UserID) {
    for (const [chatId, { entries }] of this.chats) if (entries.has(botUserId)) this.options.onChange(chatId, botUserId)
  }

  private saveChat(chatId: ChatID) {
    const { agents, suggested, entries } = this.chat(chatId)
    // Of agents whose settings are not on screen the saved ones stay.
    const settings = { ...this.options.savedChat(chatId)?.settings }
    for (const [botUserId, { document, chosen, started }] of entries) {
      if (document || chosen || started !== undefined) {
        settings[botUserId] = { ...(document ? { document } : {}), ...(chosen ? { chosen } : {}), ...(started !== undefined ? { started } : {}) }
      }
    }
    this.options.saveChat(chatId, { ...(agents ? { agents } : {}), ...(suggested ? { suggested } : {}), settings })
  }

  /** Something true of the agent in every chat. */
  private learn(botUserId: UserID, facts: SavedAgent) {
    const agent = this.agent(botUserId)
    if (facts.settingsRevision !== undefined && facts.settingsRevision < (agent.saved.settingsRevision ?? 0)) {
      // An older report of its settings; the rest of it stands.
      const { usual: _usual, settingsRevision: _revision, ...rest } = facts
      facts = rest
    }
    agent.saved = { ...agent.saved, ...facts }
    this.options.saveAgent(botUserId, agent.saved)
    this.agentChanged(botUserId)
  }

  private override(chatId: ChatID, botUserId: UserID, chosen: AgentOverride) {
    const entry = this.entry(chatId, botUserId)
    if (chosen.revision < (entry.chosen?.revision ?? 0)) return
    entry.chosen = chosen
    this.saveChat(chatId)
    this.options.onChange(chatId, botUserId)
  }

  private accept(chatId: ChatID, botUserId: UserID, entry: Entry, document: AgentDocument) {
    entry.document = document
    entry.askedAt = this.options.now()
    if (reportsUsage(document) && !this.agent(botUserId).saved.usage) this.learn(botUserId, { usage: true })
    this.saveChat(chatId)
  }

  // Requests

  /** Take an answer that comes on the connection it was asked on. Refused or lost: the next connection or opening asks again. */
  private ask<Value>(request: Promise<Value>, take: (value: Value) => void, lost: () => void = () => undefined) {
    const connection = this.connection
    request.then(
      (value) => {
        if (!this.stopped && connection === this.connection) take(value)
      },
      lost,
    )
  }

  private askAgent(chatId: ChatID, botUserId: UserID) {
    const agent = this.agent(botUserId)
    if (agent.asked === this.connection) return
    agent.asked = this.connection
    this.ask(this.options.requests.facts(botUserId), (facts) => {
      this.learn(botUserId, facts)
      const entry = this.chats.get(chatId)?.entries.get(botUserId)
      if (entry) this.askStarted(chatId, botUserId, entry)
    })
    this.ask(this.options.requests.catalog(chatId, botUserId), (catalog) => {
      if (catalog) this.learn(botUserId, { catalog })
    })
  }

  private askOverrides(chatId: ChatID) {
    const chat = this.chat(chatId)
    if (chat.askedOverrides === this.connection) return
    chat.askedOverrides = this.connection
    this.ask(this.options.requests.overrides(chatId), (overrides) => {
      for (const [botUserId, chosen] of overrides) this.override(chatId, botUserId, chosen)
    })
  }

  /** Only its owner chooses the folder of a thread's own agent, and may ask whether it has one. */
  private askStarted(chatId: ChatID, botUserId: UserID, entry: Entry) {
    if (entry.askedStarted === this.connection || entry.started === true) return
    if (this.agent(botUserId).saved.owner !== true || this.options.thread(chatId)?.botUserId !== botUserId) return
    entry.askedStarted = this.connection
    this.ask(this.options.requests.started(chatId, botUserId), (started) => {
      // A turn that ended meanwhile says so already.
      if (entry.started === true) return
      entry.started = started
      this.saveChat(chatId)
      this.options.onChange(chatId, botUserId)
    })
  }

  private askDocument(chatId: ChatID, botUserId: UserID, entry: Entry) {
    const asking = {}
    const { answered } = entry
    entry.asking = asking
    entry.asked = this.connection
    entry.askedAt = this.options.now()
    // `want` runs while the settings are read; this one is said by its answer.
    this.options.requests.document(chatId, botUserId).then(
      ({ document, problem }) => {
        if (this.stopped || entry.asking !== asking) return
        delete entry.asking
        if (document && answered === entry.answered) this.accept(chatId, botUserId, entry, document)
        if (problem) entry.problem = problem.message
        else delete entry.problem
        this.options.onChange(chatId, botUserId)
      },
      (error: unknown) => {
        if (this.stopped || entry.asking !== asking) return
        delete entry.asking
        delete entry.askedAt
        if (isRefusal(error)) entry.problem = "The agent’s settings couldn’t be loaded."
        this.options.onChange(chatId, botUserId)
      },
    )
    queueMicrotask(() => {
      if (entry.asking === asking) this.options.onChange(chatId, botUserId)
    })
  }

  private async sendItem(chatId: ChatID, botUserId: UserID, entry: Entry, itemId: string, value: boolean | string | undefined) {
    let resent = false
    let renewed = false
    for (;;) {
      if (!entry.document) throw new AgentRefusal("The agent’s settings aren’t here yet.")
      let reply
      try {
        reply = await this.options.requests.change(chatId, botUserId, itemId, value, entry.document.revision)
      } catch (error) {
        // A value set twice is set; a button pressed twice is two presses.
        if (this.stopped || resent || value === undefined || isRefusal(error)) throw error
        resent = true
        await new Promise((resolve) => setTimeout(resolve, RESEND_MS))
        continue
      }
      entry.answered += 1
      if (reply.document) this.accept(chatId, botUserId, entry, reply.document)
      if (!reply.problem) {
        delete entry.problem
        return reply.answer
      }
      if (reply.problem.kind === "stale" && reply.document && !renewed) {
        renewed = true
        continue
      }
      throw new AgentRefusal(reply.problem.message)
    }
  }
}

const ITEM = "item:"

/** The chat, or the space, whose people an update says are others now. */
type Members = { chatId?: ChatID; spaceId?: SpaceID; left?: UserID }

const whoseMembers = (update: Update["update"]): Members | undefined => {
  switch (update.oneofKind) {
    case "participantAdd":
      return { chatId: makeChatId(update.participantAdd.chatId) }
    case "participantDelete":
      return { chatId: makeChatId(update.participantDelete.chatId) }
    case "participantGroupAdd":
      return { chatId: makeChatId(update.participantGroupAdd.chatId) }
    case "participantGroupDelete":
      return { chatId: makeChatId(update.participantGroupDelete.chatId) }
    case "chatVisibility":
      return { chatId: makeChatId(update.chatVisibility.chatId) }
    case "chatInfo":
      return update.chatInfo.agentContext ? { chatId: makeChatId(update.chatInfo.chatId) } : undefined
    case "chatMoved":
      return update.chatMoved.chat ? { chatId: makeChatId(update.chatMoved.chat.id) } : undefined
    case "spaceMemberAdd": {
      const { member, user } = update.spaceMemberAdd
      return member && user?.bot ? { spaceId: makeSpaceId(member.spaceId) } : undefined
    }
    case "spaceMemberDelete":
      return { spaceId: makeSpaceId(update.spaceMemberDelete.spaceId), left: makeUserId(update.spaceMemberDelete.userId) }
    default:
      return undefined
  }
}

/** The server answered, and said no. */
const isRefusal = (error: unknown) => error instanceof TransactionFailure && error.kind === "rpc-error"
