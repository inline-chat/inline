/**
 * The contract between a UI context and the account core.
 *
 * Everything here is plain, structured-cloneable data plus a few pure helpers.
 * Both sides import this package; neither imports the other.
 */

import type { ChatID, DialogID, InlineID, MessageID, SpaceID, UserID } from "@inline/ids"
import type {
  ContentBlock,
  ForwardHeader,
  MediaContent,
  MessageActionRows,
  MessageAttachmentContent,
  RepliesSummary,
  ServiceContent,
  ViaInfo,
} from "./content"

import type {
  AgentOutputMode,
  AgentSettingsResource,
  AgentWorkResource,
  ChatAgentsResource,
  AttachmentId,
  AttachmentInfo,
  ChatMediaFilter,
  ChatMediaResource,
  ComposeActionKind,
  ComposeResource,
  ComposeSuggestionResource,
  WaitingFilesResource,
  NewReactionsResource,
  CountMessagesRequest,
  FindInChatRequestValue,
  FolderRow,
  MediaRef,
  MediaResource,
  MemberRow,
  MessageUpload,
  RelatedThreadsResource,
  RemoteSearchResource,
  RosterResource,
  SearchIndexState,
  SearchMessagesRequest,
  SearchResource,
  ServerMessageSearchRequest,
  UserSearchRequest,
  AllMessagesSearchRequest,
  SettingsRow,
  UserGroupRow,
  ThreadAgent,
  UserSettingsPatch,
} from "./data"
import type { UnseenDraft } from "./unseen-draft"

export * from "./content"
export * from "./data"
export * from "./unseen-draft"

// ---------------------------------------------------------------------------
// Identity

/** Monotonic revision of the state a UI context has been sent. */
export type Revision = number
/** Subscription ID, chosen by the UI context, unique within that context. */
export type SubId = number
/** Intent transaction ID, chosen by the UI. Stable across retries. */
export type TxId = string

export type RowKind =
  | "user"
  | "chat"
  | "dialog"
  | "space"
  | "message"
  | "draft"
  | "member"
  | "userGroup"
  | "folder"
  | "settings"

/**
 * Stable identity of a message row for the lifetime of a session.
 *
 * A received message is `${chatId}:${messageId}`. A message sent from this
 * device is `${chatId}:r${clientKey}` and keeps that ID after the server
 * assigns a message ID, so the row never changes identity in the UI.
 */
export type MessageRowId = string

export const sentMessageRowId = (chatId: ChatID, clientKey: string): MessageRowId =>
  `${chatId}:r${clientKey}`

export const receivedMessageRowId = (chatId: ChatID, messageId: MessageID): MessageRowId =>
  `${chatId}:${messageId}`

/** Key of a row in the view store: kind plus ID. */
export type RowKey = `${RowKind}:${string}`

export const rowKey = (kind: RowKind, id: string): RowKey => `${kind}:${id}`

// ---------------------------------------------------------------------------
// Rows: view-shaped, immutable snapshots

export type UserRow = {
  kind: "user"
  id: UserID
  firstName?: string
  lastName?: string
  username?: string
  /** Used for the display-name fallback when a user has no name. */
  email?: string
  bot?: boolean
  /** What they say about themselves. */
  bio?: string
  photoUrl?: string
  /** Some part of the photo is see-through; unset when the server hasn't checked. */
  photoTransparent?: boolean
  /** IANA time zone, when the user shares it. */
  timeZone?: string
  /**
   * A bot the viewer may not message: it was deleted, or its owner has not
   * shared it. Absent also while nobody knows. Asked for while the bot's
   * direct chat is shown (`chat`), whose rows then have the owner's too.
   */
  noAccess?: { ownerUserId?: UserID; deleted?: true }
}

export type SpaceRow = {
  kind: "space"
  id: SpaceID
  name: string
  isPublic?: boolean
  /** The space's public handle. */
  handle?: string
  /** The account created the space. */
  creator?: boolean
  /** Signed and expiring; see `PhotoSizeInfo`. */
  photoUrl?: string
}

export type ChatRow = {
  kind: "chat"
  id: ChatID
  title?: string
  emoji?: string
  spaceId?: SpaceID
  isPublic?: boolean
  /** Set for a direct message chat. */
  peerUserId?: UserID
  parentChatId?: ChatID
  parentMessageId?: MessageID
  lastMessageId?: MessageID
  /**
   * Row ID of the chat's last message, which a send from this device keeps
   * by client key (`lastMessageId` cannot name it before the server assigns
   * one). The `sidebar` query carries that message row when it is on the
   * device.
   */
  lastMessageRowId?: MessageRowId
  /** Seconds since the epoch of the last activity. */
  lastActivityDate?: number
  /** The user who created the chat. */
  createdBy?: UserID
  /** The agent the thread was made for. */
  agent?: ThreadAgent
  /** A thread's number in its space (or among its creator's home threads): `#12` links it. */
  number?: number
  /** Messages pinned for everyone, as the server orders them (the newest pin first). */
  pinnedMessageIds?: MessageID[]
  /** Seconds after which its messages are deleted for everyone. Absent: they are kept. */
  autoDeletePeriod?: number
  /**
   * The ID of this chat's dialog (`rowKey("dialog", dialogId)`), so a chat
   * maps to its dialog without a second index. Set on every chat row; the
   * dialog row itself is on the device only when the account has one (the
   * `chat` query carries it then).
   */
  dialogId?: DialogID
}

export type DialogRow = {
  kind: "dialog"
  id: DialogID
  chatId: ChatID
  peerUserId?: UserID
  spaceId?: SpaceID
  pinned: boolean
  archived: boolean
  open: boolean
  /** Fractional index strings; see the sidebar ordering rules. */
  order?: string
  pinnedOrder?: string
  unreadCount: number
  unreadMark: boolean
  readMaxId?: MessageID
  /**
   * The user's follow choice for a thread. Absent: the default relevance
   * mode (mentions and replies surface it). A followed thread's unread is
   * prominent.
   */
  followMode?: "following" | "unfollowed"
  /** The chat's own notification setting. Absent: it follows the account's. */
  notificationMode?: "all" | "mentions" | "none"
  /** Unseen mentions of the user, and unseen reactions to their messages, as the server counts them. Absent: not known. */
  unreadMentionsCount?: number
  unreadReactionsCount?: number
  /** The user's dialog folder; absent shows the dialog unfiled. */
  folderId?: string
  /** The account translates this chat's messages (`setDialogTranslation`). */
  translationEnabled?: boolean
}

export type EntityType =
  | "mention"
  | "url"
  | "textUrl"
  | "email"
  | "bold"
  | "italic"
  | "usernameMention"
  | "code"
  | "pre"
  | "phoneNumber"
  | "thread"
  | "threadTitle"
  | "botCommand"
  | "groupMention"
  | "underline"
  | "strikethrough"
  | "highlight"
  | "math"
  | "blockquote"

/** Offsets and lengths are UTF-16 code units into the message text. */
export type Entity = {
  type: EntityType
  offset: number
  length: number
  userId?: UserID
  url?: string
  language?: string
  chatId?: ChatID
  /** Group mention: the user group. */
  groupId?: string
  /** Thread title: the space the thread lives in, and its title. */
  spaceId?: SpaceID
  title?: string
  /** Bot command: the bot it addresses. */
  botUserId?: UserID
  /** Mention of an agent: the agent. */
  agentId?: string
  /** Math: true for a display (block) formula, false or absent for inline. */
  display?: boolean
}

/**
 * - `sending`: accepted locally, not yet acknowledged by the server.
 * - `sent`: acknowledged.
 * - `failed`: the server rejected it.
 * - `uncertain`: the request was in flight when the connection was lost and
 *   the outcome is not known yet. Never shown as failed or as delivered.
 */
export type MessageState = "sending" | "sent" | "failed" | "uncertain"

export type ReactionSummary = {
  emoji: string
  count: number
  mine: boolean
  /** Who reacted, first to last. Their user rows come with the message's. */
  userIds?: readonly UserID[]
  /** When each of them did (seconds). A reaction the server has not confirmed has no date. */
  dates?: Readonly<Record<UserID, number>>
}

/** Acks of a message: not reactions, not a read receipt. One each, given and taken back by the person alone. */
export type AckSummary = {
  mine: boolean
  /** In the order of their IDs, on every device. Their user rows come with the message's. */
  userIds: readonly UserID[]
}

export type MessageRow = {
  kind: "message"
  id: MessageRowId
  chatId: ChatID
  /** Absent until the server assigns one. */
  messageId?: MessageID
  /** Present for messages sent from this device. */
  clientKey?: string
  fromId: UserID
  out: boolean
  /** Seconds since the epoch. */
  date: number
  text: string
  entities?: Entity[]
  replyToMessageId?: MessageID
  editDate?: number
  /** The text is an edit made here that waits for the connection. */
  editWaiting?: true
  state: MessageState
  reactions?: ReactionSummary[]
  /** Who has said "I've got this". Absent when nobody has. */
  acks?: AckSummary
  /**
   * True when the message carries something this build does not represent
   * on the row: a media, attachment, service or button kind it does not
   * know, or a part that could not be read. Unknown block kinds are not
   * counted: they are on `blocks` as `{ kind: "unknown" }` and fall back to
   * the text they cover.
   */
  hasUnsupportedContent?: boolean
  /** The server marked the message as mentioning the user (directly or through a group). */
  mentioned?: boolean
  /** The sender chose a silent send: it should not alert. */
  silent?: boolean

  // Content beyond text (all optional; see `content.ts`).

  /** Photo, video, document, voice or nudge. */
  media?: MediaContent
  /** Album identity: consecutive media messages with the same value form one group. */
  groupedId?: string
  /** URL previews and external tasks, in order. */
  attachments?: MessageAttachmentContent[]
  forward?: ForwardHeader
  /** Text quoted from the replied message (`reply_quote`); the caption is `text`. */
  replyQuote?: string
  /** The reply thread or subthread under this message. */
  replies?: RepliesSummary
  /** Who sent it for the sender. Messages group only when `via` matches. */
  via?: ViaInfo
  /** Set for a service message; never grouped. `text` is the fallback. */
  service?: ServiceContent
  /** Bot buttons, row by row. */
  actions?: MessageActionRows
  /**
   * Structural projection of `text` (`BlockContent`). `text` and `entities`
   * stay the source of truth; blocks only point into `text`.
   */
  blocks?: ContentBlock[]
  /**
   * A send from this device with an attachment, until the server has the
   * message. Its bytes are the `media` query of `{ kind: "attachment" }`;
   * `media`, when present, describes the local file (IDs are "0").
   */
  upload?: MessageUpload
  /**
   * A send from this device that the server does not have yet (`sending`,
   * `failed` or `uncertain`): the transaction ID of the intent that created
   * it, kept durably with the outbox entry. After a reload or a leader
   * handoff a UI matches the row to the send it made (its overlay entry, its
   * pending result) by this ID. Absent once the server has the message, and
   * on sends made before this field existed.
   */
  tx?: TxId
}

export type DraftRow = {
  kind: "draft"
  /** The chat this draft belongs to. */
  id: ChatID
  text: string
  entities?: Entity[]
  revision: number
}

export type Row =
  | UserRow
  | SpaceRow
  | ChatRow
  | DialogRow
  | MessageRow
  | DraftRow
  | MemberRow
  | UserGroupRow
  | FolderRow
  | SettingsRow

export type RowOf<K extends RowKind> = Extract<Row, { kind: K }>

// ---------------------------------------------------------------------------
// Queries

export type WindowAnchor = "latest" | "unread" | { around: MessageID }

export type QueryDescriptor =
  /** Core phase and connection state. Resource only; no list. */
  | { kind: "core" }
  /** The signed-in user. List of one user row. */
  | { kind: "me" }
  /**
   * Ordered dialog rows; the chat and peer user rows they need come with them.
   * The inbox is a tree, each row followed by what is under it: without a
   * space it has the account's `folder` rows too, and a reply thread stands
   * under the chat it is in. `SidebarResource` names the row above each.
   * The other lists have the newest message first; the inbox has its own
   * order, unless `sort` asks for that too (its pinned rows keep theirs).
   */
  | { kind: "sidebar"; mode: "inbox" | "all" | "archived"; spaceId?: SpaceID; sort?: "activity" }
  /** A contiguous window of message rows, oldest first, with a window resource. */
  | { kind: "chatWindow"; chatId: ChatID; anchor: WindowAnchor }
  /** The chat row; with it, the rows of its dialog, its space and its parent chat that are on the device (not in the list). */
  | { kind: "chat"; chatId: ChatID }
  /** The person's row, then the dialog of the viewer's chat with them when that is on the device. */
  | { kind: "user"; userId: UserID }
  | { kind: "draft"; chatId: ChatID }
  /**
   * One message with its sender, wherever in the chat it is (the one a reply
   * is being written to). Asked of the server when it is not on the device; an
   * empty list until it is found.
   */
  | { kind: "message"; chatId: ChatID; messageId: MessageID }
  /**
   * Incoming messages that arrived live after the subscription started, for
   * notifications: oldest first, append-only, bounded. Each message row
   * comes with its chat, dialog and sender rows (and its space and parent
   * chats with their dialogs when they are on the device). The replied-to
   * message and a thread's anchor come too, later when the server has to be
   * asked for them. See `NEW_MESSAGES_RULE` for exactly which messages qualify.
   */
  | { kind: "newMessages" }
  /**
   * Reactions to the user's own messages that arrived live after the
   * subscription started, for notifications (`NewReactionsResource`; the list
   * carries the messages). Each comes with its message, who gave it, and the
   * chat's rows as for `newMessages`, whose limits apply. One that is taken
   * back leaves the resource.
   */
  | { kind: "newReactions" }
  /**
   * A chat's direct participants: its group grants first (`userGroup` rows by
   * name), then its members (`member` rows by display name, then user ID),
   * each with its user row. Fetched from the server on first subscribe unless
   * the device's list is complete; a `roster` resource says which.
   */
  | { kind: "chatParticipants"; chatId: ChatID }
  /** A space's members: the account first, then by join date; each with its user row. `roster` resource. */
  | { kind: "spaceMembers"; spaceId: SpaceID }
  /**
   * A space's user groups, by name (for group mentions). `roster` resource:
   * `complete` once the server has said which there are. Asked for again each
   * time it is subscribed to, as no update says that they changed.
   */
  | { kind: "userGroups"; spaceId: SpaceID }
  /** The account's spaces, by name. */
  | { kind: "spaces" }
  /** The account's settings: a list of zero or one `settings` row (fetched once if absent). */
  | { kind: "userSettings" }
  /** The account's dialog folders: pinned first by `pinnedOrder`, then by `order`. */
  | { kind: "dialogFolders" }
  /**
   * Bytes to show (`MediaResource`, no list). A subscription is a claim: it
   * downloads at `visible` priority (within the auto-download limits), or
   * first and without limits with `priority: "opened"` (the user asked).
   *
   * `"stream"` downloads nothing: it is for playing a file that is not all
   * here. The answer is `ready` when it is on the device, else `absent` with a
   * `url` to play from, or without one when there is none. `refused`: the
   * `url` of an earlier answer that did not work, for a new one.
   */
  | { kind: "media"; media: MediaRef; priority?: "visible" | "opened" | "stream"; refused?: string }
  /** Who is composing in one chat, or in every chat (`ComposeResource`; the list carries their user rows). */
  | { kind: "composeActions"; chatId?: ChatID }
  /**
   * The agents at work in a chat (`AgentWorkResource`; the list carries their
   * user rows). Live only, never written to the replica: the server is asked
   * when the chat opens and on each connection.
   */
  | { kind: "agentWork"; chatId: ChatID }
  /**
   * An agent's settings in a chat (`AgentSettingsResource`; the list carries
   * its user row). Asked when it opens and on each connection, again when the
   * agent ends a turn there, and by `refreshAgentSettings`.
   */
  | { kind: "agentSettings"; chatId: ChatID; botUserId: UserID }
  /** The bots of a chat that can be set up there (`ChatAgentsResource`; the list carries their user rows). */
  | { kind: "chatAgents"; chatId: ChatID }
  /** A bot's suggested next message (`ComposeSuggestionResource`, no list). Live only, never written to the replica. */
  | { kind: "composeSuggestion"; chatId: ChatID }
  /**
   * The files that wait in this account's composers, on this device: attached
   * for a chat (`attachFile.chatId`) and in no send yet. No rows. Absent until
   * the core has read them. Their bytes are `media` queries.
   */
  | { kind: "waitingFiles" }
  /** Local message search, request and answer (`SearchResource`, no list). */
  | { kind: "searchMessages"; request: SearchMessagesRequest }
  | { kind: "findInChat"; request: FindInChatRequestValue }
  | { kind: "countMessages"; request: CountMessagesRequest }
  /**
   * A chat's shared media, files, voice messages or links: message rows,
   * newest first, each with its sender's row, and a `chatMedia` resource.
   * The device's messages first; while connected the server's first page
   * follows (`SEARCH_MESSAGES` with the filter), and `ensure older` on the
   * subscription fetches the next one. Server pages are committed to the
   * replica, so every listed row is on disk.
   */
  | { kind: "chatMedia"; chatId: ChatID; filter: ChatMediaFilter }
  /**
   * A chat's threads: those started in it, latest activity first, or for a
   * direct chat those shared with the person, in the server's order. Chat
   * rows, each with its dialog, space, last message and that message's
   * sender, and a `relatedThreads` resource. The device's first; while
   * connected the server's pages join, the next one on `ensure older`.
   */
  | { kind: "relatedThreads"; chatId: ChatID }
  /**
   * Server search in one chat (`SEARCH_MESSAGES`), as request and answer
   * (`remoteSearch` resource, no list): hits or, with `countOnly`, the exact
   * count. Merge with `findInChat` by message ID. Needs a connection.
   */
  | { kind: "searchServerMessages"; request: ServerMessageSearchRequest }
  /** Server people search (`SEARCH_USERS`, the Mac's global search) as request and answer (`remoteSearch` resource, no list). */
  | { kind: "searchUsers"; request: UserSearchRequest }
  /**
   * Server search over the messages of every chat (`SEARCH_MESSAGES_GLOBAL`),
   * whole words only, as request and answer (`remoteSearch` resource, no
   * list). Joins `searchMessages`, which has this device's. Fails when the
   * connection ends before the answer.
   */
  | { kind: "searchAllMessages"; request: AllMessagesSearchRequest }

/**
 * Which messages the `newMessages` query lists (the Mac app's notification
 * gating, `MacNotifications.shouldScheduleMessageNotification`):
 *
 * - delivered by an update (a live push, or a catch-up page after a
 *   reconnect), never by history paging, a snapshot repair or a local read;
 * - inserted for the first time (an edit or a re-delivery is not new);
 * - incoming (not sent by this account) and not silent;
 * - unread when it arrived (above the dialog's read frontier);
 * - at most `maxAgeSeconds` old by its date when it arrived, so a catch-up
 *   after a long offline period lists only what is still fresh.
 *
 * The list keeps at most `limit` messages and releases each one
 * `retainSeconds` after it arrived.
 */
export const NEW_MESSAGES_RULE = {
  maxAgeSeconds: 120,
  limit: 50,
  retainSeconds: 300,
} as const

export type QueryKind = QueryDescriptor["kind"]

// ---------------------------------------------------------------------------
// Resources: per-subscription state that is not a row

export type CorePhase =
  /** Opening storage, restoring state. */
  | "starting"
  | "ready"
  /** No session; the UI shows sign-in. */
  | "signedOut"
  /** The replica was written by a newer build. The UI offers a reload. */
  | "outdated"
  /** A newer build is running in another context. The UI offers a reload. */
  | "superseded"
  | "failed"

export type ConnectionState =
  | "idle"
  | "connecting"
  | "updating"
  | "connected"
  | "waitingForNetwork"
  | "sessionRevoked"

export type StorageState =
  | "persistent"
  /** OPFS is unavailable; data is not kept across reloads. */
  | "memory"
  /** Storage is full; durable intents are refused. */
  | "full"

export type CoreResource = {
  kind: "core"
  phase: CorePhase
  connection: ConnectionState
  storage: StorageState
  buildId: string
  userId?: UserID
  /** Human-readable reason when `phase` is `failed`. Never contains user data. */
  failure?: string
  /**
   * On `failed`: the database on this device cannot be read, and trying again
   * will not help. The session action `resetData` starts over without it.
   */
  damaged?: true
  /**
   * Sync scopes that stopped retrying (absent when none). Their data may be
   * behind until the next connection or a `retrySync` intent. Show a quiet
   * indicator with a retry, not an error.
   */
  stalledSync?: SyncStall[]
  /**
   * Set while this device has none of the account's chats and their first
   * load has not finished: an empty chat list then means "not here yet", not
   * "no chats". `failed`: the server kept refusing; the next connection or a
   * `retrySync` intent tries again.
   */
  firstLoad?: "loading" | "failed"
  /**
   * A sent file is uploading and this is the only tab: once it is closed, the
   * file goes on only when the app is opened again.
   */
  closingStopsUploads?: true
  /** Local message search index; absent when this core has none. */
  searchIndex?: SearchIndexState
  /**
   * Set while a sign-out is erasing this device's data (the phase is still
   * the previous one): every intent is refused, nothing more is written.
   * Close the page only after `phase` is `signedOut`.
   */
  signingOut?: true
  /**
   * On `signedOut` after a sign-out or a server revocation: whether this
   * account's data on the device (replica, search index, media) is gone.
   * - `complete`: erased.
   * - `failed`: the erase failed part way. A marker written before the erase
   *   started stays, and the next start of this account (or a host's
   *   `finishPendingErase`) finishes the erase before opening anything.
   */
  erased?: "complete" | "failed"
}

/** One sync scope (bucket) that stopped retrying. */
export type SyncStall = {
  /** The account's own updates, a space's, or one chat's. */
  scope: "account" | "space" | "chat"
  spaceId?: SpaceID
  /** For a chat scope, when the core knows the chat. */
  chatId?: ChatID
  /** For a direct-message chat scope: the peer. */
  peerUserId?: UserID
  /**
   * - `retryLimit`: it failed repeatedly; a retry may help.
   * - `repairUnavailable`: it needs a full refresh this build cannot do;
   *   a retry is unlikely to help.
   */
  reason: "retryLimit" | "repairUnavailable"
}

export type WindowResource = {
  kind: "window"
  hasOlder: boolean
  hasNewer: boolean
  /** True when the window's end is the live end of the chat. */
  atLatest: boolean
  loading: "none" | "initial" | "older" | "newer"
  /**
   * Set when the window has no rows because the server refused its first page:
   * the chat is not known to be empty. An `ensure` of `latest` tries again, and
   * so does the core on its next connection.
   */
  failed?: true
  /**
   * The account cannot reach the chat, and nothing of it is stored: it was
   * removed (also while the window is open), was never in it, or the chat is
   * gone. The server does not say which. Stays set while an `ensure` of
   * `latest` asks again; cleared when the account can.
   */
  noAccess?: true
  /**
   * Set instead of `noAccess` for a reply thread that opened before the server
   * had made it and is no more. What to show in its place: the thread somebody
   * else started first, which has what was written in this one, or the chat with
   * its message when the server would not make it and nothing was written.
   */
  replacedBy?: ChatID
  /**
   * The older or newer page last asked for never came, and none is on its way:
   * there is more history at that end than the window has. An `ensure` of that
   * range tries again, and so does the core on its next connection.
   */
  failedEdge?: "older" | "newer"
  /** The read boundary captured when the subscription opened. */
  unreadBoundary?: MessageID
  /**
   * The newest message ID up to which this window's history is known to be
   * contiguous. Read state must not advance past it.
   */
  certifiedThrough?: MessageID
}

/** Of the inbox `sidebar` query: the row each nested one is directly under. */
export type SidebarResource = {
  kind: "sidebar"
  parents: Readonly<Record<RowKey, RowKey>>
}

export type ResourceValue =
  | CoreResource
  | SidebarResource
  | WindowResource
  | RosterResource
  | MediaResource
  | ComposeResource
  | AgentWorkResource
  | AgentSettingsResource
  | ChatAgentsResource
  | ComposeSuggestionResource
  | WaitingFilesResource
  | NewReactionsResource
  | SearchResource
  | ChatMediaResource
  | RelatedThreadsResource
  | RemoteSearchResource

// ---------------------------------------------------------------------------
// Intents

export type Intent =
  | {
      kind: "sendText"
      chatId: ChatID
      /** Decimal string of the client random ID. Becomes `MessageRow.clientKey`. */
      clientKey: string
      text: string
      entities?: Entity[]
      replyToMessageId?: MessageID
      /**
       * Seconds since the epoch, taken by the UI when it built its overlay
       * row. The core uses it for the committed row so both sides produce the
       * same row. Defaults to the core's clock.
       */
      date?: number
      /**
       * The draft revision this send consumes. The chat's draft is deleted in
       * the same commit as the send when its stored revision is at most this
       * (a draft typed after the send stays). Absent: the draft is untouched.
       */
      draftRevision?: number
      /** Send without notifying the recipients (Mac "Send as Silent", `MessageSendMode.MODE_SILENT`). */
      silent?: boolean
      /** A Nudge: `text` is its emoji (the siren is an Urgent Nudge). Carried as `MessageMedia`'s nudge. */
      nudge?: boolean
    }
  | { kind: "editText"; chatId: ChatID; messageId: MessageID; text: string; entities?: Entity[] }
  | {
      kind: "deleteMessages"
      chatId: ChatID
      messageIds: MessageID[]
      /**
       * Messages sent from this device, by client key (a send still in
       * flight has no message ID yet). Deleting one cancels its send.
       */
      clientKeys?: string[]
    }
  | { kind: "react"; chatId: ChatID; messageId: MessageID; emoji: string; action: "add" | "remove" }
  /** "I've got this" on a message (`MessageRow.acks`), or take it back. */
  | { kind: "acknowledge"; chatId: ChatID; messageId: MessageID; action: "add" | "remove" }
  | { kind: "markRead"; chatId: ChatID; maxId: MessageID }
  /** `unseen`: typed before the stored draft was known, so it is joined to that one whatever their revisions. */
  | { kind: "saveDraft"; chatId: ChatID; text: string; entities?: Entity[]; revision: number; unseen?: UnseenDraft }
  | { kind: "setDialogOpen"; chatId: ChatID; open: boolean }
  /**
   * Retry every stalled sync scope now (`CoreResource.stalledSync`).
   * `confirmed` once the retries started. An intent rather than a command so
   * carriers that route commands exhaustively need no change.
   */
  | { kind: "retrySync" }
  /**
   * Press a bot button (`actions[].buttons[]` of kind `callback`). Needs a
   * connection; sent once. `confirmed` carries the bot's `answer` when it
   * answered within `ACTION_ANSWER_TIMEOUT_MS`.
   */
  | { kind: "invokeAction"; chatId: ChatID; messageId: MessageID; actionId: string }
  /**
   * Stop what an agent is doing in a chat (`CONTROL_AGENT_SESSION`), by the
   * session ID of `agentWork`. Needs a connection; sent once. `confirmed`
   * carries the bot's `answer`, as `invokeAction` does.
   */
  | { kind: "stopAgent"; chatId: ChatID; sessionId: string }
  /** Ask an agent for its settings in a chat again, unless it was asked a moment ago (`force`: also then). */
  | { kind: "refreshAgentSettings"; chatId: ChatID; botUserId: UserID; force?: boolean }
  /**
   * Set one of an agent's settings in a chat, or press a button among them
   * (no value). It shows at once in `agentSettings` and goes back when the
   * agent refuses. Needs a connection. `confirmed` carries what it answered.
   */
  | { kind: "setAgentSetting"; chatId: ChatID; botUserId: UserID; itemId: string; value?: boolean | string }
  /** Set what a thread's own agent runs with, whole: what is left out follows the agent's defaults. Its owner only. Online. */
  | { kind: "setThreadAgent"; chatId: ChatID; agent: ThreadAgent }
  /** Set how an agent presents its work in a chat (no mode: as everywhere), or, with no chat, everywhere. Online. */
  | { kind: "setAgentOutput"; botUserId: UserID; chatId?: ChatID; mode?: AgentOutputMode }
  /** Submit a form block (`blocks[].kind === "form"`). Like `invokeAction`. */
  | {
      kind: "submitForm"
      chatId: ChatID
      messageId: MessageID
      formId: string
      values: FormSubmissionValue[]
    }
  /**
   * Online account actions (`host/account-actions.ts`). Each needs a
   * connection, is sent once, and is not durable: offline it is `rejected`
   * with `offline`, but a forward or a pin waits. `confirmed` carries what it made in `created` (a chat,
   * a space) or a `link`.
   */
  /**
   * A new thread, at home or in a space; `created.chatId`, already with `accepted` when it can open before the
   * server has made it: also offline, with what is written in it waiting. `confirmed` once the server has it, or
   * when the connection ends first.
   */
  | {
      kind: "createThread"
      title?: string
      /** Without a `title`: what it is called until the server names it. */
      placeholderTitle?: string
      emoji?: string
      spaceId?: SpaceID
      participantIds?: UserID[]
      /** In a space: visible to every member. Default true in a space, false at home. */
      isPublic?: boolean
    }
  /** The direct chat with a person, made when missing; `created.chatId`. */
  | { kind: "openDirectChat"; userId: UserID }
  /**
   * The reply thread of a message, made when it has none; `created.chatId`,
   * already with `accepted` when it can open before the server has made it. It
   * is another one with `confirmed` when somebody else started the thread first
   * (`WindowResource.replacedBy`).
   */
  | { kind: "createReplyThread"; chatId: ChatID; messageId: MessageID; title?: string }
  /** The bot commands available in a chat (`GET_PEER_BOT_COMMANDS`); `commands`. */
  | { kind: "botCommands"; chatId: ChatID }
  /** The account's signed-in devices; `sessions`. */
  | { kind: "listSessions" }
  /** Sign another device out (`REVOKE_SESSION`). */
  | { kind: "revokeSession"; sessionId: string }
  /** Where the browser's push service reaches this device, and the browser's own keys (`REGISTER_DEVICE`). A new one replaces it. */
  | { kind: "registerPush"; endpoint: string; p256dh: Uint8Array; auth: Uint8Array }
  /** No pushes to this device any more (`UNREGISTER_DEVICE`). */
  | { kind: "unregisterPush" }
  /** A new profile photo for the signed-in user: uploaded, then set (`SET_PROFILE_PHOTO`). */
  | { kind: "setProfilePhoto"; file: Blob; fileName: string; mimeType: string }
  /** No profile photo any more. */
  | { kind: "removeProfilePhoto" }
  /** The photos, videos and files downloaded to this device: `clear` them, or change the most they may take; `cachedMedia`. */
  | { kind: "cachedMedia"; clear?: boolean; limitBytes?: number }
  /** The signed-in user's name, bio and username. Fields left out are kept. */
  | { kind: "updateProfile"; firstName?: string; lastName?: string; bio?: string; username?: string }
  /** A new space with its first thread; `created.spaceId` and `created.chatId`. */
  | { kind: "createSpace"; name: string }
  /** Join with an invite link's token; `created.spaceId`. */
  | { kind: "joinSpaceByInvite"; token: string }
  /** Join a public space by its handle (`inline.chat/s/<handle>`); `created.spaceId`. */
  | { kind: "joinPublicSpace"; handle: string }
  /**
   * The space's invite link; `link`, absent when the space has none.
   * `create` turns one on when there is none (an admin's explicit choice).
   */
  | { kind: "spaceInviteLink"; spaceId: SpaceID; create?: boolean }
  /** Add someone to a space by email or by user ID; `created.chatId` is their DM when the server made one. */
  | { kind: "inviteToSpace"; spaceId: SpaceID; email?: string; userId?: UserID; role?: "member" | "admin" }
  /** Leave a space. */
  | { kind: "leaveSpace"; spaceId: SpaceID }
  /** The bots this account made (Mac Settings > Bots). Online. */
  | { kind: "listBots" }
  /** Make a bot; its token comes back once in `IntentResult.token`. The username ends in "bot". Online. */
  | { kind: "createBot"; name: string; username: string }
  /** A bot's current token (`revealBotToken`), or a new one that revokes the old (`rotateBotToken`). Online. */
  | { kind: "revealBotToken"; botUserId: UserID }
  | { kind: "rotateBotToken"; botUserId: UserID }
  /** Delete a bot: its token is revoked; its messages stay. Online. */
  | { kind: "deleteBot"; botUserId: UserID }
  /**
   * Change a bot's name, username (ending in "bot") or photo (Mac bot profile
   * editor). Online; `bots` holds the bot as it is now.
   */
  | {
      kind: "updateBot"
      botUserId: UserID
      name?: string
      username?: string
      photo?: { file: Blob; fileName: string; mimeType: string }
    }
  /** A named group of a space's people to mention or add at once (Mac User Groups). Admins. Online. */
  | { kind: "createUserGroup"; spaceId: SpaceID; name: string; description?: string; userIds: UserID[] }
  /** Rename a group and set its people. Online. */
  | { kind: "updateUserGroup"; groupId: string; name: string; description?: string; userIds: UserID[] }
  | { kind: "deleteUserGroup"; groupId: string }
  /** Delete a space with its threads, for everyone (its owner). Removes it from this device. Online. */
  | { kind: "deleteSpace"; spaceId: SpaceID }
  /** A space member's role (Mac Member Management): admin, member, or guest (a member without the space's public threads). Admins and the owner. Online. */
  | { kind: "setMemberRole"; spaceId: SpaceID; userId: UserID; role: "admin" | "member" | "guest" }
  /** Make a space thread public (everyone in the space) or private (these people). Online. */
  | { kind: "setChatVisibility"; chatId: ChatID; isPublic: boolean; participantIds?: UserID[] }
  /** Move a thread to a space, or to Home when `spaceId` is absent. Online. */
  | { kind: "moveThread"; chatId: ChatID; spaceId?: SpaceID }
  /** Remove a member from a space; `block` also keeps them from coming back through a link. Online. */
  | { kind: "removeMember"; spaceId: SpaceID; userId: UserID; block?: boolean }
  /** Rename a thread or change its emoji. */
  | { kind: "updateChatInfo"; chatId: ChatID; title?: string; emoji?: string }
  /** Delete a thread for everyone (space admins and creators). */
  | { kind: "deleteChat"; chatId: ChatID }
  /**
   * Delete a chat's history for everyone (a direct chat's people, a thread's
   * creator, space admins): all of it (`keepLastDays` 0) or what is older than
   * the last N days; `deleteReplyThreads` takes the reply threads of deleted
   * messages too. Online.
   */
  | { kind: "clearChatHistory"; chatId: ChatID; keepLastDays: number; deleteReplyThreads?: boolean }
  /**
   * How long a chat keeps its messages, for everyone: whole days in seconds, up
   * to a year; 0 keeps them. Turned on or shortened, what is older goes at
   * once. Who may is as for `clearChatHistory`. Online.
   */
  | { kind: "setChatAutoDelete"; chatId: ChatID; period: number }
  /** Forward messages to another chat, with the forward header. */
  | { kind: "forwardMessages"; chatId: ChatID; messageIds: MessageID[]; toChatId: ChatID }
  /** Pin or unpin a message for everyone in the chat. */
  | { kind: "pinMessage"; chatId: ChatID; messageId: MessageID; unpin?: boolean }
  /** Take a link preview off the viewer's own message, for everyone (`attachmentId` is the attachment's `id`). Online. */
  | { kind: "removeLinkPreview"; chatId: ChatID; messageId: MessageID; attachmentId: InlineID }
  /** No link previews of a site in a space from now on, for its admins; the message's own goes at once. Online. */
  | { kind: "excludeLinkPreviews"; spaceId: SpaceID; host: string; chatId: ChatID; messageId: MessageID }
  /** The chat's unread mentions (and replies), or the viewer's messages with unseen reactions, oldest first. Online. */
  | { kind: "unreadActivity"; chatId: ChatID; reactions?: boolean }
  /** Mark mentions and reactions seen: these messages, or every one of a kind. Online; the server's update brings the counts. */
  | { kind: "readActivity"; chatId: ChatID; messageIds?: MessageID[]; allMentions?: boolean; allReactions?: boolean }
  /** Merge into the account's settings. Durable; `UPDATE_USER_SETTINGS`. */
  | { kind: "updateUserSettings"; patch: UserSettingsPatch }
  /** A chat's notification mode; `default` follows the account's. Durable. */
  | { kind: "setDialogNotifications"; chatId: ChatID; mode: "all" | "mentions" | "none" | "default" }
  /** A thread's follow mode; `relevance` is the default. Durable. */
  | { kind: "setDialogFollow"; chatId: ChatID; mode: "relevance" | "following" | "unfollowed" }
  /** Durable. */
  | { kind: "setDialogPinned"; chatId: ChatID; pinned: boolean }
  /**
   * Put a chat somewhere else in the sidebar's own order (dragging its row):
   * below `after` and above `before`, the one that is not there left out,
   * among the pinned chats or the others. That also pins or unpins it, and
   * keeps a chat the list only showed because it is selected. With `folderId`
   * it goes into that folder, between two of its chats, at the end without
   * them (`pinned` is the folder's then); without, out of the one it is in,
   * unless `keepsFolder`: moved in a list that shows no folders.
   * `invalid` when a neighbor is gone or its order is still on its way. Durable.
   */
  | { kind: "moveDialog"; chatId: ChatID; pinned: boolean; folderId?: string; keepsFolder?: true; after?: SidebarNeighbor; before?: SidebarNeighbor }
  /**
   * Put back a chat that was closed (undo) with the order it had: in its
   * folder when that is still there, among the pinned chats with a
   * `pinnedOrder`, else among the others. Durable.
   */
  | { kind: "restoreDialog"; chatId: ChatID; order?: string; pinnedOrder?: string; folderId?: string }
  /** A folder in the sidebar with these chats, on top or where `place` says. Without a title the server names it after them. Online. */
  | { kind: "createFolder"; chatIds: ChatID[]; title?: string; emoji?: string; place?: { order: string; pinnedOrder?: string } }
  /** Rename a folder (no title: "New Folder"), or give it an emoji (none: `null`). Online. */
  | { kind: "updateFolder"; folderId: string; title?: string; emoji?: string | null }
  /**
   * Put a folder with its chats somewhere else, as `moveDialog` does a chat.
   * Without neighbors a pinned one goes below the others, and one that is not
   * pinned any more back to where it was. Online.
   */
  | { kind: "moveFolder"; folderId: string; pinned: boolean; after?: SidebarNeighbor; before?: SidebarNeighbor }
  /** Take a folder away and leave its chats where they are, or close them too. Online. */
  | { kind: "deleteFolder"; folderId: string; closeChats: boolean }
  /** Durable. */
  | { kind: "setDialogArchived"; chatId: ChatID; archived: boolean }
  /** Translate the chat's messages for this account (synced to its other sessions). Durable. */
  | { kind: "setDialogTranslation"; chatId: ChatID; enabled: boolean }
  /**
   * Translate messages of a chat into `language` (a BCP 47 code such as
   * "en" or "zh-Hans"). Online, never replayed; the result carries
   * `translations`. At most 100 messages, without gaps of more than 50.
   */
  | { kind: "translateMessages"; chatId: ChatID; messageIds: MessageID[]; language: string }
  /** A thread's latest messages (at most 500) as Markdown, with links to its media. Online, never replayed; the result carries `transcript`. */
  | { kind: "chatTranscript"; chatId: ChatID }
  /** Mark a dialog unread. Durable. */
  | { kind: "markUnread"; chatId: ChatID }
  /** "Mark as Read" from a chat list: everything, mentions and reactions too. Durable. */
  | {
      kind: "readAll"
      chatId: ChatID
      /**
       * Read to the end but leave unread mentions and reactions: the chat was
       * read at its live end and only a hand-set unread mark is left (Mac
       * `DialogReadState.clearedMark`). Default: "Mark as Read", which reads them too.
       */
      keepActivity?: boolean
    }
  /**
   * Hand the core a file to send later. `confirmed` once its bytes are
   * staged durably (the `media` query of `{ kind: "attachment" }` then has
   * its info, preview and upload progress); its upload starts at once.
   * Dimensions and duration are hints the UI may know; the core measures
   * photos itself where it can. One with a `chatId` waits in that chat's
   * composer as long as its draft would: until it is sent or discarded. Any
   * other that no send names goes when the core starts a day later.
   *
   * An attachment the core has already only changes its place: the chat it
   * waits in, and where among the files there.
   */
  | {
      kind: "attachFile"
      attachmentId: AttachmentId
      file: Blob
      fileName: string
      mimeType: string
      /** The chat in whose composer it waits. The page's own name for a thread that is not made yet is fine too. */
      chatId?: ChatID
      /** Its place among the files there, lowest first. */
      position?: number
      /** Default: photo for JPEG, PNG, WebP and HEIC images, video for video, else document. */
      as?: AttachmentInfo["kind"]
      width?: number
      height?: number
      duration?: number
      /** A voice message's waveform: samples 0 to 255, at most 256. */
      waveform?: Uint8Array
      /**
       * A tiny JPEG of the first frame the UI made (a video's poster frame),
       * at most `ATTACHMENT_PREVIEW_MAX_BYTES`. The core makes photo previews
       * itself; for a photo this is used only when it cannot.
       */
      preview?: Uint8Array
      /**
       * A video's poster: a JPEG of its first frame (at most
       * `ATTACHMENT_THUMBNAIL_MAX_BYTES`). Uploaded as the video's thumbnail,
       * so every client shows a frame before it plays (the Mac uploads one).
       */
      thumbnail?: Blob
    }
  /** The composer dropped an attachment before sending: cancel its upload and forget it. */
  | { kind: "discardAttachment"; attachmentId: AttachmentId }
  /**
   * Send one attachment as one message (`mediaSendIntents` splits a
   * composer's attachments, the Mac way). Durable: committed with its
   * optimistic row (`optimisticMediaRow`), sent after the upload, exactly
   * once, across restarts. Deleting it by client key cancels its upload.
   */
  | {
      kind: "sendMedia"
      chatId: ChatID
      clientKey: string
      attachmentId: AttachmentId
      /** Photos and videos sent together share one (a decimal int64): drawn as one album (`MessageRow.groupedId`). */
      groupedId?: string
      /** Send without notifying the recipients. */
      silent?: boolean
      text?: string
      entities?: Entity[]
      replyToMessageId?: MessageID
      date?: number
      /** As on `sendText`: the draft revision consumed in the send's commit. */
      draftRevision?: number
    }
  /** Send a failed send from this device again (a media send: its upload too). */
  | { kind: "retrySend"; chatId: ChatID; clientKey: string }
  /**
   * Rows just outside the viewport, to warm when scrolling goes idle. Replaces
   * this context's earlier nearby set. Within auto-download limits.
   */
  | { kind: "mediaHints"; nearby: MediaRef[] }
  /** What the user is doing in a chat's composer; `null` stops it. Ephemeral; `confirmed` at once. */
  | { kind: "composeAction"; chatId: ChatID; action: ComposeActionKind | null }
  /** The user typed over, took or dismissed the chat's suggestion. `confirmed` at once; nothing is sent. */
  | { kind: "dismissSuggestion"; chatId: ChatID }
  /**
   * Add people (and user groups) to a private thread (`ADD_CHAT_PARTICIPANT`,
   * once per user or group). Durable: committed with the new `member` rows
   * of the people already on the device, sent when connected, restored after
   * a restart; the server adds idempotently. `confirmed` when every one was
   * added; `rejected` (`server`) when the server refused any (the others stay
   * added, and the participant list is fetched again).
   */
  | { kind: "addChatParticipants"; chatId: ChatID; userIds: UserID[]; groupIds?: string[] }
  /**
   * Remove one person (`userId`) or one user group (`groupId`) from a thread
   * (`REMOVE_CHAT_PARTICIPANT`). Durable like `addChatParticipants`; the row
   * goes in the accepting commit. A refusal does not put the row back: the
   * participant list is fetched again instead.
   */
  | { kind: "removeChatParticipant"; chatId: ChatID; userId?: UserID; groupId?: string }

export type IntentKind = Intent["kind"]

/** What stands beside something in the sidebar: a chat, or a folder. */
export type SidebarNeighbor = ChatID | { readonly folderId: string }

/**
 * One submitted form value (`MessageFormValue`). Empty answers are left out,
 * except toggles; `chat-ui`'s form model builds these.
 */
export type FormSubmissionValue = {
  readonly fieldId: string
  readonly value:
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "selection"; readonly optionIds: readonly string[]; readonly otherText?: string }
    | { readonly kind: "toggle"; readonly value: boolean }
    | { readonly kind: "number"; readonly value: number }
}

/** What a bot answered to a button or form (`MessageActionResponseUi`). */
export type ActionAnswer =
  | { kind: "toast"; text: string }
  | { kind: "alert"; title?: string; text: string }
  /** A page to open for the person who pressed, soon after the press; never shown, kept or logged, since it may sign them in. */
  | {
      kind: "url"
      url: string
      /** The machine it belongs to. */
      host?: string
      /** What to say when a page on that machine cannot be opened from here. */
      unreachable?: string
    }

/** How long `confirmed` of an `invokeAction`, `submitForm` or `stopAgent` waits for the bot's answer. */
export const ACTION_ANSWER_TIMEOUT_MS = 10_000

/**
 * - `accepted`: committed durably on this device with its optimistic rows.
 * - `confirmed`: acknowledged by the server.
 * - `rejected`: refused, by the core before commit (see `reason`) or by the server.
 * - `uncertain`: the outcome on the server is not known yet.
 */
export type IntentStatus = "accepted" | "confirmed" | "rejected" | "uncertain"

export type IntentRejection =
  | "storageFull"
  | "notSignedIn"
  | "invalid"
  | "server"
  | "unsupported"
  /** The core is not ready to take intents: starting failed, outdated, or stopping. */
  | "unavailable"
  /**
   * The intent needs an answer now and the core is offline (a bot button, a
   * form, most account actions). What can go later waits instead: in the
   * outbox, or in memory (edit, delete, react, forward, pin).
   */
  | "offline"

/** A bot's slash command in a chat (`botCommands`). */
export type BotCommandInfo = {
  command: string
  description: string
  argsHint?: string
  botUserId: UserID
  botName: string
  botUsername?: string
}

/** A signed-in device of the account (`listSessions`). */
/** A bot the account made, for Settings > Bots. */
export type BotSummary = { userId: UserID; name: string; username?: string }

/** `hasMore`: the thread has older messages than the `messageCount` in it. */
export type ChatTranscript = { markdown: string; messageCount: number; hasMore: boolean }

/** A message's text in another language (`translateMessages`). `rev` is the message's edit revision it was made from. */
export type MessageTranslation = { messageId: MessageID; language: string; text: string; entities: Entity[]; rev: number }

export type DeviceSession = {
  id: string
  clientType: string
  deviceName?: string
  clientVersion?: string
  osVersion?: string
  city?: string
  country?: string
  /** Seconds since the epoch. */
  lastActiveAt: number
  /** This browser. */
  current: boolean
}

/** What downloaded media takes on this device, and the most it may. */
export type CachedMediaUsage = { bytes: number; limitBytes: number }

export type IntentResult = {
  tx: TxId
  status: IntentStatus
  reason?: IntentRejection
  /** Row keys this intent's optimistic state is now represented by, if any. */
  rows?: RowKey[]
  /** For a `confirmed` `invokeAction`, `submitForm`, `stopAgent` or `setAgentSetting`: the bot's answer, if it gave one in time. */
  answer?: ActionAnswer
  /** For a `confirmed` account action, and an `accepted` `createReplyThread`: what it made or opened. */
  created?: { chatId?: ChatID; spaceId?: SpaceID }
  /** For a `confirmed` `spaceInviteLink`. */
  link?: string
  /** For a `confirmed` `listSessions`. */
  sessions?: DeviceSession[]
  /** For a `confirmed` `cachedMedia`: what is there after it. */
  cachedMedia?: CachedMediaUsage
  /** For a `confirmed` `botCommands`. */
  commands?: BotCommandInfo[]
  /** For a `confirmed` `unreadActivity`: message IDs, oldest first. */
  messageIds?: MessageID[]
  /** For a `confirmed` `listBots` or `createBot`: the bots, as people. */
  bots?: BotSummary[]
  /** For a `confirmed` `createBot`, `revealBotToken` or `rotateBotToken`: the bot's token. */
  token?: string
  /** For a `confirmed` `translateMessages`. */
  translations?: MessageTranslation[]
  /** For a `confirmed` `chatTranscript`. */
  transcript?: ChatTranscript
  /** For a `rejected` account action: a short reason a person can read, when the server gave a known one. */
  message?: string
}

// ---------------------------------------------------------------------------
// Commands: UI to core

export type SessionInfo = {
  userId: UserID
  token: string
}

/** Facts only a window knows, forwarded so the core can drive its connection. */
export type BrowserSignal =
  | { kind: "online"; online: boolean }
  | { kind: "visibility"; visible: boolean }
  | { kind: "wake" }
  /**
   * While true, the connection ends soon after the last window is hidden: a push tells of what comes then, once
   * the server knows that nobody is there. For a system that stops a hidden app without a word (iPhone, iPad).
   */
  | { kind: "pushWhenHidden"; on: boolean }

export type Command =
  | { kind: "session"; action: "start"; session: SessionInfo }
  | { kind: "session"; action: "signOut" }
  /** Only while the core resource says `damaged`: remove the account's data from this device and start again, still signed in. */
  | { kind: "session"; action: "resetData" }
  | { kind: "signal"; signal: BrowserSignal }
  | { kind: "subscribe"; sub: SubId; query: QueryDescriptor }
  | { kind: "unsubscribe"; sub: SubId }
  | { kind: "ensure"; sub: SubId; range: "older" | "newer" | "latest" | { around: MessageID } }
  | { kind: "intent"; tx: TxId; intent: Intent }
  /** Ask for a full snapshot of every subscription this context holds. */
  | { kind: "resync" }
  /**
   * Release rows of this subscription's window outside the inclusive range:
   * its list ends there from now on, until an `ensure`. A range with none of
   * the window's messages releases nothing. An end left out is open: a
   * context keeping the last row it knows at an end leaves it out, since the
   * core may already have rows past it (a send just confirmed) that the
   * context has not heard of.
   */
  | { kind: "trimWindow"; sub: SubId; keep: { from?: MessageID; to?: MessageID } }
  /**
   * The message at the top of the reader's view; none at the end of the chat.
   * Kept by the link, never sent to a core: the next core opens the window there.
   */
  | { kind: "readingAt"; sub: SubId; messageId?: MessageID }

// ---------------------------------------------------------------------------
// Patches: core to UI

export type RowChange =
  | { op: "upsert"; row: Row }
  | { op: "remove"; kind: RowKind; id: string }

export type ListChange =
  | { sub: SubId; op: "replace"; keys: RowKey[] }
  | { sub: SubId; op: "splice"; index: number; remove: number; insert: RowKey[] }

export type ResourceChange = { sub: SubId; value: ResourceValue }

export type Patch = {
  /** The revision this patch applies to. A mismatch means a gap: resync. */
  base: Revision
  revision: Revision
  rows: RowChange[]
  lists: ListChange[]
  resources: ResourceChange[]
  settled: IntentResult[]
}

/** The full state of a context's subscriptions. Replaces the view store. */
export type Snapshot = {
  revision: Revision
  rows: Row[]
  lists: { sub: SubId; keys: RowKey[] }[]
  resources: ResourceChange[]
  /**
   * The latest result of every intent this context issued that the core
   * still tracks: open ones, and recently settled ones (including any that
   * settled while the context was resyncing). Treat a missing field as empty;
   * the core host always sends it.
   */
  settled?: IntentResult[]
}

export type CoreMessage =
  | { kind: "patch"; patch: Patch }
  | { kind: "snapshot"; snapshot: Snapshot }

// ---------------------------------------------------------------------------
// The endpoint a UI context holds, and a core host implements

export type CoreMessageListener = (message: CoreMessage) => void

/**
 * One side of the protocol. The core host implements it directly; `link`
 * provides implementations that carry it across a worker, between tabs and
 * between Electron windows. Delivery is ordered. `post` never throws for a
 * well-formed command; failures arrive as data.
 *
 * The first message a context receives is a `snapshot` (possibly empty),
 * before any patch.
 *
 * `close` may return a promise. For an endpoint that owns the core (the core
 * host itself), it resolves once the core has released its storage and
 * connection, so a successor can open them.
 */
export interface CoreEndpoint {
  post(command: Command): void
  subscribe(listener: CoreMessageListener): () => void
  close(): void | Promise<void>
}

// ---------------------------------------------------------------------------
// Pure helpers shared by both sides

/**
 * The optimistic row for a `sendText` intent. The UI installs it in its
 * overlay in the same task as the keypress; the core commits the same row.
 */
export const optimisticMessageRow = (
  intent: Extract<Intent, { kind: "sendText" }>,
  fromId: UserID,
  /** Seconds since the epoch. */
  date: number,
  /** The intent's transaction ID, when known: the core's row carries it (`MessageRow.tx`). */
  tx?: TxId,
): MessageRow => ({
  kind: "message",
  id: sentMessageRowId(intent.chatId, intent.clientKey),
  chatId: intent.chatId,
  clientKey: intent.clientKey,
  fromId,
  out: true,
  date,
  text: intent.text,
  ...(intent.entities && intent.entities.length > 0 ? { entities: intent.entities } : {}),
  ...(intent.replyToMessageId ? { replyToMessageId: intent.replyToMessageId } : {}),
  ...(intent.nudge ? { media: { kind: "nudge" } } : {}),
  state: "sending",
  ...(tx ? { tx } : {}),
})

/** Whether two build IDs are ordered; the newer one leads. Build IDs sort lexically. */
export const isNewerBuild = (candidate: string, current: string): boolean => candidate > current

/** The view-store key of a row. */
export const rowKeyOf = (row: Row): RowKey => rowKey(row.kind, row.id)

const INT64_MAX = (1n << 63n) - 1n

/**
 * Whether a string is a valid client key: the canonical decimal form of a
 * positive 64-bit integer (no sign, no leading zeros). The core uses it as the
 * message's random ID on the wire.
 */
export const isClientKey = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return false
  return BigInt(value) <= INT64_MAX
}

/**
 * A fresh client key from 63 random bits. `random` returns two unsigned
 * 32-bit integers; the default uses `crypto.getRandomValues`.
 */
export const newClientKey = (
  random: () => [number, number] = () => {
    const words = new Uint32Array(2)
    crypto.getRandomValues(words)
    return [words[0] ?? 0, words[1] ?? 0]
  },
): string => {
  for (;;) {
    const [high, low] = random()
    const value = (BigInt(high & 0x7fff_ffff) << 32n) | BigInt(low >>> 0)
    if (value > 0n) return value.toString()
  }
}

// ---------------------------------------------------------------------------
// Reference reducer: how a UI context applies patches and snapshots.
//
// The view store in `reactive` is the production consumer; this is the plain
// version of the same rules, used by tests on both sides and by `link` when
// it needs to track revisions.

export type ProtocolState = {
  revision: Revision
  rows: Map<RowKey, Row>
  lists: Map<SubId, RowKey[]>
  resources: Map<SubId, ResourceValue>
}

export const createProtocolState = (): ProtocolState => ({
  revision: 0,
  rows: new Map(),
  lists: new Map(),
  resources: new Map(),
})

/**
 * - `applied`: the patch's base was the current revision.
 * - `stale`: the patch is at or before the current revision (it was already
 *   covered by a snapshot). Ignore it.
 * - `gap`: a patch was missed. Send `resync` and wait for the snapshot.
 */
export type PatchOutcome = "applied" | "stale" | "gap"

export const classifyPatch = (state: Pick<ProtocolState, "revision">, patch: Patch): PatchOutcome => {
  if (patch.base === state.revision) return "applied"
  if (patch.revision <= state.revision) return "stale"
  return "gap"
}

/** Apply a patch in place when its base matches. Returns what happened. */
export const applyPatch = (state: ProtocolState, patch: Patch): PatchOutcome => {
  const outcome = classifyPatch(state, patch)
  if (outcome !== "applied") return outcome
  for (const change of patch.rows) {
    if (change.op === "upsert") state.rows.set(rowKeyOf(change.row), change.row)
    else state.rows.delete(rowKey(change.kind, change.id))
  }
  for (const change of patch.lists) {
    if (change.op === "replace") {
      state.lists.set(change.sub, change.keys.slice())
    } else {
      const keys = state.lists.get(change.sub)?.slice() ?? []
      keys.splice(change.index, change.remove, ...change.insert)
      state.lists.set(change.sub, keys)
    }
  }
  for (const change of patch.resources) state.resources.set(change.sub, change.value)
  state.revision = patch.revision
  return "applied"
}

/** Replace the whole state with a snapshot. */
export const applySnapshot = (state: ProtocolState, snapshot: Snapshot): void => {
  state.revision = snapshot.revision
  state.rows = new Map(snapshot.rows.map((row) => [rowKeyOf(row), row]))
  state.lists = new Map(snapshot.lists.map((list) => [list.sub, list.keys.slice()]))
  state.resources = new Map(snapshot.resources.map((change) => [change.sub, change.value]))
}

/** Forget a subscription's list and resource after `unsubscribe`. Rows go by patch. */
export const dropSubscription = (state: ProtocolState, sub: SubId): void => {
  state.lists.delete(sub)
  state.resources.delete(sub)
}
