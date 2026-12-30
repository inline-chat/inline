import { isDemoPersistedAgentSettings, type DemoPersistedAgentSettings } from "./demo-agent-settings"
import { isDemoPersistedAccount, type DemoPersistedAccount } from "./demo-account-calls"
import type { DemoPersistedFolder } from "./demo-folder-calls"
import { isDemoPersistedSpaces, type DemoPersistedSpaces } from "./demo-space-calls"
import type { DemoUnreadActivity } from "./demo-thread-calls"

/** What the simulated server keeps across reloads, and how it is checked when it is read back. */

/** Sequences and IDs skipped after a restore, so nothing is reused. */
export const DEMO_RESTORE_MARGIN = 10_000

/** 2026-11-01, the zero of `unknownPastMargin`. */
const UNKNOWN_PAST_EPOCH = 1_761_955_200

/**
 * The margin when an earlier session may have run without saving anything:
 * one million, plus 20 a second since 2026-11-01, so two such sessions a
 * minute apart differ by 1,200. It stays a 32-bit sequence until 2030.
 */
export const unknownPastMargin = (nowSeconds: number) =>
  1_000_000 + Math.max(0, nowSeconds - UNKNOWN_PAST_EPOCH) * 20

export type DemoPersistedMessage = {
  id: string
  fromId: string
  text: string
  date: number
  editDate?: number
  replyToMsgId?: string
  randomId?: string
  reactions?: Array<{ userId: string; emoji: string; date: number }>
  acks?: Array<{ userId: string; revision: number; cleared: boolean }>
  extras?: unknown
}

/** Dialog fields the account changed (pin, archive, open, order, unread mark, modes). */
export type DemoDialogOverrides = {
  pinned?: boolean
  pinnedOrder?: string | null
  archived?: boolean
  open?: boolean
  order?: string | null
  unreadMark?: boolean
  followMode?: number | null
  /** Off the chat lists, where only its message leads to it: a reply thread until it is asked for. */
  hidden?: boolean
  notificationMode?: number | null
  /** The sidebar folder it is in. */
  folderId?: string | null
  /** Its messages are shown translated. */
  translation?: boolean
}

export type DemoChatInfo = { readonly title?: string; readonly emoji?: string; readonly autoDeletePeriod?: number }

/** A thread the account made here: what its plan is made from again after a reload. */
export type DemoMadeThread = {
  title: string
  spaceId?: string
  isPublic?: boolean
  participants: string[]
  /** A direct message: who it is with. */
  peerUserId?: string
  /** The message it answers: chat ID, message ID. */
  parent?: [string, string]
  date: number
}

export type DemoPersistedChat = {
  id: string
  made?: DemoMadeThread
  seq: number
  nextId: string
  readMaxId: string
  messages: DemoPersistedMessage[]
  deleted: string[]
  dialog?: DemoDialogOverrides
  /** Pinned message IDs, latest first. */
  pins?: string[]
  /** The title and emoji someone gave it. */
  info?: DemoChatInfo
  /** Participants added (user ID, date) and removed. */
  added?: Array<[string, number]>
  removed?: string[]
  /** Where it is and who sees it, once that changed. `orphan`: the message it answered is gone. */
  place?: { spaceId: string | null; isPublic?: boolean; participants: string[]; orphan?: boolean }
  /** Mentions of the account and reactions to its messages it has not seen. */
  activity?: DemoUnreadActivity
}

/** What the simulated server keeps across reloads (in OPFS, in the browser). */
export type DemoPersistedState = {
  version: 2
  seed: number
  scale: string
  /** Seconds; seeded dates are derived from it, so they do not move. */
  anchor: number
  userSeq: number
  /** How far `assumeUnknownPast` moved every chat, if it did: chats without a record of their own restart there too. */
  pastMargin?: number
  chats: DemoPersistedChat[]
  /** Chats that were deleted. */
  dropped?: string[]
  account?: DemoPersistedAccount
  spaces?: DemoPersistedSpaces
  /** All of the account's folders, once one changed. */
  folders?: DemoPersistedFolder[]
  /** The settings of the account's agent, once somebody asked for them. */
  agentSettings?: DemoPersistedAgentSettings
  /** The threads made for it, whose preset changed: chat ID and `AgentThreadContext` as protobuf JSON. */
  agentThreads?: [string, unknown][]
  /** `UserSettings` as protobuf JSON, once the account changed them. */
  userSettings?: unknown
}

const isId = (value: unknown) => typeof value === "string" && /^\d+$/.test(value)

/** Validate a parsed persisted state; anything else (an older version, too) is ignored. */
export const isDemoPersistedState = (value: unknown): value is DemoPersistedState => {
  if (value == null || typeof value !== "object") return false
  const state = value as Partial<DemoPersistedState>
  return (
    state.version === 2 &&
    typeof state.seed === "number" &&
    typeof state.scale === "string" &&
    typeof state.anchor === "number" &&
    typeof state.userSeq === "number" &&
    (state.pastMargin == null || typeof state.pastMargin === "number") &&
    (state.dropped == null || (Array.isArray(state.dropped) && state.dropped.every(isId))) &&
    (state.account == null || isDemoPersistedAccount(state.account)) &&
    (state.spaces == null || isDemoPersistedSpaces(state.spaces)) &&
    (state.folders == null || (Array.isArray(state.folders) && state.folders.every((folder) => isId(folder?.id) && typeof folder.order === "string"))) &&
    (state.agentSettings == null || isDemoPersistedAgentSettings(state.agentSettings)) &&
    (state.agentThreads == null || (Array.isArray(state.agentThreads) && state.agentThreads.every((entry) => Array.isArray(entry) && isId(entry[0])))) &&
    Array.isArray(state.chats) &&
    state.chats.every(
      (chat) =>
        chat != null &&
        isId(chat.id) &&
        typeof chat.seq === "number" &&
        isId(chat.nextId) &&
        isId(chat.readMaxId) &&
        (chat.made == null || (typeof chat.made === "object" && (chat.made.peerUserId == null || isId(chat.made.peerUserId)) && Array.isArray(chat.made.participants) && chat.made.participants.every(isId))) &&
        Array.isArray(chat.deleted) &&
        chat.deleted.every(isId) &&
        (chat.dialog == null || typeof chat.dialog === "object") &&
        (chat.pins == null || (Array.isArray(chat.pins) && chat.pins.every(isId))) &&
        (chat.added == null ||
          (Array.isArray(chat.added) &&
            chat.added.every((entry) => Array.isArray(entry) && isId(entry[0]) && typeof entry[1] === "number"))) &&
        (chat.removed == null || (Array.isArray(chat.removed) && chat.removed.every(isId))) &&
        (chat.place == null ||
          ((chat.place.spaceId === null || isId(chat.place.spaceId)) && Array.isArray(chat.place.participants) && chat.place.participants.every(isId))) &&
        (chat.activity == null || [chat.activity.mentions, chat.activity.reactions].every((ids) => Array.isArray(ids) && ids.every(isId))) &&
        Array.isArray(chat.messages) &&
        chat.messages.every(
          (message) =>
            message != null &&
            isId(message.id) &&
            isId(message.fromId) &&
            typeof message.text === "string" &&
            typeof message.date === "number" &&
            (message.replyToMsgId == null || isId(message.replyToMsgId)) &&
            (message.randomId == null || isId(message.randomId)) &&
            (message.reactions == null ||
              (Array.isArray(message.reactions) &&
                message.reactions.every(
                  (reaction) => isId(reaction.userId) && typeof reaction.emoji === "string" && typeof reaction.date === "number",
                ))),
        ),
    )
  )
}
