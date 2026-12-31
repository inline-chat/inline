/**
 * Contract additions of 17 November (host-data): membership and settings
 * rows, media, attachments, compose activity and local message search.
 *
 * All additive and optional: older consumers ignore the new row kinds,
 * queries, resources and intents. Plain, structured-cloneable data; the one
 * object that is not a plain record is a `Blob` in a `MediaResource`, which
 * structured clone carries as a handle (see `MediaResource.blob`).
 */

import type { ChatID, MessageID, SpaceID, UserID } from "@inline/ids"
import type { UserRow } from "./index"

// ---------------------------------------------------------------------------
// Membership rows

export type MemberRole = "owner" | "admin" | "member"

/**
 * One member of a space or one direct participant of a chat. Its user row
 * travels with it in the same subscription.
 *
 * `id` is `memberRowId(...)`: `space:${spaceId}:${userId}` or
 * `chat:${chatId}:${userId}`, so a space membership and a chat grant of the
 * same user are different rows.
 */
export type MemberRow = {
  kind: "member"
  id: string
  userId: UserID
  /** Set for a space member. */
  spaceId?: SpaceID
  /** Set for a chat participant. */
  chatId?: ChatID
  /** Space members only. Absent when the server did not say. */
  role?: MemberRole
  /** Space members only: whether they see the space's public chats. */
  canAccessPublicChats?: boolean
  /** Seconds since the epoch: when they joined the space, or were added to the chat. */
  date?: number
}

export const memberRowId = (
  scope: { spaceId: SpaceID } | { chatId: ChatID },
  userId: UserID,
): string => ("spaceId" in scope ? `space:${scope.spaceId}:${userId}` : `chat:${scope.chatId}:${userId}`)

/** A user group of a space, for group mentions and group grants. */
export type UserGroupRow = {
  kind: "userGroup"
  id: string
  spaceId: SpaceID
  name: string
  description?: string
  memberCount: number
  userIds: UserID[]
  currentUserIsMember: boolean
}

/** A personal dialog folder. Order coordinates are fractional strings, like `DialogRow.order`. */
export type FolderRow = {
  kind: "folder"
  id: string
  title?: string
  emoji?: string
  order: string
  /** Present when pinned: its coordinate in the pinned lane. */
  pinnedOrder?: string
}

export type AccountNotificationMode = "all" | "none" | "mentions" | "importantOnly" | "onlyMentions"

/** A privacy rule, as plain data (`PrivacyRule`). */
export type PrivacyRuleValue = {
  audience: "everyone" | "nobody" | "unknown"
  /** User IDs that may see it although the audience is nobody. */
  alwaysShare?: UserID[]
  /** User IDs that may not see it although the audience is everyone. */
  neverShare?: UserID[]
}

/** The account's settings (`UserSettings`); groups the server never sent are absent. */
export type UserSettingsValue = {
  notifications?: {
    mode?: AccountNotificationMode
    silent?: boolean
    zenModeRequiresMention?: boolean
    zenModeUsesDefaultRules?: boolean
    zenModeCustomRules?: string
    disableDmNotifications?: boolean
    /** Notify when someone reacts to a message of the account. Absent: not known yet; the server's default is on. */
    reactions?: boolean
  }
  privacy?: {
    shareTimeZone?: boolean
    appearInGlobalSearch?: boolean
    timeZone?: PrivacyRuleValue
    focusStatus?: PrivacyRuleValue
    /** Voice messages the account sends are transcribed (absent: on). */
    transcribeVoiceMessages?: boolean
  }
  compose?: {
    replacePastedLinksWithTitles?: boolean
  }
  messageGestures?: {
    doubleTapAction?: string
    holdAction?: string
    swipeToReplyDirection?: string
  }
}

/** The one settings row (`id` is always `"account"`). */
export type SettingsRow = { kind: "settings"; id: "account" } & UserSettingsValue

/**
 * A change to the account's settings: each group present is merged into the
 * stored one field by field. Privacy rules are not settable here yet.
 */
export type UserSettingsPatch = {
  notifications?: NonNullable<UserSettingsValue["notifications"]>
  privacy?: Pick<NonNullable<UserSettingsValue["privacy"]>, "shareTimeZone" | "appearInGlobalSearch" | "transcribeVoiceMessages">
  compose?: NonNullable<UserSettingsValue["compose"]>
  messageGestures?: NonNullable<UserSettingsValue["messageGestures"]>
}

// ---------------------------------------------------------------------------
// Rosters

/**
 * State of a member list (`chatParticipants`, `spaceMembers`, `userGroups`).
 * - `complete`: the device holds the whole list as of the last server
 *   snapshot, kept live since (groups are not). False: it may be partial.
 * - `loading`: a fetch from the server is in flight.
 * - `failed`: the last fetch failed; the list is what the device has.
 */
export type RosterResource = {
  kind: "roster"
  complete: boolean
  loading: boolean
  failed?: boolean
}

// ---------------------------------------------------------------------------
// Media

/**
 * Which bytes a `media` subscription is about.
 *
 * - `message`: the media of a message on the device. `size` is a photo size
 *   type (`b`, `c`, `d`, `f`, ...: `chat-ui` `photoVariantFor`); absent, the
 *   photo's largest size, or the whole file for a video, document or voice.
 *   With `thumbnail`, `size` names a size of a video's or document's
 *   thumbnail photo instead. With `photoFile`, the photo is not the message's
 *   own media but one in its blocks or link previews, named by the file ID of
 *   the size asked for.
 * - `attachment`: a file attached on this device (`attachFile`): its staged
 *   bytes, and its upload's progress.
 */
export type MediaRef =
  | { kind: "message"; chatId: ChatID; messageId: MessageID; size?: string; thumbnail?: boolean; photoFile?: string }
  | { kind: "attachment"; attachmentId: AttachmentId }

export type MediaState =
  /** Nothing is cached and nothing is fetching (not wanted yet, offline, or over the auto-download limit). */
  | "absent"
  | "queued"
  | "downloading"
  | "ready"
  | "failed"

/**
 * One media subscription's state. When `ready`, `blob` holds the bytes.
 *
 * `blob` is a handle, not a copy: structured clone shares a `Blob`'s bytes
 * between the core's worker and the UI thread without copying them. The UI:
 * - makes one object URL per blob it shows (`URL.createObjectURL`) and
 *   revokes it when the view stops showing it, or when a later resource
 *   carries a different blob;
 * - may rely on the blob only while it holds the subscription: the core pins
 *   the cached file while any subscription needs it, and may evict it (which
 *   invalidates the handle) after the last one is gone. An image already
 *   decoded keeps painting; re-decoding needs a subscription.
 */
export type MediaResource = {
  kind: "media"
  state: MediaState
  /** While downloading. */
  receivedBytes?: number
  totalBytes?: number
  blob?: Blob
  mimeType?: string
  /** Bytes of the ready file; changes when the cached file changed. */
  size?: number
  /** For a `stream` subscription: a signed link that is good for a while. Not a file of the device's. */
  url?: string
  /** Why it failed, for the UI to word ("network", "expired", "notFound", ...). */
  failure?: string
  /** For an attachment: what it is and how its upload is going. */
  attachment?: AttachmentInfo
  upload?: UploadProgress
}

/** The largest `attachFile.preview` the core keeps; a larger one is ignored. */
export const ATTACHMENT_PREVIEW_MAX_BYTES = 16 * 1024

/** The largest video poster `attachFile.thumbnail` takes. */
export const ATTACHMENT_THUMBNAIL_MAX_BYTES = 1_000_000

/** An ID for a file attached on this device, chosen by the UI (`newAttachmentId`). */
export type AttachmentId = string

export type AttachmentKind = "photo" | "video" | "document" | "voice"

/**
 * What the core knows about an attachment, enough to build its optimistic
 * row (`optimisticMediaRow`): its kind, name, type, size, dimensions and a
 * tiny JPEG preview for the first frame.
 */
export type AttachmentInfo = {
  kind: AttachmentKind
  fileName: string
  mimeType: string
  /** Bytes that will be uploaded (after photo compression). */
  size: number
  width?: number
  height?: number
  /** Seconds, for video and voice. */
  duration?: number
  /** A voice message's waveform, samples 0 to 255. */
  waveform?: Uint8Array
  /** A tiny JPEG (a few hundred bytes) for a photo or video's first frame. */
  preview?: Uint8Array
  /** Whether some part of a photo is see-through, by the server's rule. */
  transparent?: boolean
}

export type UploadProgress = {
  state: "staged" | "uploading" | "processing" | "complete" | "failed" | "canceled"
  sentBytes: number
  totalBytes: number
  /** Failed but a `retrySend` may succeed. */
  retryable?: boolean
}

/** A message being sent from this device with an attachment (`MessageRow.upload`). */
export type MessageUpload = {
  attachmentId: AttachmentId
  attachment: AttachmentInfo
}

// ---------------------------------------------------------------------------
// Compose activity (ephemeral: never stored)

export type ComposeActionKind =
  | "typing"
  | "uploadingPhoto"
  | "uploadingDocument"
  | "uploadingVideo"
  | "recordingVoice"
  | "working"

export type ComposeActivity = {
  chatId: ChatID
  userId: UserID
  action: ComposeActionKind
}

/**
 * Who is composing, for a `composeActions` subscription: one chat, or every
 * chat. Live only: lost on reconnect and never written to the replica.
 * Each entry expires `COMPOSE_ACTION_RULE.expireMs` after its last refresh.
 */
export type ComposeResource = {
  kind: "compose"
  activities: ComposeActivity[]
}

/** An agent's current turn in a chat: `waiting` waits for a person, `stopping` was told to stop. */
export type AgentWork = {
  botUserId: UserID
  /** Its session, for `stopAgent`. */
  sessionId: string
  state: "working" | "waiting" | "stopping"
  /** What it waits for. */
  waitingFor?: "approval" | "answer" | "limit" | "setup"
  /** Whom it waits for, and the message to answer; nobody in particular when empty. */
  attention?: { userIds: UserID[]; messageId?: MessageID }
  /** A few words of its own, such as "Limit resets 3:00 PM". */
  detail?: string
}

/** The agents at work in one chat, for an `agentWork` subscription. */
export type AgentWorkResource = {
  kind: "agentWork"
  work: AgentWork[]
}

/** How an agent presents its work: every step, or only what it has to say. */
export type AgentOutputMode = "detailed" | "friendly"

/** The agent a thread was made for, with what was chosen for it there. What is left out follows the agent's defaults. */
export type ThreadAgent = {
  botUserId: UserID
  /** One of the bot's own agents, when it has several. */
  agentId?: string
  projectId?: string
  modelId?: string
  reasoningId?: string
}

/** One choice of an agent's setting. */
export type AgentOption = {
  id: string
  label: string
  description?: string
  disabled?: boolean
}

/** A model, with the reasoning levels it takes (every one when it names none). */
export type AgentModelOption = AgentOption & { reasoningIds?: string[]; defaultReasoningId?: string }

/** What an agent can be set to, as its software published it. The defaults apply where nothing is chosen. */
export type AgentCatalog = {
  projects?: AgentOption[]
  defaultProjectId?: string
  models?: AgentModelOption[]
  defaultModelId?: string
  reasoning?: AgentOption[]
}

export type AgentSettingControl =
  | { kind: "toggle"; value: boolean }
  | { kind: "select"; value: string; options: AgentOption[] }
  | { kind: "info"; text: string; tone?: "success" | "warning" | "error" }
  /** `opensUrl`: pressing it opens a page outside Inline. */
  | { kind: "button"; opensUrl?: boolean }
  /** A folder on the agent's machine, `host`. */
  | { kind: "folder"; value: string; host: string; options: AgentOption[] }

export type AgentSettingItem = {
  /** Named by the agent's software; the bridge's own are in `AGENT_SETTING`. */
  id: string
  label?: string
  description?: string
  disabled?: boolean
  disabledReason?: string
  control: AgentSettingControl
}

export type AgentSettingsSection = {
  id: string
  title?: string
  description?: string
  items: AgentSettingItem[]
}

/** The settings Inline's bridge publishes for a chat (`cli/src/bridge/v2/settings.rs`). */
export const AGENT_SETTING = {
  model: "agent.model",
  reasoning: "agent.reasoning",
  permissions: "agent.permissions",
  folder: "workspace.folder",
  project: "workspace.project",
  usage: "account.usage",
  /** `account.usage.window:<minutes>:<used %>:<resets at>:<index>` */
  usageWindow: "account.usage.window",
  /** `session.context:<used tokens>:<window>` */
  context: "session.context",
  compact: "session.compact",
} as const

/** The value of a select that means "the agent's own default". */
export const AGENT_DEFAULT_VALUE = "__inline_provider_default__"

/** One agent's settings in one chat, for an `agentSettings` subscription. What was last known shows until the agent answers. */
export type AgentSettingsResource = {
  kind: "agentSettings"
  /** The settings the agent keeps for this chat. Undefined when it published none, or none is known yet. */
  sections?: AgentSettingsSection[]
  catalog?: AgentCatalog
  /** The thread's own agent, with a change that is on its way. */
  thread?: ThreadAgent
  /** The items with a change on its way; `sections` has the new value already. */
  pending: string[]
  /** The agent is asked. */
  loading: boolean
  /** Why the agent's settings could not be had, for a person to read. */
  problem?: string
  output: {
    /** This chat's own choice; undefined follows the default. */
    chosen?: AgentOutputMode
    /** The agent's default for every chat; undefined until it is known. */
    usual?: AgentOutputMode
    /** The agent takes this setting. */
    offered: boolean
  }
  /** The viewer owns the agent: only they change what a thread runs with. */
  owner: boolean
  /** The viewer may change the agent's output here and in general. */
  manages: boolean
  /** It says how much of its limits and its context is used, or did before. */
  reportsUsage: boolean
  /** The thread's folder can still be chosen: the agent has not started there. */
  folderOpen: boolean
  /** An older bridge: its defaults are chosen by name, since a cleared choice does not go back to them. */
  defaultsByName: boolean
}

/** The bots of one chat that can be set up there, for a `chatAgents` subscription. */
export type ChatAgentsResource = {
  kind: "chatAgents"
  agents: ChatAgent[]
  /** The one to show first. */
  suggested?: UserID
}

export type ChatAgent = { botUserId: UserID; /** It publishes settings for a chat. */ settings: boolean; /** It takes the output setting. */ output: boolean }

/** One person's emoji on one message. */
export type NewReaction = {
  chatId: ChatID
  messageId: MessageID
  userId: UserID
  emoji: string
}

/** Reactions to the user's messages, oldest first, for a `newReactions` subscription. */
export type NewReactionsResource = {
  kind: "newReactions"
  reactions: NewReaction[]
}

/** A bot's suggestion for this user's next message in one chat, for a `composeSuggestion` subscription. */
export type ComposeSuggestionResource = {
  kind: "composeSuggestion"
  text?: string
}

/** A file that waits in a composer. */
export type WaitingFile = {
  id: AttachmentId
  chatId: ChatID
  /** Its place among the files there, lowest first. */
  position: number
  info: AttachmentInfo
}

/** The files waiting in every composer of the account, for a `waitingFiles` subscription, in their order. */
export type WaitingFilesResource = {
  kind: "waitingFiles"
  files: WaitingFile[]
}

/** The Mac's rules (`ComposeActions.swift`). */
export const COMPOSE_ACTION_RULE = {
  /** A continuing action is sent again this often. */
  refreshMs: 3_000,
  /** An action not refreshed for this long is over. */
  expireMs: 6_000,
} as const

// ---------------------------------------------------------------------------
// Local message search (requests carried as subscriptions)

/** `[start, end)` in UTF-16 units. */
export type SearchRange = readonly [start: number, end: number]

export type SearchMessagesRequest = {
  query: string
  spaceId?: SpaceID
  /** Default 20, at most 100. */
  limit?: number
  /** Default true. */
  includeArchived?: boolean
  sort?: "newest" | "relevance"
  cursor?: string
}

/** Quick Search's `MessageHit` (`view/src/quick-search/sources.ts`). */
export type SearchMessageHit = {
  chatId: ChatID
  messageId: MessageID
  /** The chat's title as the sidebar shows it. */
  chatTitle: string
  peerUserId?: UserID
  spaceId?: SpaceID
  fromId?: UserID
  /** Who wrote it: "You" for the account. Absent in a direct chat, whose title says it, and for someone who is not on this device. */
  senderName?: string
  date: number
  snippet: string
  snippetRanges?: SearchRange[]
}

export type FindInChatRequestValue = {
  chatId: ChatID
  query: string
  cursor?: string
  direction?: "older" | "newer"
  /** Default 100, at most 100. */
  limit?: number
}

export type FindInChatHit = {
  messageId: MessageID
  fromId: UserID
  date: number
  out: boolean
  text: string
  ranges: SearchRange[]
  cursor: string
}

export type CountMessagesRequest = { query: string; chatId?: ChatID }

/**
 * The answer to a search subscription. It is replaced when the request is
 * (subscribe the same `sub` again with the new request), and a request that
 * was replaced or unsubscribed never delivers a result.
 *
 * - `pending`: running.
 * - `done`: `result` holds the answer.
 * - `failed`: storage failed, the cursor was not one the core gave out, or
 *   this core has no index (in-memory storage): `reason` says which.
 */
export type SearchResource =
  | { kind: "search"; status: "pending" }
  | { kind: "search"; status: "failed"; reason: "unavailable" | "invalid" | "storage" }
  | {
      kind: "search"
      status: "done"
      result:
        | {
            kind: "messages"
            hits: SearchMessageHit[]
            nextCursor?: string
            indexComplete: boolean
            truncated: boolean
          }
        | {
            kind: "findInChat"
            hits: FindInChatHit[]
            hasOlder: boolean
            hasNewer: boolean
            olderCursor?: string
            newerCursor?: string
            indexComplete: boolean
            truncated: boolean
          }
        | { kind: "count"; count: number; capped: boolean; indexComplete: boolean }
    }

/** The search index state on the `core` resource. */
export type SearchIndexState =
  | { state: "building"; indexed: number; total: number }
  | { state: "ready" }
  | { state: "failed" }

// ---------------------------------------------------------------------------
// Contract additions of 17 November (contract-2): shared media of a chat and
// server search. All additive and optional.

/**
 * What a `chatMedia` subscription lists (the Mac's Chat Info tabs and the
 * server's `SearchMessagesFilter`):
 * - `photosVideos`: photos and videos (stickers included, as the server does);
 * - `photos`, `videos`: one of the two;
 * - `files`: documents;
 * - `voice`: voice messages;
 * - `links`: messages with a link (a URL entity, a text link or a link preview).
 */
export type ChatMediaFilter = "photosVideos" | "photos" | "videos" | "files" | "voice" | "links"

/**
 * State of a `chatMedia` list.
 * - `loading`: a server page is being fetched.
 * - `hasMore`: the server may have older items; `ensure older` fetches the
 *   next page. False after a short page; true and unchanged while offline.
 * - `failed`: the last server page failed; the list is what the device has.
 * - `fetched`: at least one server page arrived in this subscription, so the
 *   newest items are known. False: the list is the device's only.
 */
export type ChatMediaResource = {
  kind: "chatMedia"
  loading: boolean
  hasMore: boolean
  fetched: boolean
  failed?: boolean
}

/**
 * State of a `relatedThreads` list. The fields mean what they do for
 * `chatMedia`; until `fetched` an empty list says nothing.
 */
export type RelatedThreadsResource = {
  kind: "relatedThreads"
  loading: boolean
  hasMore: boolean
  fetched: boolean
  failed?: boolean
}

/** A server search in one chat (`SEARCH_MESSAGES`). */
export type ServerMessageSearchRequest = {
  chatId: ChatID
  /** Words, all required (the server ANDs them). At least one letter or digit. */
  query: string
  /** Older than this message (the previous page's `nextOffsetId`). */
  offsetId?: MessageID
  /** Default 50, at most 100. */
  limit?: number
  /** The exact number of matches instead of a page. */
  countOnly?: boolean
}

/** A server people search (`SEARCH_USERS`). */
export type UserSearchRequest = {
  /** At least two characters; a leading `@` is ignored. */
  query: string
  /** Default 20, at most 20. */
  limit?: number
}

/** Server search over all chats, archived ones too. */
export type AllMessagesSearchRequest = {
  /** Trimmed by the core. */
  query: string
}

/** One server hit: `FindInChatHit` without a local cursor. `ranges` are computed by the core on the text. */
export type ServerMessageHit = Omit<FindInChatHit, "cursor">

/**
 * The answer to a `searchServerMessages`, `searchUsers` or
 * `searchAllMessages` subscription, with the same request rules as `SearchResource`: replaced when the request is,
 * and a replaced or released request never delivers.
 *
 * Results are not rows: they are not written to the replica (a hit can be
 * opened with a `chatWindow` around its message ID; people found here may
 * not be on the device). `users` are plain `UserRow` values carried in the
 * resource, not entries of the view store.
 *
 * - `failed`: `offline` (needs a connection; nothing was sent), `invalid`
 *   (malformed request), `server` (the server refused or failed), `unavailable`
 *   (the core is not running).
 */
export type RemoteSearchResource =
  | { kind: "remoteSearch"; status: "pending" }
  | { kind: "remoteSearch"; status: "failed"; reason: "offline" | "invalid" | "server" | "unavailable" }
  | {
      kind: "remoteSearch"
      status: "done"
      result:
        | {
            kind: "messages"
            chatId: ChatID
            hits: ServerMessageHit[]
            /** Pass as `offsetId` for the next page; absent on the last page. */
            nextOffsetId?: MessageID
          }
        | { kind: "count"; chatId: ChatID; count: number }
        | { kind: "users"; users: UserRow[] }
        /** Newest first. A chat that is not on this device is named by the server, or "Chat" when that takes too long. */
        | { kind: "allMessages"; hits: SearchMessageHit[] }
    }
