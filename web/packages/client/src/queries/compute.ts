/**
 * Materialization of one query against the committed view of the replica
 * (see view.ts). Each query returns its rows, its ordered list, its resource
 * and the dependencies that decide whether a later change can affect it.
 */
import {
  rowKey,
  rowKeyOf,
  type ChatMediaFilter,
  type ChatRow,
  type AgentSettingsResource,
  type AgentWork,
  type ChatAgentsResource,
  type WaitingFile,
  type ComposeActivity,
  type CoreResource,
  type QueryDescriptor,
  type MessageRow,
  type MessageRowId,
  type NewReaction,
  type ResourceValue,
  type Row,
  type RowKey,
  type TxId,
  type WindowResource,
} from "@inline/core-protocol"
import { localMedia } from "@inline/core-protocol/media-sends"
import { messageId, type ChatID, type MessageID, type UserID } from "@inline/ids"
import type { DbResidentChange } from "../database"
import { compareMessagesByWindow } from "../database/message-window"
import {
  DbObjectKind,
  messageDraftKey,
  messageKey,
  type Chat,
  type Dialog,
  type Message,
  type MessageDraft,
  type User,
} from "../database/models"
import { getDialogId } from "../realtime/transactions/mappers"
import type { ReplicaView } from "./view"
import {
  certifiedRangeAt,
  coverageRanges,
  windowEdges,
} from "../database/history-coverage"
import {
  chatRow,
  dialogIdForChat,
  dialogRow,
  draftRow,
  isServerMessageId,
  keepMessages,
  messageRow,
  spaceRow,
  userRow,
} from "./rows"
import { sidebarTree, sortSidebar, type SidebarEntry, type SidebarNode } from "./sidebar"
import { chatMediaMatches } from "./chat-media"
import {
  compareFolders,
  compareGroups,
  compareMembers,
  compareParticipants,
  compareSpaces,
  displayName,
  folderRow,
  participantRow,
  settingsRow,
  spaceMemberRow,
  userGroupRow,
} from "./membership"

/** What a `roster` resource is about: a chat's participants, a space's members or a space's groups. */
export type RosterScope = "chat" | "space" | "groups"

/** What the materializer needs from a running account core. */
export type QueryAccount = {
  /** Committed state only. */
  readonly view: ReplicaView
  readonly userId: UserID
  /** Message keys in a chat's window (window membership is memory-only). */
  windowKeys(chatId: ChatID): readonly string[]
  /** Whether the chat's window reaches the chat's last message. */
  windowAtLatest(chatId: ChatID): boolean
  /** The session's client key for a message sent from this device, if any. */
  clientKeyFor(message: Message): string | undefined
  /**
   * Window state the replica does not track: what is loading, and whether an
   * older load found nothing below the window.
   */
  windowState(chatId: ChatID): Pick<WindowResource, "loading" | "failedEdge" | "replacedBy"> & {
    olderExhausted?: boolean
    /** The window is empty because the server refused its first page. */
    failed?: boolean
    /** The account cannot reach the chat, unless it is stored. */
    noAccess?: boolean
  }
  /** The draft for a chat, and the replica key it lives under. */
  draftFor(chatId: ChatID): { key: string; draft: MessageDraft | undefined }
  /**
   * Keys of the `newMessages` feed after a subscription's start, oldest
   * first. Absent: the account has no feed (the list stays empty).
   */
  newMessages?(since: number): readonly string[]
  /** The `newReactions` feed after a subscription's start, oldest first. */
  newReactions?(since: number): readonly NewReaction[]
  /**
   * A query needed these messages and they are not resident: the account
   * may read them from disk (once); their arrival recomputes the query.
   */
  wantMessages?(keys: readonly string[]): void
  /** A chat is on screen, stored or not: read it from the server once per session (pinned messages, title). */
  wantChat?(chatId: ChatID): void
  /** A bot's direct chat is on screen: ask whether the viewer may message it (`User.noAccess`), and who owns it. */
  wantBotAccess?(bot: User): void
  /** A chat's participants, or a space's members or groups, are listed: fetch what the device does not hold, or may hold an old copy of. */
  wantRoster?(scope: RosterScope, id: string): void
  /** Fetch state of such a list. */
  roster?(scope: RosterScope, id: string): { loading: boolean; failed: boolean }
  /** The resource of a subscription the host answers itself (media, search), by its handle. */
  handleResource?(handle: number): ResourceValue | undefined
  /** Whether reactions notify; not in the stored settings row. */
  reactionNotifications?(): boolean | undefined
  /** What agents do in a chat on screen; reading it asks the server once per connection. */
  agentWorkIn?(chatId: ChatID): readonly AgentWork[]
  /** An agent's settings in a chat on screen; reading them asks the agent once per connection. */
  agentSettingsIn?(chatId: ChatID, botUserId: UserID): AgentSettingsResource
  /** The agents of a chat on screen; reading them asks the server once per connection. */
  chatAgentsIn?(chatId: ChatID): ChatAgentsResource
  suggestionIn?(chatId: ChatID): string | undefined
  /** The files that wait in composers. Undefined until they are read. */
  waitingFiles?(): WaitingFile[] | undefined
  /** Live compose activity in one chat or every chat. */
  composeActivities?(chatId?: ChatID): readonly ComposeActivity[]
  /** A media send's attachment, by the message's random ID (for `MessageRow.upload`). */
  localUpload?(message: Message): MessageRow["upload"]
  /** The UI's transaction ID of a send from this device still in the outbox (`MessageRow.tx`). */
  sendTx?(message: Message): TxId | undefined
  /** The threads the server named for a `relatedThreads` subscription, and its paging state, by its handle. */
  relatedThreadsState?(handle: number):
    | { listed: ReadonlySet<ChatID>; arriving?: ReadonlySet<ChatID> | undefined; resource: Extract<ResourceValue, { kind: "relatedThreads" }> }
    | undefined
  /** A `chatMedia` subscription's server pages and paging state, by its handle. */
  chatMediaState?(handle: number):
    | { listedKeys: ReadonlySet<string>; resource: Extract<ResourceValue, { kind: "chatMedia" }> }
    | undefined
}

export type QueryEnv = {
  core: CoreResource
  /** Null while signed out or starting: queries other than `core` are empty. */
  account: QueryAccount | null
}

/** Per-subscription facts captured when it opened. */
export type SubscriptionFacts = {
  /** The read boundary at open time, for `chatWindow`. */
  unreadBoundary?: MessageID
  /** The messages this `chatWindow` still wants, when its rows are also another window's and stay in memory. */
  keep?: { from?: MessageID; to?: MessageID }
  /** For `newMessages` and `newReactions`: the feed sequence the subscription started at. */
  since?: number
  /** For queries the host answers itself (media, search): the handle of their state. */
  handle?: number
}

export type QueryDeps = {
  /** The IDs of every object read by ID, by kind. */
  refs: Map<DbObjectKind, Set<string>>
  /** Kinds where any change can affect the result. */
  kinds: Set<DbObjectKind>
  /** Chats where any message change can affect the result. */
  messageChats: Set<ChatID>
  /** Whether host state (phase, connection, storage) feeds the result. */
  core: boolean
}

export type QueryResult = {
  /** Every row the subscription holds: list rows and the rows they need. */
  rows: ReadonlyMap<RowKey, Row>
  /** The ordered list, for list queries. */
  keys?: RowKey[]
  resource?: ResourceValue
  deps: QueryDeps
}

const noRows: ReadonlyMap<RowKey, Row> = new Map()

const emptyDeps = (): QueryDeps => ({
  refs: new Map(),
  kinds: new Set(),
  messageChats: new Set(),
  core: false,
})

/** The chat ID of a message key (`${chatId}:${messageId}`). */
export const chatIdOfMessageKey = (key: string): ChatID =>
  key.slice(0, key.indexOf(":")) as ChatID

export const affects = (deps: QueryDeps, change: DbResidentChange): boolean => {
  if (deps.kinds.has(change.kind)) return true
  if (deps.refs.get(change.kind)?.has(String(change.id))) return true
  return (
    change.kind === DbObjectKind.Message &&
    deps.messageChats.has(chatIdOfMessageKey(String(change.id)))
  )
}

/** A row with its key. */
type KeyedRow<R extends Row = Row> = { key: RowKey; row: R }

const keyed = <R extends Row>(row: R): KeyedRow<R> => ({ key: rowKeyOf(row), row })

/**
 * Rows by stored object. Committed objects are immutable snapshots, so a row
 * built once is used until the object changes, and an unchanged row is the
 * same object in every recompute. The sidebar maps every open chat each time
 * one of them changes: its cost is then the rows that changed, not the list.
 */
const rowsOf = <O extends object, R extends Row>(build: (object: O) => R) => {
  const rows = new WeakMap<O, KeyedRow<R>>()
  return (object: O): KeyedRow<R> => {
    let built = rows.get(object)
    if (!built) rows.set(object, (built = keyed(build(object))))
    return built
  }
}

const userRowOf = rowsOf(userRow)
const dialogRowOf = rowsOf(dialogRow)
const spaceRowOf = rowsOf(spaceRow)

/** Chat rows by stored chat, until the chat or its last message's row ID changes. */
const chatRows = new WeakMap<Chat, { last: MessageRowId | undefined; built: KeyedRow<ChatRow> }>()

const chatRowOf = (chat: Chat, last: MessageRowId | undefined): KeyedRow<ChatRow> => {
  const cached = chatRows.get(chat)
  if (cached && cached.last === last) return cached.built
  const built = keyed(chatRow(chat, last))
  chatRows.set(chat, { last, built })
  return built
}

/** Message rows by stored message, until the message or what the account adds to it changes. */
const messageRows = new WeakMap<
  Message,
  {
    clientKey: string | undefined
    me: UserID
    built: KeyedRow<MessageRow>
    upload: MessageRow["upload"]
    tx: TxId | undefined
  }
>()

const messageRowOf = (message: Message, account: QueryAccount): KeyedRow<MessageRow> => {
  const clientKey = account.clientKeyFor(message)
  const me = account.userId
  const upload = account.localUpload?.(message)
  const tx = account.sendTx?.(message)
  const cached = messageRows.get(message)
  if (cached && cached.clientKey === clientKey && cached.me === me && cached.upload === upload && cached.tx === tx) {
    return cached.built
  }
  let row = messageRow(message, clientKey, me)
  if (upload) {
    const media = localMedia(upload.attachment)
    row = { ...row, ...(media && !row.media ? { media } : {}), upload }
  }
  if (tx && row.state !== "sent") row = { ...row, tx }
  const built = keyed(row)
  messageRows.set(message, { clientKey, me, built, upload, tx })
  return built
}

class Collector {
  readonly deps = emptyDeps()
  private readonly rows = new Map<RowKey, Row>()

  constructor(private readonly view: ReplicaView) {}

  /** The result depends on this object, stored or not. */
  needs(kind: DbObjectKind, id: string) {
    let ids = this.deps.refs.get(kind)
    if (!ids) this.deps.refs.set(kind, (ids = new Set()))
    ids.add(id)
  }

  add({ key, row }: KeyedRow): RowKey {
    this.rows.set(key, row)
    return key
  }

  chat(id: ChatID): Chat | undefined {
    this.needs(DbObjectKind.Chat, id)
    return this.view.get(DbObjectKind.Chat, id)
  }

  addUser(id: UserID | undefined) {
    if (!id) return undefined
    this.needs(DbObjectKind.User, id)
    const user = this.view.get(DbObjectKind.User, id)
    return user ? this.add(userRowOf(user)) : undefined
  }

  message(key: string): Message | undefined {
    this.needs(DbObjectKind.Message, key)
    return this.view.get(DbObjectKind.Message, key)
  }

  /**
   * A chat's row, with the row ID of its last message when that message is
   * on the device. Every query builds chat rows here, so a chat row is the
   * same whichever subscription computed it. Returns the last message too.
   */
  chatWithLast(
    account: QueryAccount,
    chat: Chat,
  ): { key: RowKey; last: Message | undefined; lastKey: string | undefined } {
    const lastKey = chat.lastMsgId != null ? messageKey(chat.id, chat.lastMsgId) : undefined
    const last = lastKey ? this.message(lastKey) : undefined
    const key = this.add(chatRowOf(chat, last ? messageRowOf(last, account).row.id : undefined))
    return { key, last, lastKey }
  }

  /** A message row (through the account's identity), and the rows of its sender and of who reacted or acked. */
  addMessage(account: QueryAccount, message: Message): RowKey {
    const entry = messageRowOf(message, account)
    const key = this.add(entry)
    this.addUser(message.fromId)
    for (const reaction of entry.row.reactions ?? []) for (const userId of reaction.userIds ?? []) this.addUser(userId)
    for (const userId of entry.row.acks?.userIds ?? []) this.addUser(userId)
    return key
  }

  result(keys?: RowKey[], resource?: ResourceValue): QueryResult {
    return {
      rows: this.rows,
      ...(keys ? { keys } : {}),
      ...(resource ? { resource } : {}),
      deps: this.deps,
    }
  }
}

const rosterResource = (complete: boolean, fetch: { loading: boolean; failed: boolean } | undefined): ResourceValue => ({
  kind: "roster",
  complete,
  loading: fetch?.loading ?? false,
  ...(fetch?.failed ? { failed: true } : {}),
})

const emptyList = (): QueryResult => ({ rows: noRows, keys: [], deps: emptyDeps() })

export const computeQuery = (
  query: QueryDescriptor,
  env: QueryEnv,
  facts: SubscriptionFacts = {},
): QueryResult => {
  if (query.kind === "core") {
    return { rows: noRows, resource: env.core, deps: { ...emptyDeps(), core: true } }
  }
  const account = env.account
  if (!account) {
    if (query.kind === "chatWindow") {
      return { ...emptyList(), resource: emptyWindow() }
    }
    if (query.kind === "chatParticipants" || query.kind === "spaceMembers" || query.kind === "userGroups") {
      return { ...emptyList(), resource: { kind: "roster", complete: false, loading: false } }
    }
    if (query.kind === "composeActions") {
      return { ...emptyList(), resource: { kind: "compose", activities: [] } }
    }
    if (query.kind === "newReactions") {
      return { ...emptyList(), resource: { kind: "newReactions", reactions: [] } }
    }
    if (query.kind === "composeSuggestion") {
      return { rows: noRows, deps: emptyDeps(), resource: { kind: "composeSuggestion" } }
    }
    if (query.kind === "waitingFiles") return { rows: noRows, deps: emptyDeps() }
    if (query.kind === "agentWork") {
      return { ...emptyList(), resource: { kind: "agentWork", work: [] } }
    }
    if (query.kind === "agentSettings") return emptyList()
    if (query.kind === "chatAgents") {
      return { ...emptyList(), resource: { kind: "chatAgents", agents: [] } }
    }
    if (query.kind === "media") {
      return { rows: noRows, deps: emptyDeps(), resource: { kind: "media", state: "absent" } }
    }
    if (query.kind === "chatMedia") {
      return { ...emptyList(), resource: { kind: "chatMedia", loading: false, hasMore: false, fetched: false } }
    }
    if (query.kind === "relatedThreads") {
      return { ...emptyList(), resource: { kind: "relatedThreads", loading: false, hasMore: false, fetched: false } }
    }
    if (query.kind === "searchServerMessages" || query.kind === "searchUsers" || query.kind === "searchAllMessages") {
      return {
        rows: noRows,
        deps: emptyDeps(),
        resource: { kind: "remoteSearch", status: "failed", reason: "unavailable" },
      }
    }
    if (handledQuery(query)) {
      return { rows: noRows, deps: emptyDeps(), resource: { kind: "search", status: "failed", reason: "unavailable" } }
    }
    return emptyList()
  }
  const view = account.view
  const collect = new Collector(view)

  switch (query.kind) {
    case "me": {
      const key = collect.addUser(account.userId)
      return collect.result(key ? [key] : [])
    }
    case "user": {
      const key = collect.addUser(query.userId)
      const dialogId = getDialogId({ peerUserId: query.userId })
      collect.needs(DbObjectKind.Dialog, dialogId)
      const dialog = view.get(DbObjectKind.Dialog, dialogId)
      return collect.result([...(key ? [key] : []), ...(dialog ? [collect.add(dialogRowOf(dialog))] : [])])
    }
    case "chat": {
      const chat = collect.chat(query.chatId)
      // Also when it is not here (a reply thread, a link): nothing else brings its title.
      account.wantChat?.(query.chatId)
      if (!chat) return collect.result([])
      const key = collect.chatWithLast(account, chat).key
      // The chat's dialog, when the account has one: not in the list.
      const dialogId = dialogIdForChat(chat)
      collect.needs(DbObjectKind.Dialog, dialogId)
      const dialog = view.get(DbObjectKind.Dialog, dialogId)
      if (dialog) collect.add(dialogRowOf(dialog))
      if (chat.peerUserId) {
        collect.addUser(chat.peerUserId)
        const peer = view.get(DbObjectKind.User, chat.peerUserId)
        if (peer?.bot) {
          account.wantBotAccess?.(peer)
          collect.addUser(peer.noAccess?.ownerUserId)
        }
      }
      // Where it lives, for the header's second line: a chat opened from a search or a link is in no sidebar.
      if (chat.spaceId) addSpace(collect, view, chat.spaceId)
      if (chat.parentChatId) addParent(collect, account, chat.parentChatId)
      // The pins, for the pinned bar, which goes through them one by one.
      const missing: string[] = []
      for (const pinned of chat.pinnedMessageIds ?? []) {
        const pinnedKey = messageKey(chat.id, pinned)
        const message = collect.message(pinnedKey)
        if (message) collect.addMessage(account, message)
        else missing.push(pinnedKey)
      }
      if (missing.length > 0) account.wantMessages?.(missing)
      // A reply thread shows the message it replies to (Mac `ReplyThreadAnchor`).
      if (chat.parentChatId != null && chat.parentMessageId != null) {
        const parentKey = messageKey(chat.parentChatId, chat.parentMessageId)
        const parent = collect.message(parentKey)
        if (parent) collect.addMessage(account, parent)
        else account.wantMessages?.([parentKey])
      }
      return collect.result([key])
    }
    case "draft": {
      // The draft's key depends on the chat's peer.
      collect.chat(query.chatId)
      const { key, draft } = account.draftFor(query.chatId)
      collect.needs(DbObjectKind.MessageDraft, key)
      return collect.result(draft ? [collect.add(keyed(draftRow(query.chatId, draft)))] : [])
    }
    case "message": {
      const wanted = messageKey(query.chatId, query.messageId)
      const message = collect.message(wanted)
      if (message) return collect.result([collect.addMessage(account, message)])
      account.wantMessages?.([wanted])
      return collect.result([])
    }
    case "sidebar":
      return sidebar(collect, account, query.mode, query.spaceId, query.sort === "activity")
    case "newMessages":
      return newMessages(collect, account, facts)
    case "newReactions":
      return newReactions(collect, account, facts)
    case "chatWindow":
      return chatWindow(collect, account, query.chatId, facts)
    case "chatParticipants":
      return chatParticipants(collect, account, query.chatId)
    case "spaceMembers":
      return spaceMembers(collect, account, query.spaceId)
    case "userGroups": {
      collect.deps.kinds.add(DbObjectKind.UserGroup)
      const groups = view
        .all(DbObjectKind.UserGroup)
        .filter((group) => group.spaceId === query.spaceId && !group.unlisted)
        .sort(compareGroups)
      collect.needs(DbObjectKind.Space, query.spaceId)
      const complete = view.get(DbObjectKind.Space, query.spaceId)?.groupsKnown === true
      account.wantRoster?.("groups", query.spaceId)
      return collect.result(
        groups.map((group) => collect.add(keyed(userGroupRow(group)))),
        rosterResource(complete, account.roster?.("groups", query.spaceId)),
      )
    }
    case "spaces": {
      collect.deps.kinds.add(DbObjectKind.Space)
      const spaces = view.all(DbObjectKind.Space).sort(compareSpaces)
      return collect.result(spaces.map((space) => collect.add(spaceRowOf(space))))
    }
    case "userSettings": {
      collect.deps.kinds.add(DbObjectKind.UserSettings)
      const settings = view.get(DbObjectKind.UserSettings, "0")
      return collect.result(settings ? [collect.add(keyed(settingsRow(settings, account.reactionNotifications?.())))] : [])
    }
    case "dialogFolders": {
      collect.deps.kinds.add(DbObjectKind.DialogFolder)
      const folders = view.all(DbObjectKind.DialogFolder).sort(compareFolders)
      return collect.result(folders.map((folder) => collect.add(keyed(folderRow(folder)))))
    }
    case "composeActions": {
      const activities = (account.composeActivities?.(query.chatId) ?? []).slice()
      const keys: RowKey[] = []
      const seen = new Set<string>()
      for (const activity of activities) {
        if (seen.has(activity.userId)) continue
        seen.add(activity.userId)
        const key = collect.addUser(activity.userId)
        if (key) keys.push(key)
      }
      return collect.result(keys, { kind: "compose", activities })
    }
    case "composeSuggestion": {
      const text = account.suggestionIn?.(query.chatId)
      return { rows: noRows, deps: emptyDeps(), resource: { kind: "composeSuggestion", ...(text !== undefined ? { text } : {}) } }
    }
    case "waitingFiles": {
      const files = account.waitingFiles?.()
      return { rows: noRows, deps: emptyDeps(), ...(files ? { resource: { kind: "waitingFiles", files } } : {}) }
    }
    case "agentWork": {
      const work = (account.agentWorkIn?.(query.chatId) ?? []).slice()
      const keys = work.flatMap(({ botUserId }) => collect.addUser(botUserId) ?? [])
      return collect.result(keys, { kind: "agentWork", work })
    }
    case "agentSettings": {
      // The thread's own agent is in its row.
      collect.chat(query.chatId)
      const key = collect.addUser(query.botUserId)
      return collect.result(key ? [key] : [], account.agentSettingsIn?.(query.chatId, query.botUserId))
    }
    case "chatAgents": {
      const resource = account.chatAgentsIn?.(query.chatId) ?? { kind: "chatAgents", agents: [] }
      return collect.result(resource.agents.flatMap(({ botUserId }) => collect.addUser(botUserId) ?? []), resource)
    }
    case "media":
    case "searchMessages":
    case "findInChat":
    case "countMessages":
    case "searchServerMessages":
    case "searchUsers":
    case "searchAllMessages": {
      const resource = facts.handle != null ? account.handleResource?.(facts.handle) : undefined
      return collect.result(undefined, resource)
    }
    case "chatMedia":
      return chatMedia(collect, account, query.chatId, query.filter, facts)
    case "relatedThreads":
      return relatedThreads(collect, account, query.chatId, facts)
  }
}

/** Queries whose state the host keeps per subscription (no rows). */
export const handledQuery = (query: QueryDescriptor): boolean =>
  query.kind === "media" ||
  query.kind === "searchMessages" ||
  query.kind === "findInChat" ||
  query.kind === "countMessages" ||
  query.kind === "searchServerMessages" ||
  query.kind === "searchUsers" ||
  query.kind === "searchAllMessages" ||
  query.kind === "chatMedia" ||
  query.kind === "relatedThreads"

/** Newest first by server message ID. */
const byMessageIdDesc = (left: Message, right: Message) => {
  const a = BigInt(left.messageId)
  const b = BigInt(right.messageId)
  return a > b ? -1 : a < b ? 1 : 0
}

/**
 * A chat's shared media, files, voice or links, newest first: the device's
 * resident messages that match, and every message this subscription's disk
 * reads or server pages named (read from disk once when not resident).
 */
const chatMedia = (
  collect: Collector,
  account: QueryAccount,
  chatId: ChatID,
  filter: ChatMediaFilter,
  facts: SubscriptionFacts,
): QueryResult => {
  collect.deps.messageChats.add(chatId)
  const state = facts.handle != null ? account.chatMediaState?.(facts.handle) : undefined
  const found = new Map<string, Message>()
  for (const message of account.view.all(DbObjectKind.Message)) {
    if (message.chatId !== chatId || !isServerMessageId(message.messageId)) continue
    if (chatMediaMatches(message, filter)) found.set(message.id, message)
  }
  const missing: string[] = []
  for (const key of state?.listedKeys ?? []) {
    if (found.has(key)) continue
    const message = account.view.get(DbObjectKind.Message, key)
    // A listed message deleted since is gone from the replica: left out.
    if (message) {
      if (chatMediaMatches(message, filter)) found.set(key, message)
    } else {
      missing.push(key)
    }
  }
  if (missing.length > 0) account.wantMessages?.(missing)
  const keys: RowKey[] = []
  for (const message of Array.from(found.values()).sort(byMessageIdDesc)) {
    keys.push(collect.addMessage(account, message))
  }
  return collect.result(
    keys,
    state?.resource ?? { kind: "chatMedia", loading: false, hasMore: false, fetched: false },
  )
}

/**
 * A chat's threads (see `host/related-threads.ts`). Those started in it are
 * the device's and the server's, latest activity first, as on the Mac. Which
 * ones a person is in only the server knows: a direct chat has the server's,
 * as it orders them.
 */
const relatedThreads = (
  collect: Collector,
  account: QueryAccount,
  chatId: ChatID,
  facts: SubscriptionFacts,
): QueryResult => {
  const view = account.view
  const state = facts.handle != null ? account.relatedThreadsState?.(facts.handle) : undefined
  const listed = Array.from(state?.listed ?? []).flatMap((id) => collect.chat(id) ?? [])
  let threads = listed
  if (collect.chat(chatId)?.peerUserId === undefined) {
    collect.deps.kinds.add(DbObjectKind.Chat)
    const here = view.all(DbObjectKind.Chat).filter((chat) => chat.parentChatId === chatId && !state?.arriving?.has(chat.id))
    threads = Array.from(new Set([...listed, ...here])).sort(byActivityDesc)
  }
  const missing: string[] = []
  const keys = threads.map((thread) => {
    const { key, last, lastKey } = collect.chatWithLast(account, thread)
    if (last) collect.addMessage(account, last)
    else if (lastKey) missing.push(lastKey)
    const dialogId = dialogIdForChat(thread)
    collect.needs(DbObjectKind.Dialog, dialogId)
    const dialog = view.get(DbObjectKind.Dialog, dialogId)
    if (dialog) collect.add(dialogRowOf(dialog))
    if (thread.spaceId) addSpace(collect, view, thread.spaceId)
    return key
  })
  if (missing.length > 0) account.wantMessages?.(missing)
  return collect.result(keys, state?.resource ?? { kind: "relatedThreads", loading: false, hasMore: false, fetched: false })
}

const byActivityDesc = (left: Chat, right: Chat) =>
  (right.date ?? 0) - (left.date ?? 0) || (BigInt(left.id) > BigInt(right.id) ? -1 : 1)

/**
 * A chat's direct participants: group grants first by name, then members
 * by display name and user ID, each with its user row.
 */
const chatParticipants = (collect: Collector, account: QueryAccount, chatId: ChatID): QueryResult => {
  const view = account.view
  collect.deps.kinds.add(DbObjectKind.ChatParticipant)
  collect.deps.kinds.add(DbObjectKind.ChatParticipantGroup)
  collect.deps.kinds.add(DbObjectKind.UserGroup)
  const chat = collect.chat(chatId)
  const keys: RowKey[] = []
  const groups = view
    .all(DbObjectKind.ChatParticipantGroup)
    .filter((grant) => grant.chatId === chatId)
    .flatMap((grant) => {
      const group = view.get(DbObjectKind.UserGroup, grant.groupId)
      return group ? [group] : []
    })
    .sort(compareGroups)
  for (const group of groups) keys.push(collect.add(keyed(userGroupRow(group))))
  const participants = view
    .all(DbObjectKind.ChatParticipant)
    .filter((participant) => participant.chatId === chatId)
    .map((participant) => {
      collect.needs(DbObjectKind.User, participant.userId)
      const user = view.get(DbObjectKind.User, participant.userId)
      return { participant, userId: participant.userId, name: displayName(user) }
    })
    .sort(compareParticipants)
  for (const { participant } of participants) {
    keys.push(collect.add(keyed(participantRow(participant))))
    collect.addUser(participant.userId)
  }
  // The people come after the chat: without it there is nothing to keep them with.
  if (!chat) account.wantChat?.(chatId)
  account.wantRoster?.("chat", chatId)
  return collect.result(keys, rosterResource(chat?.participantRosterComplete === true, account.roster?.("chat", chatId)))
}

/** A space's members: the account first, then by join date. */
const spaceMembers = (collect: Collector, account: QueryAccount, spaceId: string): QueryResult => {
  const view = account.view
  collect.deps.kinds.add(DbObjectKind.SpaceMember)
  collect.needs(DbObjectKind.Space, spaceId)
  const space = view.get(DbObjectKind.Space, spaceId)
  const members = view
    .all(DbObjectKind.SpaceMember)
    .filter((member) => member.spaceId === spaceId)
    .sort(compareMembers(account.userId))
  const keys: RowKey[] = []
  for (const member of members) {
    keys.push(collect.add(keyed(spaceMemberRow(member))))
    collect.addUser(member.userId)
  }
  account.wantRoster?.("space", spaceId)
  return collect.result(keys, rosterResource(space?.memberRosterComplete === true, account.roster?.("space", spaceId)))
}

/**
 * The sidebar: ordered dialog rows, each with what its row view shows (the
 * Mac `ChatListItemSnapshot`): the chat, the peer user, the last message and
 * its sender, the draft, the space and, for a reply thread, the parent chat.
 * The inbox has the account's folders between them, and says which row each
 * nested one is under (`sidebarTree`).
 *
 * It recomputes on any dialog, chat or draft change and on a change to a
 * listed last message, and diffs: a new last message in one chat sends that
 * chat's message, chat and dialog rows, and a list splice only when the
 * order changed.
 */
const sidebar = (
  collect: Collector,
  account: QueryAccount,
  mode: Extract<QueryDescriptor, { kind: "sidebar" }>["mode"],
  spaceId: Extract<QueryDescriptor, { kind: "sidebar" }>["spaceId"],
  byActivity: boolean,
): QueryResult => {
  const view = account.view
  collect.deps.kinds.add(DbObjectKind.Dialog)
  collect.deps.kinds.add(DbObjectKind.Chat)
  const entries: SidebarEntry[] = view.all(DbObjectKind.Dialog).map((dialog) => {
    const chat = view.get(DbObjectKind.Chat, dialog.chatId)
    return { dialog, chat, activity: chat?.date ?? 0 }
  })
  const keys: RowKey[] = []
  const missing: string[] = []
  const listed = sortSidebar(entries, mode, spaceId, byActivity)
  const parents: Record<RowKey, RowKey> = {}
  let nodes: readonly SidebarNode[] = listed.map((entry) => ({ key: rowKey("dialog", entry.dialog.id), entry }))
  if (mode === "inbox") {
    // A space lists its chats without the folders, which are the account's, as on the Mac.
    if (spaceId == null) collect.deps.kinds.add(DbObjectKind.DialogFolder)
    nodes = sidebarTree(listed, spaceId == null ? view.all(DbObjectKind.DialogFolder).sort(compareFolders) : [], byActivity)
  }
  for (const node of nodes) {
    if (node.parent) parents[node.key] = node.parent
    if ("folder" in node) {
      keys.push(collect.add(keyed(folderRow(node.folder))))
      continue
    }
    const { dialog, chat } = node.entry
    keys.push(collect.add(dialogRowOf(dialog)))
    collect.addUser(dialog.peerUserId ?? chat?.peerUserId)
    const draftKey = draftKeyFor(dialog, chat)
    collect.needs(DbObjectKind.MessageDraft, draftKey)
    const draft = view.get(DbObjectKind.MessageDraft, draftKey)
    if (draft) collect.add(keyed(draftRow(dialog.chatId, draft)))
    if (!chat) continue
    const { last, lastKey } = collect.chatWithLast(account, chat)
    if (last) collect.addMessage(account, last)
    else if (lastKey) missing.push(lastKey)
    const space = chat.spaceId ?? dialog.spaceId
    if (space) addSpace(collect, view, space)
    if (chat.parentChatId) addParent(collect, account, chat.parentChatId)
  }
  if (missing.length > 0) account.wantMessages?.(missing)
  return collect.result(keys, mode === "inbox" ? { kind: "sidebar", parents } : undefined)
}

/** A thread's parent chat, with its peer for the title of a direct chat. */
const addParent = (collect: Collector, account: QueryAccount, id: ChatID) => {
  const parent = collect.chat(id)
  if (!parent) return
  collect.chatWithLast(account, parent)
  collect.addUser(parent.peerUserId)
}

/** A chat's draft key without scanning dialogs (see `host/drafts.ts`). */
const draftKeyFor = (dialog: Dialog, chat: Chat | undefined) => {
  const peerUserId = chat?.peerUserId ?? dialog.peerUserId
  return messageDraftKey(
    peerUserId
      ? { peerKind: "user", peerUserId }
      : { peerKind: "chat", peerThreadId: dialog.chatId },
  )
}

const addSpace = (collect: Collector, view: ReplicaView, id: string) => {
  collect.needs(DbObjectKind.Space, id)
  const space = view.get(DbObjectKind.Space, id)
  if (space) collect.add(spaceRowOf(space))
}

/**
 * The `newMessages` feed after the subscription's start (see
 * `host/new-messages.ts`), each message with its chat, dialog, sender,
 * space, parent chats with their dialogs (a thread without a notification
 * setting takes theirs), and the replied-to message and thread anchor (so a
 * UI can tell a reply to the user). Those two are asked for when the device
 * does not hold them, and join the result when they arrive.
 */
const newMessages = (
  collect: Collector,
  account: QueryAccount,
  facts: SubscriptionFacts,
): QueryResult => {
  const keys: RowKey[] = []
  const missing: string[] = []
  const answered = (key: string) => {
    const message = collect.message(key)
    if (message) collect.addMessage(account, message)
    else missing.push(key)
  }
  const feed = account.newMessages?.(facts.since ?? 0) ?? []
  const dialogs = dialogsByChat(collect, account, feed.length > 0)
  for (const messageKeyValue of feed) {
    const message = collect.message(messageKeyValue)
    if (!message) continue
    keys.push(collect.addMessage(account, message))
    if (message.replyToMsgId) answered(messageKey(message.chatId, message.replyToMsgId))
    const chat = addNotifiedChat(collect, account, message.chatId, dialogs)
    if (chat?.parentChatId && chat.parentMessageId) answered(messageKey(chat.parentChatId, chat.parentMessageId))
  }
  if (missing.length > 0) account.wantMessages?.(missing)
  return collect.result(keys)
}

/** The `newReactions` feed after the subscription's start (see `host/new-reactions.ts`). */
const newReactions = (collect: Collector, account: QueryAccount, facts: SubscriptionFacts): QueryResult => {
  const feed = account.newReactions?.(facts.since ?? 0) ?? []
  const dialogs = dialogsByChat(collect, account, feed.length > 0)
  const keys = new Set<RowKey>()
  const reactions = feed.filter((reaction) => {
    const message = collect.message(messageKey(reaction.chatId, reaction.messageId))
    if (!message) return false
    keys.add(collect.addMessage(account, message))
    collect.addUser(reaction.userId)
    addNotifiedChat(collect, account, reaction.chatId, dialogs)
    return true
  })
  return collect.result([...keys], { kind: "newReactions", reactions })
}

const dialogsByChat = (collect: Collector, account: QueryAccount, needed: boolean): ReadonlyMap<ChatID, Dialog> => {
  if (!needed) return new Map()
  collect.deps.kinds.add(DbObjectKind.Dialog)
  return new Map(account.view.all(DbObjectKind.Dialog).map((dialog) => [dialog.chatId, dialog]))
}

/** The chat a notification is for: its row, dialog and space, and every parent chat up to the root with its dialog. */
const addNotifiedChat = (collect: Collector, account: QueryAccount, chatId: ChatID, dialogs: ReadonlyMap<ChatID, Dialog>): Chat | undefined => {
  const seen = new Set<ChatID>()
  for (let id: ChatID | undefined = chatId; id && !seen.has(id); id = collect.chat(id)?.parentChatId) {
    seen.add(id)
    const dialog = dialogs.get(id)
    if (dialog) collect.add(dialogRowOf(dialog))
    const chat = collect.chat(id)
    if (chat) collect.chatWithLast(account, chat)
  }
  const chat = collect.chat(chatId)
  if (chat?.spaceId) addSpace(collect, account.view, chat.spaceId)
  return chat
}

const emptyWindow = (): WindowResource => ({
  kind: "window",
  hasOlder: false,
  hasNewer: false,
  atLatest: true,
  loading: "none",
})

/**
 * Window order: by date, and within one second the server's messages before
 * this device's sends (a send is newer than anything the server had when it
 * was made), sends in the order they were made. Temporary IDs are negative
 * and count down (`generateTempId`), so the newer send has the lower ID.
 * Without this, a send made in the same second as the latest message showed
 * above it until the server's ID moved it below.
 */
const compareWindowRows = (left: Message, right: Message): number => {
  const byDate = (left.date ?? 0) - (right.date ?? 0)
  if (byDate !== 0) return byDate
  const leftLocal = !isServerMessageId(left.messageId)
  const rightLocal = !isServerMessageId(right.messageId)
  if (leftLocal !== rightLocal) return leftLocal ? 1 : -1
  return leftLocal ? -compareMessagesByWindow(left, right) : compareMessagesByWindow(left, right)
}

const chatWindow = (
  collect: Collector,
  account: QueryAccount,
  chatId: ChatID,
  facts: SubscriptionFacts,
): QueryResult => {
  collect.deps.messageChats.add(chatId)
  // The edges compare the window with the chat's last message and its
  // certified history (invariant 5).
  const chat = collect.chat(chatId)
  collect.needs(DbObjectKind.HistoryCoverage, chatId)
  const coverage = account.view.get(DbObjectKind.HistoryCoverage, chatId)
  let messages: Message[] = []
  for (const key of account.windowKeys(chatId)) {
    // A key whose message has not committed yet is left out until it has.
    const message = account.view.get(DbObjectKind.Message, key)
    if (message) messages.push(message)
  }
  const kept = facts.keep && keepMessages(messages, facts.keep)
  if (kept) messages = kept
  messages.sort(compareWindowRows)
  const keys: RowKey[] = []
  for (const message of messages) {
    keys.push(collect.addMessage(account, message))
  }
  const state = account.windowState(chatId)
  const serverIds = messages
    .filter((message) => isServerMessageId(message.messageId))
    .map((message) => BigInt(message.messageId))
  const edges = windowEdges({
    ranges: coverageRanges(coverage),
    ...(serverIds.length > 0
      ? {
          oldest: serverIds.reduce((a, b) => (a < b ? a : b)),
          newest: serverIds.reduce((a, b) => (a > b ? a : b)),
        }
      : {}),
    ...(chat?.lastMsgId != null ? { lastMsgId: BigInt(chat.lastMsgId) } : {}),
    ...(state.olderExhausted && !(kept && facts.keep?.from) ? { olderExhausted: true } : {}),
  })
  const oldestId = serverIds.length > 0 ? serverIds.reduce((a, b) => (a < b ? a : b)) : undefined
  const newestId = serverIds.length > 0 ? serverIds.reduce((a, b) => (a > b ? a : b)) : undefined
  // The newest ID up to which the window's history is known contiguous: the
  // end of the certified run holding its oldest row, capped at its newest.
  const run = oldestId == null ? undefined : certifiedRangeAt(coverageRanges(coverage), oldestId)
  const certifiedThrough =
    run && newestId != null ? messageId(run[1] < newestId ? run[1] : newestId) : undefined
  const resource: WindowResource = {
    kind: "window",
    // TODO(contract): certifiedThrough. Not in `WindowResource` yet; the
    // rich-content agent is adding it to `core-protocol`.
    ...(certifiedThrough ? ({ certifiedThrough } as object) : {}),
    hasOlder: edges.hasOlder,
    hasNewer: edges.hasNewer,
    atLatest: edges.atLatest,
    loading: state.loading,
    ...(state.failed ? { failed: true as const } : {}),
    ...(chat ? {} : state.replacedBy ? { replacedBy: state.replacedBy } : state.noAccess ? { noAccess: true as const } : {}),
    ...(state.failedEdge ? { failedEdge: state.failedEdge } : {}),
    ...(facts.unreadBoundary ? { unreadBoundary: facts.unreadBoundary } : {}),
  }
  return collect.result(keys, resource)
}
