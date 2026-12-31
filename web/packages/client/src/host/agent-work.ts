/**
 * What the agents of the chats on screen are doing, after the Mac's
 * `AgentWorkState.swift`. In memory only: nothing here touches the replica.
 *
 * A chat that is shown asks for its agent sessions (`GET_AGENT_SESSION_STATES`),
 * again on each connection and each time it is opened; between answers the
 * server's updates keep it current. An answer is the whole chat: an agent it
 * leaves out has no work there. One chat shows one session per agent.
 *
 * A report never replaces a later one of the same session, whatever order
 * they come in: the bridge numbers them (`revision`). An agent whose bridge
 * went offline shows no work, since nothing is there to stop; an agent that an
 * answer has at work is asked about (`GET_AGENT_RUNTIME`), since the server
 * keeps the state a bridge left when it went.
 */
import {
  AgentRunState,
  AgentRuntimeStatus,
  AgentWaitingReason,
  type AgentSession,
  type AgentSessionState,
  type Update,
} from "@inline-chat/protocol/core"
import type { AgentWork } from "@inline/core-protocol"
import {
  chatId as makeChatId,
  compareInlineIds,
  messageId as makeMessageId,
  userId as makeUserId,
  type ChatID,
  type UserID,
} from "@inline/ids"
import { chatOfPeer, type PeerContext } from "./peers"

export type AgentWorkOptions = PeerContext & {
  /** One chat's sessions, from the server. */
  ask: (chatId: ChatID) => Promise<readonly AgentSession[]>
  /** Whether an agent's bridge is offline, or undefined when nobody can say. */
  askOffline: (botUserId: UserID) => Promise<boolean | undefined>
  online: () => boolean
  onChange: (chatId: ChatID) => void
  /** An agent that was at work in a chat no longer is. */
  onEnd?: (chatId: ChatID, botUserId: UserID) => void
}

type Held = {
  chatId: ChatID
  botUserId: UserID
  sessionId: bigint
  parentChatId?: ChatID
  runState: AgentRunState
  revision: bigint
  updatedAt: bigint
  /** What it waits for, and for whom. */
  waits: Pick<AgentWork, "waitingFor" | "attention" | "detail">
  /** Order of arrival, to tell what came while an answer was on its way. */
  order: number
}

const SHOWN: Partial<Record<AgentRunState, AgentWork["state"]>> = {
  [AgentRunState.WORKING]: "working",
  [AgentRunState.WAITING]: "waiting",
  [AgentRunState.STOPPING]: "stopping",
}

const WAITING_FOR: Partial<Record<AgentWaitingReason, AgentWork["waitingFor"]>> = {
  [AgentWaitingReason.APPROVAL]: "approval",
  [AgentWaitingReason.QUESTION]: "answer",
  [AgentWaitingReason.DIALOG]: "answer",
  [AgentWaitingReason.LIMIT]: "limit",
  [AgentWaitingReason.SETUP]: "setup",
}

const waitsOf = ({ runState, waitingReason, attention, detail }: AgentSessionState): Held["waits"] => {
  if (runState !== AgentRunState.WAITING) return {}
  const waitingFor = WAITING_FOR[waitingReason]
  return {
    ...(waitingFor ? { waitingFor } : {}),
    ...(attention
      ? {
          attention: {
            userIds: attention.userIds.map((id) => makeUserId(id)),
            ...(attention.messageId ? { messageId: makeMessageId(attention.messageId) } : {}),
          },
        }
      : {}),
    ...(detail ? { detail } : {}),
  }
}

const keyOf = (chatId: ChatID, botUserId: UserID) => `${chatId}:${botUserId}`

/** Whether a report of a session says more than the one held: a higher revision, or the same one in the thread it moved to. */
const supersedes = (next: Held, held: Held) =>
  next.revision !== held.revision
    ? next.revision > held.revision
    : next.chatId === held.chatId || next.parentChatId === held.chatId

export class AgentWorkStore {
  private readonly held = new Map<string, Held>()
  private readonly offline = new Set<UserID>()
  /** Chats asked for on this connection, or waiting for one. */
  private readonly asked = new Set<ChatID>()
  /** Agents asked about on this connection, or heard of since. */
  private readonly heardOf = new Set<UserID>()
  /** Agents an update spoke of since they were asked about: it is newer than the answer. */
  private readonly told = new Set<UserID>()
  private order = 0
  private connection = 0
  private stopped = false

  constructor(private readonly options: AgentWorkOptions) {}

  /** The agents with work to stop in a chat, by bot. */
  work(chatId: ChatID): AgentWork[] {
    const list: AgentWork[] = []
    for (const entry of this.held.values()) {
      const state = SHOWN[entry.runState]
      if (entry.chatId !== chatId || !state || this.offline.has(entry.botUserId)) continue
      list.push({ botUserId: entry.botUserId, sessionId: entry.sessionId.toString(), state, ...entry.waits })
    }
    return list.sort((left, right) => compareInlineIds(left.botUserId, right.botUserId))
  }

  /** The chat is shown: ask for its sessions, once per connection. */
  want(chatId: ChatID) {
    if (this.stopped || this.asked.has(chatId)) return
    this.asked.add(chatId)
    // `reconnected` has it asked.
    if (!this.options.online()) return
    const since = this.order
    const connection = this.connection
    this.options.ask(chatId).then(
      (sessions) => {
        if (this.stopped || connection !== this.connection) return
        this.answered(chatId, sessions, since)
      },
      // Refused or lost: updates still come, and the next connection, opening or change asks again.
      () => {
        if (connection === this.connection) this.asked.delete(chatId)
      },
    )
  }

  /** It is opened again: the next `want` asks. */
  reopen(chatId: ChatID) {
    this.asked.delete(chatId)
  }

  /** A new connection: updates may have been missed, so every chat on screen asks again. */
  reconnected() {
    this.connection += 1
    const chats = [...this.asked]
    this.asked.clear()
    this.heardOf.clear()
    for (const chatId of chats) this.options.onChange(chatId)
  }

  /** Updates delivered by a push or a catch-up page. */
  observe(updates: readonly Update[]) {
    if (this.stopped) return
    for (const { update } of updates) {
      if (update.oneofKind === "agentSessionState") {
        const session = update.agentSessionState.agentSession
        const chatId = session && chatOfPeer(session.peerId, makeUserId(session.botUserId), this.options)
        if (chatId) this.report(session, chatId)
      } else if (update.oneofKind === "agentRuntime" && update.agentRuntime.runtime) {
        const { status } = update.agentRuntime.runtime
        const botUserId = makeUserId(update.agentRuntime.runtime.botUserId)
        this.heardOf.add(botUserId)
        this.told.add(botUserId)
        this.runtime(botUserId, status === AgentRuntimeStatus.OFFLINE)
      }
    }
  }

  stop() {
    this.stopped = true
    this.held.clear()
  }

  private answered(chatId: ChatID, sessions: readonly AgentSession[], since: number) {
    for (const session of sessions) {
      this.report(session, chatId)
      if (session.state && SHOWN[session.state.runState]) this.askRuntime(makeUserId(session.botUserId))
    }
    const named = new Set(sessions.map((session) => keyOf(chatId, makeUserId(session.botUserId))))
    for (const [key, entry] of this.held) {
      if (entry.chatId === chatId && !named.has(key) && entry.order <= since) this.drop(key, entry)
    }
  }

  private report(session: AgentSession, chatId: ChatID) {
    // Without a state the bridge has not reported yet.
    if (!session.state) return
    const next: Held = {
      chatId,
      botUserId: makeUserId(session.botUserId),
      sessionId: session.id,
      ...(session.parentChatId ? { parentChatId: makeChatId(session.parentChatId) } : {}),
      runState: session.state.runState,
      revision: session.state.revision,
      updatedAt: session.state.updatedAt,
      waits: waitsOf(session.state),
      order: this.order + 1,
    }
    const key = keyOf(chatId, next.botUserId)
    const entries = [...this.held].filter(([, entry]) => entry.sessionId === next.sessionId)
    if (entries.some(([, entry]) => !supersedes(next, entry))) return
    const shown = this.held.get(key)
    // Another session of the agent takes the place only of an older one.
    if (shown && shown.sessionId !== next.sessionId && shown.updatedAt > next.updatedAt) return
    this.order += 1
    // Work that moved is no longer in the chat it left.
    for (const [other, entry] of entries) if (other !== key) this.drop(other, entry)
    this.held.set(key, next)
    this.options.onChange(chatId)
    if (shown && SHOWN[shown.runState] && !SHOWN[next.runState]) this.options.onEnd?.(chatId, next.botUserId)
  }

  private askRuntime(botUserId: UserID) {
    if (this.heardOf.has(botUserId)) return
    this.heardOf.add(botUserId)
    this.told.delete(botUserId)
    const connection = this.connection
    this.options.askOffline(botUserId).then(
      (offline) => {
        if (this.stopped || connection !== this.connection || offline === undefined || this.told.has(botUserId)) return
        this.runtime(botUserId, offline)
      },
      () => undefined,
    )
  }

  private runtime(botUserId: UserID, offline: boolean) {
    if (this.offline.has(botUserId) === offline) return
    if (offline) this.offline.add(botUserId)
    else this.offline.delete(botUserId)
    for (const entry of this.held.values()) if (entry.botUserId === botUserId) this.options.onChange(entry.chatId)
  }

  private drop(key: string, entry: Held) {
    this.held.delete(key)
    this.options.onChange(entry.chatId)
  }
}
