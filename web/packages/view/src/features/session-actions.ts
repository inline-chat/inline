/**
 * Message and sidebar actions: the message commands in the session's
 * registry (keyboard, menus, command bar), the action list of one message
 * row for its context menu and hover capsule, and the sidebar row's basic
 * menu. Set, order and shortcuts follow the Mac app
 * (`InlineMac/Views/Message/MessageView.swift` `createMessageMenu`,
 * `Features/Sidebar/Collection/SidebarNativeRowView.swift`).
 *
 * The chat model does what the core can do (delete, cancel, resend,
 * reactions); what only a view can do (put the composer in reply or edit
 * mode, write the clipboard, open the reaction picker, show a notice) goes
 * through hooks the app attaches. An action whose hook is missing is left
 * out of the lists and its command is disabled.
 */

import {
  rowKey,
  type ActionAnswer,
  type Intent,
  type MessageRow,
  type MessageRowId,
  type RowKey,
  type SidebarNeighbor,
} from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { computed, signal, type ReadSignal, type StoreClient } from "@inline/reactive"
import type { OS } from "../commands/platform"
import type { CommandRegistry, CommandSpec } from "../commands/registry"
import { formatCombo } from "../commands/shortcut"
import type { Destination } from "../workspace/destination"
import type { OpenIntent } from "../workspace/workspace"
import type { ChatModel } from "./chat-model"
import { ClosedChats } from "./closed-chats"
import { actionHandle, type ActionHandle, type ActionNotice, type IntentTracker } from "./intent-outcome"
import { compareMessageIds } from "./helpers"
import { messageAbilities, type MessageAbilities } from "./message-abilities"
import type { SidebarFolder, SidebarItem, SidebarPlace } from "./sidebar-model"

export const messageCommandIds = {
  reply: "message.reply",
  edit: "message.edit",
  addReaction: "message.addReaction",
  ack: "message.ack",
  copyLink: "message.copyLink",
  copyText: "message.copyText",
  resend: "message.resend",
  cancel: "message.cancel",
  delete: "message.delete",
} as const

/** Take back the last chat that was closed or archived. */
export const undoCloseCommandId = "chat.undoClose"

/** One message, as actions and hooks see it. */
export type MessageTarget = {
  readonly chatId: ChatID
  readonly rowId: MessageRowId
  /** The row's key in the view store. */
  readonly key: RowKey
  /** Absent for a send the server has not acknowledged. */
  readonly messageId?: MessageID
  readonly row: MessageRow
}

/** What only a view can do. Each is optional; without it the action is left out. */
export type ActionHooks = {
  /** Reply to the message in its chat's composer. */
  readonly reply?: (target: MessageTarget) => void
  /** Put its chat's composer in edit mode with the message's text and entities. */
  readonly edit?: (target: MessageTarget) => void
  /** Write the message's text to the clipboard (the row has the entities for rich copy). */
  readonly copyText?: (text: string, target: MessageTarget) => void
  /** Write a link to the clipboard: `{ kind: "message" }` or `{ kind: "chat" }`. */
  readonly copyLink?: (destination: Destination) => void
  /** Open the emoji picker for the message; `anchor` and `button` are the quick action's rectangle and element when there is one. */
  readonly openReactionPicker?: (target: MessageTarget, anchor?: unknown, button?: unknown) => void
  /** Show a refusal or an uncertain outcome (a toast). */
  readonly notify?: (notice: ActionNotice) => void
  /** Go somewhere: in the focused pane (a reply thread), or where `intent` says. Without it Reply in Thread is left out. */
  readonly open?: (destination: Destination, intent?: OpenIntent) => void
  /** Take the user to where a thread's title is edited. Without it Rename Thread is left out. */
  readonly renameThread?: (chatId: ChatID) => void
  /** Ask for a folder's name and emoji (`editFolder`), starting with the emoji when `emoji`. Without it they are left out. */
  readonly editFolder?: (folder: SidebarFolder, emoji?: boolean) => void
  /**
   * The text the user has selected inside this message, trimmed, or
   * undefined. The menu then offers Copy Selected Text and, with `quote`,
   * Quote (Mac selection menu).
   */
  readonly selection?: (target: MessageTarget) => { readonly text: string; readonly copy: () => void } | undefined
  /** Reply to the message with `markdown` (quote lines) added to its chat's composer. */
  readonly quote?: (target: MessageTarget, markdown: string) => void
  /** Start selecting messages in its chat with this one (Select). Without it Select is left out. */
  readonly select?: (target: MessageTarget) => void
  /** Save the message's photo, video, voice or file to the device. Without it Save … is left out. */
  readonly saveMedia?: (target: MessageTarget) => void
  /** Put the message's photo on the clipboard. Call within the click (Safari). */
  readonly copyImage?: (target: MessageTarget) => void
  /** Pick a chat to forward the message to. Without it Forward is left out. */
  readonly forward?: (target: MessageTarget) => void
  /** A chat was archived; `undo` takes it back (the toast's Undo). */
  readonly archived?: (undo: () => void) => void
  /** Show a bot's answer to a button or form (a toast or an alert), and when it was pressed (`Date.now`). */
  readonly answer?: (answer: ActionAnswer, pressedAt: number) => void
  /**
   * True while the user has text selected in the message list. Copy Text's
   * shortcut then leaves Cmd/Ctrl+C to the browser, which copies the selection.
   */
  readonly isTextSelected?: () => boolean
  /**
   * Ask before deleting a sent message; call `proceed` when the user confirms
   * and nothing when they decline. Every delete path goes through it: the row
   * menu, the quick action, the keyboard command and the command bar. Without
   * the hook a delete runs at once. Cancelling a message that is still
   * sending never asks.
   */
  readonly confirmDelete?: (target: MessageTarget, proceed: () => void) => void
}

/** The icons the message row views draw (`MessageActionIcon` in `web/src/features/message`). */
export type MessageRowActionIcon = "reply" | "replyInThread" | "react" | "copy" | "copyLink" | "edit" | "delete" | "resend"

/**
 * One action of a message row, in the shape the row views take
 * (`MessageAction` in `web/src/features/message/actions.ts`).
 */
export type MessageRowAction = {
  readonly id: string
  readonly label: string
  readonly icon?: MessageRowActionIcon
  /** Shortcut hint for the menu, from the registry for the platform ("⌘R", "Ctrl+E"). */
  readonly shortcut?: string
  readonly enabled: boolean
  readonly destructive?: boolean
  /** Also a hover and focus quick action. */
  readonly quick?: boolean
  readonly group?: string
  readonly run: (invocation: { readonly rowId: MessageRowId; readonly via: "quick" | "menu"; readonly anchor?: unknown; readonly button?: unknown }) => void
}

/** One entry of a sidebar row's menu, in the shape the sidebar takes (`SidebarAction`). */
export type SidebarRowAction =
  | {
      readonly kind?: "action"
      readonly id: string
      readonly label: string
      readonly shortcut?: string
      readonly enabled?: boolean
      readonly destructive?: boolean
      readonly run: () => void
    }
  /** A choice among siblings, shown checked when current (the Notifications modes). */
  | { readonly kind: "radio"; readonly id: string; readonly label: string; readonly checked: boolean; readonly run: () => void }
  | { readonly kind: "submenu"; readonly id: string; readonly label: string; readonly actions: readonly SidebarRowAction[] }
  | { readonly kind: "separator"; readonly id: string }

/** The chat a message row ID belongs to (`${chatId}:...`). */
export const chatIdOfRowId = (rowId: MessageRowId): ChatID | undefined => {
  const colon = rowId.indexOf(":")
  return colon > 0 ? (rowId.slice(0, colon) as ChatID) : undefined
}

export type SessionActionsOptions = {
  readonly client: StoreClient
  readonly viewerId: UserID
  /** The resident chat model of a chat (`ChatCache.peek`). Actions on a chat that is not resident are disabled. */
  readonly chat: (chatId: ChatID) => ChatModel | undefined
  readonly intents?: IntentTracker
  /** For the menus' shortcut hints. Without it menus show none. */
  readonly platform?: OS
}

export class SessionActions {
  /** The message holding keyboard focus in a message list, which the message commands act on. */
  readonly focused: ReadSignal<MessageTarget | undefined>

  /** What the menus' lists read (`action-lists.ts`, not in the first download). Reading `hooks` in a computed follows them. */
  readonly lists: {
    readonly store: StoreClient["store"]
    readonly viewerId: UserID
    readonly hooks: ReadSignal<ActionHooks>
    /** Whether the chat is in memory: what acts through its model is disabled when it is not. */
    readonly resident: (chatId: ChatID) => boolean
    /** Send an intent; a refusal goes to `notify` as "Couldn't <what>". */
    readonly intent: (intent: Intent, what: string) => ActionHandle
    /** A command's shortcut as a menu shows it. */
    readonly shortcut: (commandId: string) => string | undefined
  }

  /** Closing and archiving chats, and taking it back. */
  readonly #closed: ClosedChats
  readonly #options: SessionActionsOptions
  readonly #focusedRowId = signal<MessageRowId | undefined>(undefined)
  readonly #hooks = signal<ActionHooks>({})
  #registry: CommandRegistry | undefined
  #unregister: (() => void) | undefined

  constructor(options: SessionActionsOptions) {
    this.#options = options
    const store = options.client.store
    this.lists = {
      store,
      viewerId: options.viewerId,
      hooks: this.#hooks,
      resident: (chatId) => options.chat(chatId) !== undefined,
      intent: (intent, what) => this.#dialogIntent(intent, what),
      shortcut: (commandId) => this.#shortcutHint(commandId),
    }
    this.#closed = new ClosedChats({
      send: (intent, what) => this.#dialogIntent(intent, what),
      dialog: (chatId) => {
        const dialogId = store.row("chat", chatId).peek()?.dialogId
        return dialogId === undefined ? undefined : store.row("dialog", dialogId).peek()
      },
    })
    this.focused = computed(() => {
      const rowId = this.#focusedRowId.get()
      if (rowId === undefined) return undefined
      const row = store.row("message", rowId).get()
      return row ? targetOf(row) : undefined
    })
  }

  /** The hooks the app attaches. Returns a function that detaches them. */
  attach(hooks: ActionHooks): () => void {
    this.#hooks.set(hooks)
    return () => {
      if (this.#hooks.peek() === hooks) this.#hooks.set({})
    }
  }

  /** The message list reports the row holding keyboard focus (undefined when none). */
  setFocused(rowId: MessageRowId | undefined): void {
    this.#focusedRowId.set(rowId)
  }

  // MARK: - Commands

  /** Register the message commands. Returns a function that unregisters them. */
  register(registry: CommandRegistry): () => void {
    this.#registry = registry
    const disposers = this.#commands().map((spec) => registry.register(spec))
    this.#unregister = () => {
      for (const dispose of disposers) dispose()
    }
    return () => this.dispose()
  }

  dispose(): void {
    this.#unregister?.()
    this.#unregister = undefined
    this.#registry = undefined
  }

  #commands(): CommandSpec[] {
    const ids = messageCommandIds
    const can = (ability: keyof MessageAbilities, hook?: keyof ActionHooks): ReadSignal<boolean> =>
      computed(() => {
        const target = this.focused.get()
        if (!target) return false
        if (hook && !this.#hooks.get()[hook]) return false
        return messageAbilities(target.row, this.#options.viewerId)[ability]
      })
    const onFocused = (run: (target: MessageTarget) => void) => () => {
      const target = this.focused.peek()
      if (target) run(target)
    }
    const copyText = can("copyText", "copyText")
    const common = { category: "message", scope: "timeline", whileTyping: "never" } as const
    return [
      {
        id: undoCloseCommandId,
        title: "Undo Closing Chat",
        category: "chat",
        shortcuts: { default: "Mod+Z" },
        // A text field takes back its own typing. The composer has the focus nearly always, and leaves the key alone when it is empty.
        whileTyping: (field) => (field as { isContentEditable?: unknown } | undefined)?.isContentEditable === true,
        inPalette: false,
        enabled: this.#closed.canUndo,
        run: () => void this.#closed.undo(),
      },
      {
        ...common,
        id: ids.reply,
        title: "Reply",
        // No key: the Mac's Cmd+R reloads the page in a browser.
        enabled: can("reply", "reply"),
        run: onFocused((target) => this.reply(target)),
      },
      {
        ...common,
        id: ids.edit,
        title: "Edit",
        shortcuts: { default: "Mod+E" },
        enabled: can("edit", "edit"),
        run: onFocused((target) => this.editMessage(target)),
      },
      {
        ...common,
        id: ids.addReaction,
        title: "Add Reaction…",
        // The Mac menu shows Cmd+E here too, where Edit already has it; left unbound.
        enabled: can("react", "openReactionPicker"),
        run: onFocused((target) => this.openReactionPicker(target)),
      },
      {
        ...common,
        id: ids.ack,
        title: "Ack",
        enabled: can("ack"),
        run: onFocused((target) => void this.toggleAck(target)),
      },
      {
        ...common,
        id: ids.copyLink,
        title: "Copy Message Link",
        enabled: can("copyLink", "copyLink"),
        run: onFocused((target) => this.copyLink(target)),
      },
      {
        ...common,
        id: ids.copyText,
        title: "Copy Text",
        shortcuts: { default: "Mod+C" },
        // Read when the key is pressed: a text selection keeps the browser's copy.
        enabled: {
          get: () => copyText.get(),
          peek: () => copyText.peek() && this.#hooks.peek().isTextSelected?.() !== true,
        },
        run: onFocused((target) => this.copyText(target)),
      },
      {
        ...common,
        id: ids.resend,
        title: "Resend",
        enabled: can("resend"),
        run: onFocused((target) => void this.resend(target)),
      },
      {
        ...common,
        id: ids.cancel,
        title: "Cancel",
        enabled: can("cancel"),
        run: onFocused((target) => void this.delete(target)),
      },
      {
        ...common,
        id: ids.delete,
        title: "Delete",
        // Mac: Cmd+Delete, for Delete and for Cancel on a message still sending.
        shortcuts: { default: "Mod+Backspace" },
        enabled: computed(() => {
          const target = this.focused.get()
          if (!target) return false
          const abilities = messageAbilities(target.row, this.#options.viewerId)
          return abilities.delete || abilities.cancel
        }),
        run: onFocused((target) => void this.delete(target)),
      },
    ]
  }

  // MARK: - What each action does

  reply(target: MessageTarget): void {
    this.#hooks.peek().reply?.(target)
  }

  /**
   * Open the message's reply thread. One it does not have yet opens at once and is made meanwhile
   * (`createReplyThread`); when the device has no ID for it, once the server has made it.
   */
  async replyInThread(target: MessageTarget): Promise<void> {
    const open = this.#hooks.peek().open
    if (!open || target.messageId === undefined) return
    const existing = target.row.replies?.chatId
    if (existing !== undefined) {
      open({ kind: "thread", parentChatId: target.chatId, threadId: existing })
      return
    }
    const handle = this.#dialogIntent(
      { kind: "createReplyThread", chatId: target.chatId, messageId: target.messageId },
      "start the thread",
    )
    const first = await handle
    if (first.status !== "accepted") return
    let { created } = first
    if (!created) {
      const outcome = await handle.outcome
      if (outcome.status === "confirmed") created = outcome.created
    }
    if (created?.chatId !== undefined) open({ kind: "thread", parentChatId: target.chatId, threadId: created.chatId })
  }

  /** Forward messages to a chat (the picker's choice); refusals go to `notify`. */
  forwardTo(targets: MessageTarget | readonly MessageTarget[], toChatId: ChatID): ActionHandle | undefined {
    const list = Array.isArray(targets) ? (targets as readonly MessageTarget[]) : [targets as MessageTarget]
    const first = list[0]
    if (!first) return undefined
    // One chat's sent messages, oldest first: they arrive in the order they were written.
    const messageIds = list
      .filter((target) => target.chatId === first.chatId)
      .flatMap((target) => (target.messageId === undefined ? [] : [target.messageId]))
      .sort(compareMessageIds)
    if (messageIds.length === 0) return undefined
    return this.#dialogIntent(
      { kind: "forwardMessages", chatId: first.chatId, messageIds, toChatId },
      messageIds.length === 1 ? "forward the message" : "forward the messages",
    )
  }

  /** Every target can be deleted by the viewer (the selection bar's Delete). */
  canDeleteAll(targets: readonly MessageTarget[]): boolean {
    return targets.length > 0 && targets.every((target) => messageAbilities(target.row, this.#options.viewerId).delete)
  }

  /** Delete several messages of one chat at once, without asking (the caller asked). */
  deleteMany(targets: readonly MessageTarget[]): ActionHandle | undefined {
    const first = targets[0]
    const chat = first ? this.#options.chat(first.chatId) : undefined
    if (!first || !chat) return undefined
    return this.#report(chat.deleteRows(targets.filter((target) => target.chatId === first.chatId).map((target) => target.key)))
  }

  editMessage(target: MessageTarget): void {
    this.#hooks.peek().edit?.(target)
  }

  openReactionPicker(target: MessageTarget, anchor?: unknown, button?: unknown): void {
    this.#hooks.peek().openReactionPicker?.(target, anchor, button)
  }

  copyText(target: MessageTarget): void {
    this.#hooks.peek().copyText?.(target.row.text, target)
  }

  copyLink(target: MessageTarget): void {
    if (target.messageId === undefined) return
    this.#hooks.peek().copyLink?.({ kind: "message", chatId: target.chatId, messageId: target.messageId })
  }

  /**
   * Delete the message, or cancel it while it is sending. With a
   * `confirmDelete` hook a sent message is deleted only after the user
   * confirms, and this returns undefined (the outcome still reaches `notify`).
   * Refusals go to `notify`.
   */
  delete(target: MessageTarget): ActionHandle | undefined {
    const confirm = this.#hooks.peek().confirmDelete
    if (confirm && !messageAbilities(target.row, this.#options.viewerId).cancel) {
      confirm(target, () => void this.#deleteNow(target))
      return undefined
    }
    return this.#deleteNow(target)
  }

  #deleteNow(target: MessageTarget): ActionHandle | undefined {
    const chat = this.#options.chat(target.chatId)
    if (!chat) return undefined
    return this.#report(chat.deleteRows([target.key]))
  }

  resend(target: MessageTarget): ActionHandle | undefined {
    const chat = this.#options.chat(target.chatId)
    if (!chat) return undefined
    return this.#report(chat.resend(target.key))
  }

  /** Add or remove the viewer's reaction (a reaction chip or the picker). Refusals go to `notify`. */
  toggleReaction(target: MessageTarget, emoji: string): ActionHandle | undefined {
    const chat = this.#options.chat(target.chatId)
    if (!chat || target.messageId === undefined) return undefined
    return this.#report(chat.toggleReaction(target.messageId, emoji))
  }

  /** Ack the message, or take the viewer's Ack back. Refusals go to `notify`. */
  toggleAck(target: MessageTarget): ActionHandle | undefined {
    const chat = this.#options.chat(target.chatId)
    if (!chat || target.messageId === undefined) return undefined
    return this.#report(chat.toggleAck(target.messageId))
  }

  /** Add a reaction, never removing it: undefined when the viewer's is already there, or the message can't be reacted to. */
  addReaction(target: MessageTarget, emoji: string): ActionHandle | undefined {
    const chat = this.#options.chat(target.chatId)
    if (!chat || target.messageId === undefined || !messageAbilities(target.row, this.#options.viewerId).react) return undefined
    if (target.row.reactions?.some((reaction) => reaction.emoji === emoji && reaction.mine)) return undefined
    return this.#report(chat.react(target.messageId, emoji))
  }

  /** Press a bot button. The bot's answer goes to `answer`, a refusal to `notify`. */
  invokeAction(target: MessageTarget, actionId: string): ActionHandle | undefined {
    const chat = this.#options.chat(target.chatId)
    if (!chat || target.messageId === undefined) return undefined
    return this.#report(chat.invokeAction(target.messageId, actionId))
  }

  /** The target of a message row ID, when its row is in the store. */
  target(rowId: MessageRowId): MessageTarget | undefined {
    const row = this.#options.client.store.peekRow(rowKey("message", rowId)) as MessageRow | undefined
    return row?.kind === "message" ? targetOf(row) : undefined
  }

  /** Put a chat or a folder somewhere else in the sidebar (its row was dragged there). False when it cannot go there. */
  moveInSidebar = async (moved: SidebarNeighbor, place: SidebarPlace): Promise<boolean> => {
    const sent =
      typeof moved === "string"
        ? this.#dialogIntent({ kind: "moveDialog", chatId: moved, ...place }, "move the chat")
        : this.#dialogIntent({ kind: "moveFolder", ...moved, ...place }, "move the folder")
    return (await sent).status === "accepted"
  }

  /** A folder with this chat in it, where the chat is, or on top for one from another folder. The server names it. */
  createFolderWith(item: Pick<SidebarItem, "chatId" | "dialogId">): void {
    const { order, pinned, pinnedOrder, folderId } = this.#options.client.store.row("dialog", item.dialogId).peek() ?? {}
    // An order that is still on its way is no place, nor is one between the chats of a folder.
    const known = order && !order.startsWith("~") && folderId === undefined
    // A chat keeps its place among the pinned when it is unpinned.
    const place = known ? { order, ...(pinned && pinnedOrder ? { pinnedOrder } : {}) } : undefined
    void this.#dialogIntent({ kind: "createFolder", chatIds: [item.chatId], ...(place ? { place } : {}) }, "create the folder")
  }

  /** Take a folder away with the chats in it, `undoCloseCommandId` brings them back; or leave the chats. */
  removeFolder(folder: SidebarFolder, chatIds: readonly ChatID[], closeChats: boolean): void {
    const row = this.#options.client.store.row("folder", folder.id).peek()
    if (closeChats && row) this.#closed.closeFolder(row, chatIds)
    else void this.#dialogIntent({ kind: "deleteFolder", folderId: folder.id, closeChats }, "remove the folder")
  }

  /** Close chats: they leave the sidebar. `undoCloseCommandId` takes them back together. */
  closeChats(chatIds: readonly ChatID[]): void {
    this.#closed.close(chatIds)
  }

  /** Archive a chat, with an Undo (the `archived` hook), or unarchive it. */
  archiveChat(chatId: ChatID, archived: boolean): void {
    if (archived) this.#closed.archive(chatId, this.#offerUndo)
    else void this.#dialogIntent({ kind: "setDialogArchived", chatId, archived }, "unarchive the chat")
  }

  /** Something else is archiving a chat, and says itself when it could not (Chat Info's switch): the same Undo. */
  archiving(chatId: ChatID, sent: ActionHandle): void {
    this.#closed.archiving(chatId, sent, this.#offerUndo)
  }

  #offerUndo = (undo: () => void) => this.#hooks.peek().archived?.(undo)

  /** Follow a thread, or stop. */
  followThread(chatId: ChatID, follow: boolean): ActionHandle {
    const mode = follow ? "following" : "unfollowed"
    return this.#dialogIntent({ kind: "setDialogFollow", chatId, mode }, follow ? "follow the thread" : "unfollow the thread")
  }

  /** Take the user to where a thread's title is edited (`renameThread` hook). */
  renameThread(chatId: ChatID): void {
    this.#hooks.peek().renameThread?.(chatId)
  }

  /** Tell the user about an outcome that nothing on screen shows. */
  notify(notice: ActionNotice): void {
    this.#hooks.peek().notify?.(notice)
  }

  #dialogIntent(intent: Intent, what: string): ActionHandle {
    return this.#report(this.#send(intent, what))
  }

  #send(intent: Intent, what: string): ActionHandle {
    const { client, intents } = this.#options
    return actionHandle(client.intent(intent), what, { store: client.store, ...(intents ? { tracker: intents } : {}) })
  }

  /** Tell the user about a refusal or an uncertain outcome, once; pass a bot's answer on. */
  #report(handle: ActionHandle): ActionHandle {
    const pressedAt = Date.now()
    void handle.then((first) => {
      if (first.status !== "accepted") {
        this.notify(first.notice)
        return
      }
      void handle.outcome.then((outcome) => {
        if (outcome.status === "confirmed") {
          if (outcome.answer) this.#hooks.peek().answer?.(outcome.answer, pressedAt)
        } else if (outcome.status === "rejected" || !first.created) {
          // What is here already and still on its way goes out on the next connection: nothing to say.
          this.notify(outcome.notice)
        }
      })
    })
    return handle
  }

  #shortcutHint(commandId: string): string | undefined {
    const platform = this.#options.platform
    const command = this.#registry?.get(commandId)
    if (!platform || !command) return undefined
    const combo = command.shortcutsFor(platform)[0]
    return combo ? formatCombo(combo, platform) : undefined
  }
}

export const targetOf = (row: MessageRow): MessageTarget => ({
  chatId: row.chatId,
  rowId: row.id,
  key: rowKey("message", row.id),
  ...(row.messageId !== undefined ? { messageId: row.messageId } : {}),
  row,
})
