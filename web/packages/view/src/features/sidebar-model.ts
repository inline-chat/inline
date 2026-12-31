/**
 * The sidebar's model: the `sidebar` query for one mode, as an ordered list
 * of item keys and a computed per item, so a change to one chat re-renders
 * one row and a change in order re-renders no row.
 *
 * The core orders the list (feature-map rules 6 and 7); this model only holds
 * an order that follows the newest message while the list is in use
 * (`holdOrder`). The inbox is a tree: a folder has its chats below it, a chat
 * its reply threads. Which of them are closed is this device's own, and `rows`
 * leaves out what is under those. The `sidebar` query carries, with each dialog, every row its
 * item reads (chat, peer, last message and its sender, draft, space, parent
 * chat), so every item has its preview from the first result.
 */

import {
  receivedMessageRowId,
  rowKey,
  type ChatRow,
  type CoreEndpoint,
  type DialogRow,
  type DraftRow,
  type FolderRow,
  type MessageRow,
  type QueryDescriptor,
  type Revision,
  type RowKey,
  type SidebarNeighbor,
  type SubId,
  type UserRow,
} from "@inline/core-protocol"
import type { ChatID, DialogID, SpaceID, UserID } from "@inline/ids"
import { messagePreview, previewText, userShortName } from "@inline/chat-ui"
import {
  batch,
  browserClock,
  computed,
  effect,
  plainEqual,
  sameKeys,
  signal,
  untracked,
  type Clock,
  type ReadSignal,
  type Signal,
  type StoreClient,
  type SubscriptionHandle,
} from "@inline/reactive"
import type { OpenIntent, Workspace } from "../workspace/workspace"
import { chatAvatar, chatTitle, destinationChatId, peerUserIdOf, type AvatarInput } from "./helpers"

export type SidebarMode = Extract<QueryDescriptor, { kind: "sidebar" }>["mode"]

/** What the open chats are ordered by (Mac `SidebarSortMode`): their own order, where they are dragged, or the newest message first. */
export type SidebarSort = "opened" | "activity"

/** How long a list ordered by activity stays as it is after the pointer moved over it, or a key stepped through it. */
export const HOLD_ORDER_MS = 5_000

export type SidebarPreview =
  /** Rule: a draft takes precedence over the last message ("Draft: …"). */
  | { readonly kind: "draft"; readonly text: string }
  | {
      readonly kind: "message"
      readonly text: string
      readonly outgoing: boolean
      /**
       * For a thread: the sender's short name, which the row shows before
       * the text ("Ada: see you"), as the Mac does. Absent in direct
       * messages, and when the sender's row is not on the device.
       */
      readonly sender?: string
    }
  | { readonly kind: "none" }

export type SidebarItem = {
  /** The dialog's row key; stable for the item's life. */
  readonly key: RowKey
  readonly dialogId: DialogID
  readonly chatId: ChatID
  readonly peerUserId?: UserID
  readonly spaceId?: SpaceID
  readonly title: string
  readonly emoji?: string
  readonly avatar: AvatarInput
  readonly preview: SidebarPreview
  /** Seconds since the epoch of the last activity, for the row's time label. */
  readonly date?: number
  readonly unreadCount: number
  readonly unreadMark: boolean
  /** `unreadCount > 0 || unreadMark`. */
  readonly hasUnread: boolean
  /** The chat's unread is accent-styled and counted in the badge: a DM or a followed thread. */
  readonly prominent: boolean
  readonly pinned: boolean
  readonly selected: boolean
  // The fields below are always set by `SidebarModel`; they are optional
  // only so items built by hand (labs, view tests) stay valid.
  /** The dialog is open in the sidebar (`DialogRow.open`). */
  readonly open?: boolean
  readonly archived?: boolean
  /**
   * Shown in the inbox only because its chat is selected: not open
   * and not pinned. The row shows it as temporary and its menu offers
   * "Close from Sidebar" and "Keep in Sidebar". Always false outside `inbox`.
   */
  readonly temporary?: boolean
  /** Unseen mentions of the viewer (the `@` badge); 0 when none or unknown. */
  readonly unreadMentionCount?: number
  /** Unseen reactions to the viewer's messages (the heart badge); 0 when none or unknown. */
  readonly unreadReactionCount?: number
  /** A thread's follow choice; absent is the default (relevance). */
  readonly followMode?: DialogRow["followMode"]
  /** The chat's own notification setting; absent follows the account's. */
  readonly notificationMode?: DialogRow["notificationMode"]
  /** Its bot may not be messaged (`UserRow.noAccess`). */
  readonly noAccess?: boolean
}

/** The one badge beside a row's unread count: being named or answered, before a reaction (Mac `ChatListActivityBadge`). */
export const activityBadge = (item: Pick<SidebarItem, "unreadMentionCount" | "unreadReactionCount">): "mention" | "reaction" | undefined =>
  (item.unreadMentionCount ?? 0) > 0 ? "mention" : (item.unreadReactionCount ?? 0) > 0 ? "reaction" : undefined

/** What a row's menu depends on (`sidebarRowActions`). */
export type SidebarMenuItem = Pick<
  SidebarItem,
  "chatId" | "peerUserId" | "hasUnread" | "unreadMentionCount" | "unreadReactionCount" | "pinned" | "selected" | "open" | "archived" | "temporary" | "followMode" | "notificationMode"
>

/** What waits for you in the chats under a closed row. */
export type SidebarHidden = Pick<SidebarItem, "prominent" | "unreadMentionCount" | "unreadReactionCount"> & {
  /** How many of them have unread. */
  readonly unread: number
}

/** Where a row stands. */
export type SidebarNode = {
  /** How many rows it is under. */
  readonly depth: number
  /** The row it is directly under: a folder, or the chat of a reply thread. */
  readonly parent?: RowKey
  /** Whether the rows under it show. Absent when there are none. */
  readonly expanded?: boolean
  /** Of a closed row. */
  readonly hidden?: SidebarHidden
}

/** A folder's row. */
export type SidebarFolder = {
  readonly key: RowKey
  readonly id: string
  readonly title: string
  readonly emoji?: string
  readonly pinned: boolean
  /** How many chats are in it. */
  readonly count: number
}

/** What a folder is called until it has a name (the Mac's). */
export const NEW_FOLDER_TITLE = "New Folder"

/**
 * Where a chat or a folder goes in the sidebar: among the pinned rows or the others, or in a folder, below `after` and
 * above `before` (none at an end; at a folder's end without both).
 */
export type SidebarPlace = {
  readonly pinned: boolean
  readonly folderId?: string
  /** The list shows no folders: a chat stays in the one it is in. */
  readonly keepsFolder?: true
  readonly after?: SidebarNeighbor
  readonly before?: SidebarNeighbor
}

/** The folders a chat's menu has: the one it is in, and those it can go to. */
export type SidebarFolderChoice = { readonly current?: SidebarFolder; readonly others: readonly SidebarFolder[] }

/**
 * Whether a chat's unread is prominent (Mac
 * `Dialog.prominentUnreadSQL`): a direct message (`peerUserId`, which is
 * also what the Mac's `chat.type = private` means), or a followed thread.
 * Never a muted chat.
 */
export type ProminenceInput = { readonly dialog: DialogRow; readonly chat: ChatRow | undefined }

/** A mention or a reply not seen, in a chat whose unread is not prominent, is "mention". */
type Unread = "prominent" | "mention"

/** Hooks for what the rows cannot say. */
export type SidebarHooks = {
  /** Also treat a chat as followed (`DialogRow.followMode` is read without it). */
  readonly isFollowing?: (input: ProminenceInput) => boolean
}

export const isProminentUnread = (input: ProminenceInput, hooks: SidebarHooks = {}): boolean =>
  input.dialog.notificationMode !== "none" &&
  (peerUserIdOf(input.dialog, input.chat) !== undefined ||
    input.dialog.followMode === "following" ||
    hooks.isFollowing?.(input) === true)

const previewLength = 120

/** The prominent unread items, in list order, with their indices in `items`. */
export type ProminentUnread = { readonly keys: readonly RowKey[]; readonly indices: readonly number[] }

const noProminentUnread: ProminentUnread = { keys: [], indices: [] }

const sameProminentUnread = (a: ProminentUnread, b: ProminentUnread): boolean =>
  sameKeys(a.keys, b.keys) && sameKeys(a.indices, b.indices)

export type SidebarModelOptions = {
  readonly client: StoreClient
  readonly workspace: Workspace
  readonly mode?: SidebarMode
  /** The space whose chats are listed at first; without one, every chat (Home). */
  readonly spaceId?: SpaceID
  /** Default "opened". */
  readonly sort?: SidebarSort
  /** For `holdOrder`. */
  readonly clock?: Clock
  readonly hooks?: SidebarHooks
  /** Start loading a chat that is likely to be opened next. */
  readonly warm?: (chatId: ChatID) => void
  /** The rows that are closed, from what `onClosed` told. */
  readonly closed?: readonly string[]
  /** These rows were closed, or opened: to keep for the next start. Only what changed, since another tab may have closed others. */
  readonly onClosed?: (keys: readonly RowKey[], closed: boolean) => void
  /** Item computeds kept for keys no longer listed before the cache is pruned. Default 64. */
  readonly itemCacheSlack?: number
  /**
   * How the model subscribes. Default `client.subscribe`. The session passes
   * one that hands out subscriptions restored from the boot snapshot first.
   */
  readonly subscribe?: (query: QueryDescriptor) => SubscriptionHandle
  /**
   * The core endpoint, to know when the core answered a mode's list (an
   * answer can be an empty list, which the store cannot tell from no answer).
   * The session passes it. Without it `ready` is true once the list is
   * non-empty or restored from the boot snapshot, and `setMode` does not
   * hold the previous list (an empty answer could never release it).
   */
  readonly core?: Pick<CoreEndpoint, "subscribe">
}

export class SidebarModel {
  readonly mode: ReadSignal<SidebarMode>
  /** The space whose chats are listed; undefined for Home, which has every chat. */
  readonly space: ReadSignal<SpaceID | undefined>
  /** What the open chats are ordered by. The other lists always have the newest message first. */
  readonly sort: ReadSignal<SidebarSort>
  /** Whether the list on screen has the newest message first, so its rows have no place to be dragged to but among the pinned. */
  readonly byActivity: ReadSignal<boolean> = computed(() => this.listMode.get() !== "inbox" || this.#listSort.get() === "activity")
  /**
   * The chats' item keys (dialog row keys), in the core's order, closed away or
   * not. After `setMode` or `setSpace`, the previous list until the core
   * answers the new one.
   */
  readonly items: ReadSignal<readonly RowKey[]>
  /** The rows that show, chats and folders, in order: without what is under a closed one. `node` has where each stands. */
  readonly rows: ReadSignal<readonly RowKey[]>
  /** The mode of the list in `items`: after `setMode` the previous one, while its list is held. */
  readonly listMode: ReadSignal<SidebarMode>
  /** How many rows at the top of `rows` are pinned, or under one that is. */
  readonly pinnedCount: ReadSignal<number>
  /**
   * True when `items` is the current mode's list as the core answered it (or
   * as the boot snapshot restored it). False on first load until the core
   * answers, and after `setMode` or `setSpace` while the previous list is held. A view shows
   * an empty state only when ready; while not ready it shows the list it has,
   * busy, or a static placeholder.
   */
  readonly ready: ReadSignal<boolean>
  /** The chat shown in the focused pane, if any. */
  readonly selectedChatId: ReadSignal<ChatID | undefined>
  /**
   * The items with prominent unread, in list order, and their
   * indices in `items`. Does not depend on the selection: selecting a chat
   * recomputes nothing here. The badge and "unread below" read it.
   */
  readonly prominentUnread: ReadSignal<ProminentUnread>
  /** `prominentUnread`'s keys. */
  readonly prominentUnreadKeys: ReadSignal<readonly RowKey[]>
  /** Count of chats with prominent unread: the app badge and tab title. */
  readonly prominentUnreadCount: ReadSignal<number>
  /** For the app badge (Mac `Dialog.appBadgeSQL`): prominent unread chats, and any with a mention or reply not seen, muted or not. */
  readonly badgeCount: ReadSignal<number>
  readonly canSelectAdjacent: ReadSignal<boolean>
  /** Whether the list on screen has folders: the open chats of every space do. */
  readonly hasFolders: ReadSignal<boolean> = computed(() => this.listMode.get() === "inbox" && this.space.get() === undefined)
  /** Dialog rows by chat, for models that need a chat's dialog (unread count, read marker). */
  readonly dialogByChat: ReadSignal<ReadonlyMap<ChatID, RowKey>>

  readonly #client: StoreClient
  readonly #workspace: Workspace
  readonly #hooks: SidebarHooks
  readonly #warm: ((chatId: ChatID) => void) | undefined
  readonly #mode = signal<SidebarMode>("inbox")
  readonly #space = signal<SpaceID | undefined>(undefined)
  readonly #sort = signal<SidebarSort>("opened")
  /** Of the list on screen. */
  readonly #listSort: ReadSignal<SidebarSort>
  /** The list stays in the order it has (`holdOrder`). */
  readonly #still = signal(false)
  readonly #clock: Clock
  #stillTimer: unknown
  readonly #handle
  /** The list on screen while the current mode's subscription is unanswered. */
  readonly #previous = signal<SubscriptionHandle | undefined>(undefined)
  /** The revision of the first core message that carried each sub's list. */
  readonly #answered = signal<ReadonlyMap<SubId, Revision>>(new Map())
  readonly #hasCore: boolean
  readonly #tree: ReadSignal<Tree>
  /** What is under each row, at any depth, in order. */
  readonly #under: ReadSignal<ReadonlyMap<RowKey, readonly RowKey[]>>
  readonly #closed: Signal<ReadonlySet<RowKey>>
  readonly #onClosed: SidebarModelOptions["onClosed"]
  readonly #itemCache = new Map<RowKey, ReadSignal<SidebarItem | undefined>>()
  readonly #nodeCache = new Map<RowKey, ReadSignal<SidebarNode | undefined>>()
  readonly #folderCache = new Map<RowKey, ReadSignal<SidebarFolder | undefined>>()
  readonly #unreadCache = new Map<RowKey, ReadSignal<Unread | undefined>>()
  readonly #slack: number
  readonly #subscribeQuery: (query: QueryDescriptor) => SubscriptionHandle
  readonly #disposers: (() => void)[] = []
  #disposed = false

  constructor(options: SidebarModelOptions) {
    this.#client = options.client
    this.#workspace = options.workspace
    this.#hooks = options.hooks ?? {}
    this.#warm = options.warm
    this.#closed = signal<ReadonlySet<RowKey>>(new Set((options.closed ?? []) as readonly RowKey[]))
    this.#onClosed = options.onClosed
    this.#slack = options.itemCacheSlack ?? 64
    this.#subscribeQuery = options.subscribe ?? ((query) => options.client.subscribe(query))
    this.#hasCore = options.core !== undefined
    this.#clock = options.clock ?? browserClock()
    if (options.core) {
      this.#disposers.push(
        options.core.subscribe((message) => {
          if (message.kind === "patch") this.#noteAnswers(message.patch.revision, message.patch.lists)
          else if (message.kind === "snapshot") this.#noteAnswers(message.snapshot.revision, message.snapshot.lists)
        }),
      )
    }
    this.#mode.set(options.mode ?? "inbox")
    this.#space.set(options.spaceId)
    this.#sort.set(options.sort ?? "opened")
    this.mode = { get: () => this.#mode.get(), peek: () => this.#mode.peek() }
    this.space = { get: () => this.#space.get(), peek: () => this.#space.peek() }
    this.sort = { get: () => this.#sort.get(), peek: () => this.#sort.peek() }
    this.#handle = signal<SubscriptionHandle>(this.#subscribe())
    this.ready = computed(() => this.#isAnswered(this.#handle.get()))
    this.selectedChatId = computed(() => destinationChatId(this.#workspace.focusedDestination.get()))
    /** The list on screen: the current one, or the one held. */
    const shown = computed(() => {
      const current = this.#handle.get()
      const previous = this.#previous.get()
      return previous && !this.#isAnswered(current) ? previous : current
    })
    this.#listSort = computed(() => sortOf(shown.get()))
    const listed = computed(() => shown.get().list.get(), { equals: sameKeys })
    const parents = computed(
      () => {
        const resource = shown.get().resource.get()
        return resource?.kind === "sidebar" ? resource.parents : noParents
      },
      { equals: plainEqual },
    )
    this.listMode = computed(() => {
      const previous = this.#previous.get()
      const held = previous && !this.#isAnswered(this.#handle.get()) ? modeOf(previous) : undefined
      return held ?? this.#mode.get()
    })
    const listSpace = computed(() => {
      const previous = this.#previous.get()
      return previous && !this.#isAnswered(this.#handle.get()) ? spaceOf(previous) : this.#space.get()
    })
    /** How many of `keys`, from the top, are pinned or under a row that is. */
    const pinnedOf = (keys: readonly RowKey[], above: Tree["parents"]) => {
      let count = 0
      for (const key of keys) {
        if (above[key] === undefined && !this.#isPinned(key)) break
        count += 1
      }
      return count
    }
    // Rule 7: the inbox also shows the selected chat when it is not open or
    // pinned, as a temporary row above the open ones (Mac `makeTemporaryItems`),
    // or below its chat's other threads: in a space, only a chat of that space.
    const temporaryKey = computed(() => {
      if (this.listMode.get() !== "inbox") return undefined
      const chatId = this.selectedChatId.get()
      if (chatId === undefined) return undefined
      const chat = this.#client.store.rowByKey(rowKey("chat", chatId)).get() as ChatRow | undefined
      if (!chat?.dialogId) return undefined
      const key = rowKey("dialog", chat.dialogId)
      const dialog = this.#client.store.rowByKey(key).get() as DialogRow | undefined
      if (!dialog || dialog.archived || dialog.open || dialog.pinned) return undefined
      const space = listSpace.get()
      if (space !== undefined && (dialog.spaceId ?? chat.spaceId) !== space) return undefined
      return key
    })
    const current = computed<Tree>(
      () => {
        const keys = listed.get()
        const above = parents.get()
        const extra = temporaryKey.get()
        if (extra === undefined || keys.includes(extra)) return { keys, parents: above }
        const parent = this.#chatAbove(extra)
        if (parent === undefined || !keys.includes(parent)) {
          const pinned = pinnedOf(keys, above)
          return { keys: [...keys.slice(0, pinned), extra, ...keys.slice(pinned)], parents: above }
        }
        let end = keys.indexOf(parent) + 1
        while (end < keys.length && isUnder(keys[end]!, parent, above)) end += 1
        return { keys: [...keys.slice(0, end), extra, ...keys.slice(end)], parents: { ...above, [extra]: parent } }
      },
      { equals: (a, b) => sameKeys(a.keys, b.keys) && plainEqual(a.parents, b.parents) },
    )
    let last: { readonly list: SubscriptionHandle; readonly tree: Tree } | undefined
    this.#tree = computed(
      () => {
        const list = shown.get()
        const tree = current.get()
        const held = this.#still.get() && this.byActivity.get() && last?.list === list
        last = { list, tree: held ? inOrderOf(last!.tree, tree, (key) => this.#hasPlace(key)) : tree }
        return last.tree
      },
      { equals: (a, b) => sameKeys(a.keys, b.keys) && plainEqual(a.parents, b.parents) },
    )
    this.#under = computed(() => {
      const { keys, parents } = this.#tree.get()
      const under = new Map<RowKey, RowKey[]>(keys.map((key) => [key, []]))
      for (const key of keys) for (let above = parents[key]; above !== undefined; above = parents[above]) under.get(above)?.push(key)
      return under
    })
    this.items = computed(() => this.#tree.get().keys.filter(isChatKey), { equals: sameKeys })
    this.rows = computed(
      () => {
        const { keys, parents } = this.#tree.get()
        const closed = this.#closed.get()
        if (closed.size === 0) return keys
        const hidden = new Set<RowKey>()
        return keys.filter((key) => {
          const parent = parents[key]
          if (parent === undefined || !(closed.has(parent) || hidden.has(parent))) return true
          hidden.add(key)
          return false
        })
      },
      { equals: sameKeys },
    )
    this.pinnedCount = computed(() => pinnedOf(this.rows.get(), this.#tree.get().parents))
    this.canSelectAdjacent = computed(() => this.rows.get().some(isChatKey))
    this.prominentUnread = computed(
      () => {
        const keys: RowKey[] = []
        const indices: number[] = []
        this.items.get().forEach((key, index) => {
          if (this.#unreadOf(key).get() === "prominent") {
            keys.push(key)
            indices.push(index)
          }
        })
        return keys.length === 0 ? noProminentUnread : { keys, indices }
      },
      { equals: sameProminentUnread },
    )
    this.prominentUnreadKeys = computed(() => this.prominentUnread.get().keys)
    this.prominentUnreadCount = computed(() => this.prominentUnread.get().keys.length)
    this.badgeCount = computed(() => this.items.get().filter((key) => this.#unreadOf(key).get() !== undefined).length)
    this.dialogByChat = computed(
      () => {
        const map = new Map<ChatID, RowKey>()
        for (const key of this.items.get()) {
          const dialog = this.#client.store.rowByKey(key).get() as DialogRow | undefined
          if (dialog) map.set(dialog.chatId, key)
        }
        return map
      },
      // A dialog's unread count changing re-runs this, but changes nothing that depends on it.
      { equals: sameEntries },
    )
    // Once the current mode is answered, the held list is released.
    this.#disposers.push(
      effect(() => {
        const previous = this.#previous.get()
        if (!previous || !this.#isAnswered(this.#handle.get())) return
        untracked(() => {
          this.#previous.set(undefined)
          previous.unsubscribe()
        })
      }),
    )
    // A chat that is opened shows, whatever was closed around it. The one it starts with leaves the rows as they were.
    let opened = untracked(() => this.selectedChatId.get())
    this.#disposers.push(
      effect(() => {
        const chatId = this.selectedChatId.get()
        if (chatId === opened) return
        const key = chatId === undefined ? undefined : this.dialogByChat.get().get(chatId)
        // Its row is still to come.
        if (chatId !== undefined && key === undefined) return
        opened = chatId
        if (key !== undefined) untracked(() => this.#showRow(key))
      }),
    )
  }

  /** Where the row of `key` stands. One signal per key, which changes only when that does. */
  node(key: RowKey): ReadSignal<SidebarNode | undefined> {
    let node = this.#nodeCache.get(key)
    if (!node) {
      this.#pruneItems()
      node = computed(() => this.#nodeOf(key), { equals: plainEqual })
      this.#nodeCache.set(key, node)
    }
    return node
  }

  /** The folder of `key`, when it is one. */
  folder(key: RowKey): ReadSignal<SidebarFolder | undefined> {
    let folder = this.#folderCache.get(key)
    if (!folder) {
      this.#pruneItems()
      folder = computed(
        () => {
          const row = isChatKey(key) ? undefined : (this.#client.store.rowByKey(key).get() as FolderRow | undefined)
          if (!row) return undefined
          const { parents } = this.#tree.get()
          const count = Object.values(parents).filter((parent) => parent === key).length
          return { key, id: row.id, title: row.title ?? NEW_FOLDER_TITLE, ...(row.emoji ? { emoji: row.emoji } : {}), pinned: row.pinnedOrder !== undefined, count }
        },
        { equals: plainEqual },
      )
      this.#folderCache.set(key, folder)
    }
    return folder
  }

  /** Whether a row is in the pinned part: pinned, or under a row that is. */
  amongPinned(key: RowKey): boolean {
    const { parents } = this.#tree.get()
    let root = key
    for (let above = parents[key]; above !== undefined; above = parents[above]) root = above
    return this.#isPinned(root)
  }

  /** The chats directly in a folder, in order. Read without following. */
  chatsIn(folderKey: RowKey): readonly ChatID[] {
    const { keys, parents } = this.#tree.peek()
    return keys.filter((key) => parents[key] === folderKey).flatMap((key) => this.#chatIdOf(key) ?? [])
  }

  /** Every chat under a row, at any depth. Read without following. */
  under(key: RowKey): readonly SidebarItem[] {
    return (this.#under.peek().get(key) ?? []).flatMap((other) => this.item(other).peek() ?? [])
  }

  /** For a chat's menu: undefined where the list has no folders, a space's and the lists of all chats. Read without following. */
  foldersFor(key: RowKey): SidebarFolderChoice | undefined {
    if (!this.hasFolders.peek()) return undefined
    const { keys, parents } = this.#tree.peek()
    const folders = keys.flatMap((other) => this.folder(other).peek() ?? [])
    const current = folders.find((folder) => folder.key === parents[key])
    return { ...(current ? { current } : {}), others: folders.filter((folder) => folder !== current) }
  }

  /** Where a chat goes that is taken out of a folder: right below it, or on top of the open chats when it is pinned. */
  placeOutOf(folder: SidebarFolder): SidebarPlace {
    const { keys, parents } = this.#tree.peek()
    const roots = untracked(() => keys.filter((key) => parents[key] === undefined && !this.#isPinned(key) && this.item(key).peek()?.temporary !== true))
    const next = roots[roots.indexOf(folder.key) + 1]
    const below = next === undefined ? undefined : (this.folder(next).peek() ?? this.#chatIdOf(next))
    return {
      pinned: false,
      ...(folder.pinned ? {} : { after: { folderId: folder.id } }),
      ...(below === undefined ? {} : { before: typeof below === "string" ? below : { folderId: below.id } }),
    }
  }

  /** Show or hide what is under a row. */
  setExpanded(key: RowKey, expanded: boolean): void {
    this.#setClosed([key], !expanded)
  }

  #setClosed(keys: readonly RowKey[], closed: boolean): void {
    const next = new Set(this.#closed.peek())
    for (const key of keys) {
      if (closed) next.add(key)
      else next.delete(key)
    }
    if (next.size === this.#closed.peek().size) return
    this.#closed.set(next)
    this.#onClosed?.(keys, closed)
  }

  /** Open every row that `key` is under. */
  #showRow(key: RowKey): void {
    const { parents } = this.#tree.peek()
    const above: RowKey[] = []
    for (let parent = parents[key]; parent !== undefined; parent = parents[parent]) above.push(parent)
    this.#setClosed(above, false)
  }

  #isPinned(key: RowKey): boolean {
    const row = this.#client.store.rowByKey(key).get() as DialogRow | FolderRow | undefined
    return row?.kind === "folder" ? row.pinnedOrder !== undefined : row?.pinned === true
  }

  /** Whether a row that is under no other stands where it does for another reason than its messages: a folder, or a pinned chat, or one that is only being looked at. */
  #hasPlace(key: RowKey): boolean {
    if (!isChatKey(key) || this.#isPinned(key)) return true
    return this.listMode.get() === "inbox" && (this.#client.store.rowByKey(key).get() as DialogRow | undefined)?.open !== true
  }

  /** The row of the chat a thread is in. */
  #chatAbove(key: RowKey): RowKey | undefined {
    const store = this.#client.store
    const chatId = (store.rowByKey(key).get() as DialogRow | undefined)?.chatId
    const parentId = chatId === undefined ? undefined : store.row("chat", chatId).get()?.parentChatId
    const dialogId = parentId === undefined ? undefined : store.row("chat", parentId).get()?.dialogId
    return dialogId === undefined ? undefined : rowKey("dialog", dialogId)
  }

  #nodeOf(key: RowKey): SidebarNode | undefined {
    const { parents } = this.#tree.get()
    const under = this.#under.get().get(key)
    if (!under) return undefined
    const parent = parents[key]
    let depth = 0
    for (let above = parent; above !== undefined; above = parents[above]) depth += 1
    const expanded = under.length === 0 ? undefined : !this.#closed.get().has(key)
    return {
      depth,
      ...(parent === undefined ? {} : { parent }),
      ...(expanded === undefined ? {} : { expanded }),
      ...(expanded === false ? { hidden: this.#hiddenIn(under) } : {}),
    }
  }

  #hiddenIn(keys: readonly RowKey[]): SidebarHidden {
    let [unread, unreadMentionCount, unreadReactionCount, prominent] = [0, 0, 0, false]
    for (const key of keys) {
      const dialog = this.#client.store.rowByKey(key).get() as DialogRow | undefined
      if (!dialog) continue
      if (dialog.unreadCount > 0 || dialog.unreadMark) unread += 1
      if (this.#unreadOf(key).get() === "prominent") prominent = true
      unreadMentionCount += dialog.unreadMentionsCount ?? 0
      unreadReactionCount += dialog.unreadReactionsCount ?? 0
    }
    return { unread, prominent, unreadMentionCount, unreadReactionCount }
  }

  /**
   * The derived item of one key. One computed per key, cached, so every
   * caller observes the same node. It keeps its identity when nothing it
   * shows changed.
   */
  item(key: RowKey): ReadSignal<SidebarItem | undefined> {
    if (!isChatKey(key)) return NO_ITEM
    let item = this.#itemCache.get(key)
    if (!item) {
      this.#pruneItems()
      item = this.#createItem(key)
      this.#itemCache.set(key, item)
    }
    return item
  }

  /** The dialog row of a chat, when the chat is in this sidebar's list. */
  dialogFor(chatId: ChatID): ReadSignal<DialogRow | undefined> {
    return computed(() => {
      const key = this.dialogByChat.get().get(chatId)
      return key ? (this.#client.store.rowByKey(key).get() as DialogRow | undefined) : undefined
    })
  }

  /** The current mode's subscription (what the boot snapshot exports). */
  get subscription(): SubscriptionHandle {
    return this.#handle.peek()
  }

  /** Open an item's chat. */
  open(key: RowKey, intent: OpenIntent = "here"): void {
    const dialog = this.#client.store.peekRow(key) as DialogRow | undefined
    if (!dialog) return
    this.#workspace.open({ kind: "chat", chatId: dialog.chatId }, { intent })
  }

  /** The pointer rests on this row: its chat is likely next. */
  warm(key: RowKey): void {
    const chatId = this.#chatIdOf(key)
    if (chatId !== undefined) this.#warm?.(chatId)
  }

  /**
   * Select the previous (-1) or next (1) chat in the sidebar's order (the
   * navigation commands), of those that show. With nothing selected, next
   * opens the first chat and previous the last. Stops at the ends, as the Mac
   * app does.
   */
  selectAdjacent(direction: -1 | 1): boolean {
    this.holdOrder()
    const rows = this.rows.peek()
    const selected = this.selectedChatId.peek()
    let from = selected === undefined ? undefined : this.dialogByChat.peek().get(selected)
    const { parents } = this.#tree.peek()
    // From a chat that is closed away: from the row it is in.
    while (from !== undefined && !rows.includes(from)) from = parents[from]
    const at = from === undefined ? (direction === 1 ? -1 : rows.length) : rows.indexOf(from)
    const [next, after] = (direction === 1 ? rows.slice(at + 1) : rows.slice(0, at).reverse()).filter(isChatKey)
    const chatId = next === undefined ? undefined : this.#chatIdOf(next)
    if (chatId === undefined) return false
    this.#workspace.open({ kind: "chat", chatId })
    // Stepping through the list: the one after it is likely next.
    if (after !== undefined) this.warm(after)
    return true
  }

  /**
   * Go to the nearest unread chat in the sidebar's order, around the end, so
   * pressing on visits them all (Mac `navigateUnreadChat`): the chats with a
   * prominent dot, and any that mention you. Stays when no other is unread.
   */
  selectAdjacentUnread(direction: -1 | 1): boolean {
    this.holdOrder()
    const keys = this.items.peek()
    const count = keys.length
    const selected = this.selectedChatId.peek()
    const open = keys.findIndex((key) => this.#chatIdOf(key) === selected)
    const start = open >= 0 ? open : direction === 1 ? -1 : count
    for (let step = 1; step <= count; step++) {
      const index = (start + direction * step + count) % count
      const key = keys[index]
      if (key === undefined || index === open) continue
      const dialog = this.#client.store.peekRow(key) as DialogRow | undefined
      if (!dialog || this.#unreadOf(key).peek() === undefined) continue
      this.#workspace.open({ kind: "chat", chatId: dialog.chatId })
      return true
    }
    return false
  }

  /**
   * Switch the list's mode. `mode` changes at once; `items` keeps the list on
   * screen until the core answers the new mode's subscription (`ready` is
   * false meanwhile), so the view never flashes empty.
   */
  setMode(mode: SidebarMode): void {
    this.#show(mode, this.#space.peek(), this.#sort.peek())
  }

  /** List one space's chats, or every chat (Home). `items` keeps the list on screen meanwhile, as in `setMode`. */
  setSpace(space: SpaceID | undefined): void {
    this.#show(this.#mode.peek(), space, this.#sort.peek())
  }

  /** Order the open chats by something else. `items` keeps the list on screen meanwhile, as in `setMode`. */
  setSort(sort: SidebarSort): void {
    this.#show(this.#mode.peek(), this.#space.peek(), sort)
  }

  /**
   * The list is in use: one that has the newest message first keeps the order
   * it has for a moment, so no chat goes away from under the pointer, and
   * stepping through the chats passes each once. `Infinity`: until
   * `settleOrder`, or the next hold.
   */
  holdOrder(ms: number = HOLD_ORDER_MS): void {
    if (this.#disposed || !untracked(() => this.byActivity.get())) return
    this.#clock.clearTimeout(this.#stillTimer)
    // What is on screen, which may not have been read since it changed.
    this.#tree.peek()
    this.#still.set(true)
    if (ms !== Infinity) this.#stillTimer = this.#clock.setTimeout(() => this.settleOrder(), ms)
  }

  /** The list is let go: the newest first again. */
  settleOrder(): void {
    this.#clock.clearTimeout(this.#stillTimer)
    this.#still.set(false)
  }

  #show(mode: SidebarMode, space: SpaceID | undefined, sort: SidebarSort): void {
    if (this.#disposed || (mode === this.#mode.peek() && space === this.#space.peek() && sort === this.#sort.peek())) return
    // The other lists do not depend on it.
    if (mode !== "inbox" && mode === this.#mode.peek() && space === this.#space.peek()) return this.#sort.set(sort)
    const current = this.#handle.peek()
    const previous = this.#previous.peek()
    batch(() => {
      this.#mode.set(mode)
      this.#space.set(space)
      this.#sort.set(sort)
      if (!this.#hasCore) {
        // Without the core the model cannot tell an empty answer from none, so it does not hold.
        this.#handle.set(this.#subscribe())
        current.unsubscribe()
        return
      }
      if (previous && modeOf(previous) === mode && spaceOf(previous) === space && (mode !== "inbox" || sortOf(previous) === sort)) {
        // Back to the list still on screen: take it up again.
        this.#previous.set(undefined)
        this.#handle.set(previous)
        current.unsubscribe()
        return
      }
      const next = this.#subscribe()
      if (this.#isAnsweredNow(current)) {
        // Hold what is on screen until the new list is answered.
        previous?.unsubscribe()
        this.#previous.set(current)
      } else {
        // Nothing of the current list is on screen: keep holding the older list, if any.
        current.unsubscribe()
      }
      this.#handle.set(next)
    })
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#clock.clearTimeout(this.#stillTimer)
    for (const dispose of this.#disposers.splice(0).reverse()) dispose()
    this.#previous.peek()?.unsubscribe()
    this.#handle.peek().unsubscribe()
    this.#itemCache.clear()
    this.#unreadCache.clear()
    this.#nodeCache.clear()
    this.#folderCache.clear()
  }

  #subscribe(): SubscriptionHandle {
    const spaceId = this.#space.peek()
    const mode = this.#mode.peek()
    return this.#subscribeQuery({
      kind: "sidebar",
      mode,
      ...(spaceId !== undefined ? { spaceId } : {}),
      ...(mode === "inbox" && this.#sort.peek() === "activity" ? { sort: "activity" } : {}),
    })
  }

  /** Tracked: whether the core answered this subscription's list and the store applied it. */
  #isAnswered(handle: SubscriptionHandle): boolean {
    const store = this.#client.store
    if (store.provisionalSubs.get().has(handle.sub)) return true
    if (!this.#hasCore) return handle.list.get().length > 0
    const revision = this.#answered.get().get(handle.sub)
    return revision !== undefined && store.revision.get() >= revision
  }

  #isAnsweredNow(handle: SubscriptionHandle): boolean {
    return untracked(() => this.#isAnswered(handle))
  }

  #noteAnswers(revision: Revision, lists: readonly { sub: SubId }[]): void {
    let next: Map<SubId, Revision> | undefined
    for (const { sub } of lists) {
      if ((next ?? this.#answered.peek()).has(sub)) continue
      next ??= new Map(this.#answered.peek())
      next.set(sub, revision)
    }
    if (next) this.#answered.set(next)
  }

  #chatIdOf(key: RowKey): ChatID | undefined {
    return (this.#client.store.peekRow(key) as DialogRow | undefined)?.chatId
  }

  #pruneItems() {
    const { keys } = this.#tree.peek()
    const caches: Map<RowKey, unknown>[] = [this.#itemCache, this.#unreadCache, this.#nodeCache, this.#folderCache]
    if (caches.every((cache) => cache.size <= keys.length + this.#slack)) return
    const live = new Set(keys)
    for (const cache of caches) for (const key of cache.keys()) if (!live.has(key)) cache.delete(key)
  }

  /** What of one item asks for attention: its dialog and chat only, never the selection. */
  #unreadOf(key: RowKey): ReadSignal<Unread | undefined> {
    let flag = this.#unreadCache.get(key)
    if (!flag) {
      this.#pruneItems()
      const store = this.#client.store
      const dialogRow = store.rowByKey(key) as ReadSignal<DialogRow | undefined>
      flag = computed(() => {
        const dialog = dialogRow.get()
        if (!dialog) return undefined
        const unread = dialog.unreadCount > 0 || dialog.unreadMark
        if (unread && isProminentUnread({ dialog, chat: store.row("chat", dialog.chatId).get() }, this.#hooks)) return "prominent"
        return (dialog.unreadMentionsCount ?? 0) > 0 ? "mention" : undefined
      })
      this.#unreadCache.set(key, flag)
    }
    return flag
  }

  #createItem(key: RowKey): ReadSignal<SidebarItem | undefined> {
    const store = this.#client.store
    const dialogRow = store.rowByKey(key) as ReadSignal<DialogRow | undefined>
    // Selecting a chat re-runs this small computed for every item, and the
    // item's own computed only for the two whose flag changed.
    const selected = computed(() => {
      const dialog = dialogRow.get()
      return dialog !== undefined && this.selectedChatId.get() === dialog.chatId
    })
    return computed(
      () => {
        const dialog = dialogRow.get()
        if (!dialog) return undefined
        const chatId = dialog.chatId
        const chat = store.row("chat", chatId).get()
        const peerUserId = peerUserIdOf(dialog, chat)
        const peer: UserRow | undefined = peerUserId !== undefined ? store.row("user", peerUserId).get() : undefined
        const draft = store.row("draft", chatId).get()
        const lastRowId =
          chat?.lastMessageRowId ?? (chat?.lastMessageId ? receivedMessageRowId(chatId, chat.lastMessageId) : undefined)
        const last = lastRowId !== undefined ? store.row("message", lastRowId).get() : undefined
        // Threads name the sender before the text (Mac `HomeChatListItemSnapshot.preview`).
        const sender = last && peerUserId === undefined ? store.row("user", last.fromId).get() : undefined
        const hasUnread = dialog.unreadCount > 0 || dialog.unreadMark
        const spaceId = dialog.spaceId ?? chat?.spaceId
        return {
          key,
          dialogId: dialog.id,
          chatId,
          ...(peerUserId !== undefined ? { peerUserId } : {}),
          ...(peer?.noAccess ? { noAccess: true } : {}),
          ...(spaceId !== undefined ? { spaceId } : {}),
          title: chatTitle(chat, peer, peerUserId),
          ...(chat?.emoji ? { emoji: chat.emoji } : {}),
          avatar: chatAvatar(chatId, chat, peer, peerUserId),
          preview: sidebarPreview(draft, last, sender ? { sender: userShortName(sender) } : {}),
          ...(chat?.lastActivityDate !== undefined ? { date: chat.lastActivityDate } : {}),
          unreadCount: dialog.unreadCount,
          unreadMark: dialog.unreadMark,
          hasUnread,
          prominent: isProminentUnread({ dialog, chat }, this.#hooks),
          pinned: dialog.pinned,
          selected: selected.get(),
          open: dialog.open,
          archived: dialog.archived,
          temporary: this.listMode.get() === "inbox" && !dialog.open && !dialog.pinned,
          unreadMentionCount: dialog.unreadMentionsCount ?? 0,
          unreadReactionCount: dialog.unreadReactionsCount ?? 0,
          ...(dialog.followMode ? { followMode: dialog.followMode } : {}),
          ...(dialog.notificationMode ? { notificationMode: dialog.notificationMode } : {}),
        }
      },
      { equals: plainEqual },
    )
  }
}

/** The list on screen, with what each nested row is directly under. */
type Tree = { readonly keys: readonly RowKey[]; readonly parents: Readonly<Record<RowKey, RowKey>> }

const noParents: Tree["parents"] = {}

const isChatKey = (key: RowKey) => key.startsWith("dialog:")
const NO_ITEM: ReadSignal<undefined> = computed(() => undefined)

/** Whether `key` is under `row`, directly or not. */
const isUnder = (key: RowKey, row: RowKey, parents: Tree["parents"]): boolean => {
  for (let above = parents[key]; above !== undefined; above = parents[above]) if (above === row) return true
  return false
}

/**
 * `next` with the chats that were there before in the order they had in
 * `last`, each group under one row by itself. One that is new is where it is in
 * `next`: right below the one above it there. The `placed` ones stand above, as
 * in `next`.
 */
const inOrderOf = (last: Tree, next: Tree, placed: (key: RowKey) => boolean): Tree => {
  const under = new Map<RowKey | undefined, RowKey[]>()
  for (const key of next.keys) {
    const parent = next.parents[key]
    const group = under.get(parent)
    if (group) group.push(key)
    else under.set(parent, [key])
  }
  const keys: RowKey[] = []
  const add = (parent: RowKey | undefined) => {
    const group = under.get(parent) ?? []
    const fixed = parent === undefined ? group.filter(placed) : []
    const chats = parent === undefined ? group.filter((key) => !placed(key)) : group
    const there = new Set(chats)
    const held = last.keys.filter((key) => there.has(key) && last.parents[key] === parent)
    const known = new Set(held)
    chats.forEach((key, index) => {
      if (!known.has(key)) held.splice(index === 0 ? 0 : held.indexOf(chats[index - 1]!) + 1, 0, key)
    })
    for (const key of [...fixed, ...held]) {
      keys.push(key)
      if (under.has(key)) add(key)
    }
  }
  add(undefined)
  return { keys, parents: next.parents }
}

const sameEntries = <K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean => {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [key, value] of a) if (b.get(key) !== value) return false
  return true
}

const spaceOf = (handle: SubscriptionHandle): SpaceID | undefined =>
  handle.query.kind === "sidebar" ? handle.query.spaceId : undefined

const modeOf = (handle: SubscriptionHandle): SidebarMode | undefined =>
  handle.query.kind === "sidebar" ? handle.query.mode : undefined

const sortOf = (handle: SubscriptionHandle): SidebarSort =>
  handle.query.kind === "sidebar" && handle.query.sort === "activity" ? "activity" : "opened"

/**
 * The row's second line. A non-empty draft wins ("Draft: …" in the view);
 * else the last message, when its row is in the store, with `sender` for a
 * thread.
 */
export const sidebarPreview = (
  draft: DraftRow | undefined,
  last: MessageRow | undefined,
  options: { readonly sender?: string } = {},
): SidebarPreview => {
  const draftText = draft ? previewText(draft.text, { maxGraphemes: previewLength }) : ""
  if (draftText.length > 0) return { kind: "draft", text: draftText }
  if (!last) return { kind: "none" }
  const text = messagePreview(last, previewLength)
  const sender = options.sender?.trim()
  return { kind: "message", text, outgoing: last.out, ...(sender ? { sender } : {}) }
}

/** How many of a list's items have prominent unread. */
export const prominentUnreadCount = (items: readonly (SidebarItem | undefined)[]): number =>
  items.reduce((count, item) => (item?.hasUnread && item.prominent ? count + 1 : count), 0)

/** The key a dialog row has in the store. */
export const dialogKey = (id: DialogID): RowKey => rowKey("dialog", id)
