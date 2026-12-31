/**
 * What the menus of a chat's title strip and of its pinned bar offer, and the
 * dialogs their last items open.
 */

import { memberRowId, type ChatRow, type DialogRow, type Intent, type MemberRow, type UserRow } from "@inline/core-protocol"
import type { MessageID } from "@inline/ids"
import { signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import type { MenuEntry } from "@inline/ui"
import { toAppUrl } from "@inline/view"
import { actionHandle, chatTitle, type AccountSession, type ChatModel, type PinnedBarState } from "@inline/view/features"
import { Show } from "solid-js"
import { openThreadEdit } from "../../app/chat-info-pane"
import { autoDeleteEntry } from "./auto-delete"
import { ChatExitLauncher } from "./ChatExitDialog"
import { ClearHistoryLauncher } from "./ClearHistoryDialog"
import { chatExit, type ChatExit } from "./chat-exit"
import type { ChatTranslation } from "./chat-translation"
import { canClearHistory } from "./clear-history-rule"
import type { ConfirmRequest } from "./message-actions"
import { Nudge, offersNudge } from "./nudge"
import type { ContentToast } from "./chat-content"
import { defaultFollowsParent, NOTIFICATION_MODES, notificationMode, notificationModeLabel } from "./notification-modes"

/** What the menus act through. Read when an item is chosen. */
export type ChatMenuActions = {
  readonly onOpenPeople: () => void
  /** Copy to the clipboard, with its toast. Without it the copy items are left out. */
  readonly copy?: (text: string, what: string) => void
  /** Copy a text that is on its way, inside the click; false when it was not copied. Without it Copy Markdown is left out. */
  readonly copyLater?: (text: Promise<string>) => Promise<boolean>
  /** A short confirmation ("History deleted"). */
  readonly toast?: (toast: ContentToast) => void
  /** The app's alert, for an Urgent Nudge. */
  readonly ask: (request: ConfirmRequest) => void
  /** The chat's translation, for "Translate Messages". */
  readonly translation?: Pick<ChatTranslation, "enabled" | "setEnabled">
}

export type ChatMenusOptions = {
  readonly session: AccountSession
  /** Without `send` nothing offers a nudge. */
  readonly chat: Pick<ChatModel, "chatId"> & Partial<Pick<ChatModel, "send">>
  readonly dialog: ReadSignal<DialogRow | undefined>
  /** Without `onOpenPeople`, in Chat Info itself, its item is left out. */
  readonly actions: Omit<ChatMenuActions, "onOpenPeople"> & Partial<Pick<ChatMenuActions, "onOpenPeople">>
  /** The agent's row under the composer, in a chat with an agent whose settings it can show. */
  readonly agentControls?: { readonly offered: ReadSignal<boolean>; readonly shown: ReadSignal<boolean>; set(shown: boolean): void }
}

const isSending = (chat: ChatMenusOptions["chat"]): chat is Pick<ChatModel, "chatId" | "send"> => chat.send !== undefined

/** The menus of one title strip. Its lists are read in the menus' computeds: they follow the chat while open. */
export class ChatMenus {
  readonly options: ChatMenusOptions
  /** The dialog an item opened. Each choice is a new object, and a fresh dialog. */
  readonly clearing = signal<object | undefined>(undefined)
  readonly exiting = signal<{ readonly exit: ChatExit } | undefined>(undefined)
  readonly nudge: Nudge | undefined
  #stopSpace: Dispose | undefined

  constructor(options: ChatMenusOptions) {
    this.options = options
    const { chat } = options
    this.nudge = isSending(chat)
      ? new Nudge({
          chat,
          ask: (request) => options.actions.ask(request),
          toast: (toast) => options.actions.toast?.(toast),
        })
      : undefined
  }

  /** The bell: like the account, all, mentions, none. */
  notifications(): MenuEntry[] {
    const { chat, dialog } = this.options
    const { chatId } = chat
    const selected = notificationMode(dialog.get())
    const followsParent = defaultFollowsParent(this.#chat())
    return NOTIFICATION_MODES.map((mode) => ({
      type: "radio",
      id: mode,
      label: notificationModeLabel(mode),
      checked: selected === mode,
      ...(mode === "default" && followsParent ? { detail: "Same as the parent chat" } : {}),
      onSelect: () => this.#run({ kind: "setDialogNotifications", chatId, mode }, "change the chat's notifications"),
    }))
  }

  /** Nudge and Urgent Nudge, in a direct chat with a person. */
  nudges(): MenuEntry[] {
    const { nudge } = this
    if (!nudge || !offersNudge(this.#chat(), this.#peer())) return []
    const disabled = nudge.sending.get()
    return [
      { type: "item", id: "nudge", label: "Nudge", disabled, onSelect: () => nudge.send() },
      { type: "item", id: "urgentNudge", label: "Urgent Nudge…", destructive: true, disabled, onSelect: () => nudge.askUrgent() },
    ]
  }

  /** "…": the everyday items of the Mac toolbar's menu, in its order. `notifications`: also the bell's menu, where the strip has no bell. */
  more(options: { notifications?: boolean } = {}): MenuEntry[] {
    const { actions, chat: { chatId }, dialog, session } = this.options
    untracked(() => this.followRole())
    const row = dialog.get()
    const archived = row?.archived === true
    const unread = (row?.unreadCount ?? 0) > 0 || row?.unreadMark === true || (row?.unreadMentionsCount ?? 0) + (row?.unreadReactionsCount ?? 0) > 0
    const { copy, translation } = actions
    const { agentControls } = this.options
    const view: MenuEntry[] = [
      ...(translation
        ? [
            {
              type: "checkbox" as const,
              id: "translate",
              label: "Translate Messages",
              checked: translation.enabled.get(),
              onCheckedChange: (checked: boolean) => void translation.setEnabled(checked),
            },
          ]
        : []),
      ...(agentControls?.offered.get()
        ? [
            {
              type: "checkbox" as const,
              id: "agentControls",
              label: "Show Agent Controls",
              checked: agentControls.shown.get(),
              onCheckedChange: (checked: boolean) => agentControls.set(checked),
            },
          ]
        : []),
    ]
    // The Mac's last group: Delete History, then the way out of the thread.
    const exit = chatExit(this.#chat(), session.userId)
    const nudges = this.nudges()
    const clearable = canClearHistory(this.#chat(), session.userId, this.#member())
    const pinned = row?.pinned === true
    const place: MenuEntry[] = []
    const chat = this.#chat()
    if (chat && chat.peerUserId === undefined) {
      place.push({ type: "item", id: "rename", label: "Rename Chat…", onSelect: () => session.actions.renameThread(chatId) })
      const role = this.#member()?.role
      // Those who may move it, as the form this opens (Chat Info, Edit).
      if (chat.createdBy === session.userId || role === "owner" || role === "admin") {
        place.push({
          type: "item",
          id: "move",
          label: chat.spaceId === undefined ? "Move to Space…" : "Move Out of Space…",
          onSelect: () => openThreadEdit(session.workspace, chatId),
        })
      }
    }
    if (row && (archived || (row.open !== true && !pinned))) {
      place.push({
        type: "item",
        id: "keep",
        label: "Keep in Sidebar",
        onSelect: () => this.#run({ kind: "setDialogOpen", chatId, open: true }, "keep the chat"),
      })
    }
    const { onOpenPeople } = actions
    const entries: MenuEntry[] = [
      ...(onOpenPeople ? [{ type: "item" as const, id: "info", label: "Chat Info", onSelect: () => onOpenPeople() }] : []),
      ...(options.notifications ? [{ type: "submenu" as const, id: "notifications", label: "Notifications", items: () => this.notifications() }] : []),
      ...(nudges.length > 0 ? [{ type: "separator" as const, id: "nudges" }, ...nudges] : []),
      ...(copy
        ? ([
            { type: "separator", id: "copy" },
            {
              type: "item",
              id: "link",
              label: "Copy Link",
              onSelect: () => copy(toAppUrl({ kind: "chat", chatId }, location.origin), "Link copied"),
            },
            // The server makes one of a thread only.
            ...(actions.copyLater && chat && chat.peerUserId === undefined
              ? [{ type: "item" as const, id: "markdown", label: "Copy Markdown", onSelect: () => void this.#copyMarkdown() }]
              : []),
            { type: "item", id: "id", label: "Copy Chat ID", onSelect: () => copy(String(chatId), "Chat ID copied") },
          ] satisfies MenuEntry[])
        : []),
      ...(place.length > 0 ? [{ type: "separator" as const, id: "place" }, ...place] : []),
      { type: "separator", id: "state" },
      {
        type: "item",
        id: "pin",
        label: pinned ? "Unpin" : "Pin",
        onSelect: () => this.#run({ kind: "setDialogPinned", chatId, pinned: !pinned }, pinned ? "unpin the chat" : "pin the chat"),
      },
      unread
        ? { type: "item", id: "read", label: "Mark as Read", onSelect: () => this.#run({ kind: "readAll", chatId }, "mark the chat read") }
        : { type: "item", id: "unread", label: "Mark as Unread", onSelect: () => this.#run({ kind: "markUnread", chatId }, "mark the chat unread") },
      {
        type: "item",
        id: "archive",
        label: archived ? "Unarchive" : "Archive",
        onSelect: () => session.actions.archiveChat(chatId, !archived),
      },
      ...(view.length > 0 ? [{ type: "separator" as const, id: "view" }, ...view] : []),
      ...(clearable || exit ? [{ type: "separator" as const, id: "danger" }] : []),
      ...(clearable
        ? [
            autoDeleteEntry({
              session,
              chatId,
              current: () => untracked(() => this.#chat())?.autoDeletePeriod ?? 0,
              ask: (request) => actions.ask(request),
              toast: (toast) => actions.toast?.(toast),
            }),
            {
              type: "item" as const,
              id: "clearHistory",
              label: "Delete History…",
              destructive: true,
              onSelect: () => this.clearing.set({}),
            },
          ]
        : []),
      ...(exit
        ? [
            {
              type: "item" as const,
              id: "exit",
              label: exit === "delete" ? "Delete Chat…" : "Leave Chat…",
              destructive: true,
              onSelect: () => this.exiting.set({ exit }),
            },
          ]
        : []),
    ]
    // A group starts with its line: the first one has nothing above it.
    return entries[0]?.type === "separator" ? entries.slice(1) : entries
  }

  /** The chat's title, for the dialogs. */
  title(): string {
    const chat = this.#chat()
    return chatTitle(chat, this.#peer(), chat?.peerUserId)
  }

  dispose(): void {
    this.#stopSpace?.()
  }

  /** The other person of a direct chat. */
  #peer(): UserRow | undefined {
    const peerUserId = this.#chat()?.peerUserId
    const row = peerUserId === undefined ? undefined : this.options.session.client.store.row("user", peerUserId).get()
    return row?.kind === "user" ? (row as UserRow) : undefined
  }

  #chat(): ChatRow | undefined {
    const row = this.options.session.client.store.row("chat", this.options.chat.chatId).get()
    return row?.kind === "chat" ? (row as ChatRow) : undefined
  }

  /** The viewer's row in the thread's space. */
  #member(): MemberRow | undefined {
    const { client, userId } = this.options.session
    const spaceId = this.#chat()?.spaceId
    const row = spaceId === undefined ? undefined : client.store.row("member", memberRowId({ spaceId }, userId)).get()
    return row?.kind === "member" ? (row as MemberRow) : undefined
  }

  /** The viewer's role in the thread's space, for Delete History: asked for as the pointer or focus nears "…", so the menu opens with all its items, and kept while the strip is there. */
  followRole(): void {
    const chat = this.#chat()
    if (this.#stopSpace || !chat?.spaceId || chat.peerUserId !== undefined) return
    const handle = this.options.session.client.subscribe({ kind: "spaceMembers", spaceId: chat.spaceId })
    this.#stopSpace = () => handle.unsubscribe()
  }

  /** The thread's latest messages, for a document or an agent. The clipboard waits for them inside the click. */
  async #copyMarkdown(): Promise<void> {
    const { session, chat: { chatId }, actions } = this.options
    const { client, intents: tracker } = session
    const { outcome } = actionHandle(client.intent({ kind: "chatTranscript", chatId }), "copy the thread", { store: client.store, tracker })
    const transcript = outcome.then((result) => {
      if (result.status !== "confirmed" || !result.transcript) throw new Error("no transcript")
      return result.transcript
    })
    const copied = await actions.copyLater!(transcript.then(({ markdown }) => markdown))
    const result = await outcome
    if (result.status === "rejected") return session.actions.notify(result.notice)
    // Without an answer there will be none: asking again is all there is to do.
    if (!copied || result.status === "uncertain") return actions.toast?.({ title: "Failed to copy the thread", tone: "error" })
    const { hasMore, messageCount } = await transcript
    actions.toast?.({ title: hasMore ? `Copied the latest ${messageCount.toLocaleString()} messages as Markdown` : "Copied as Markdown", tone: "success" })
  }

  #run(intent: Intent, what: string): void {
    void this.options.session.actions.lists.intent(intent, what)
  }
}

/** The dialogs the last items open. */
export function ChatMenuDialogs(props: { menus: ChatMenus }) {
  const options = () => props.menus.options
  return (
    <>
      <Show when={props.menus.clearing.get()} keyed>
        {(_request) => (
          <ClearHistoryLauncher
            session={options().session}
            chatId={options().chat.chatId}
            chatTitle={props.menus.title()}
            onDone={() => options().actions.toast?.({ title: "History deleted", tone: "neutral" })}
          />
        )}
      </Show>
      <Show when={props.menus.exiting.get()} keyed>
        {(exiting) => (
          <ChatExitLauncher
            session={options().session}
            chatId={options().chat.chatId}
            exit={exiting.exit}
            chatTitle={props.menus.title()}
            onDone={(done) => options().actions.toast?.({ title: done, tone: "neutral" })}
          />
        )}
      </Show>
    </>
  )
}

type PinActions = {
  readonly onOpen: (messageId: MessageID) => void
  readonly unpin: (messageIds: readonly MessageID[]) => void
  readonly ask: (request: ConfirmRequest) => void
}

const unpinEntries = ({ messageIds, shown }: PinnedBarState, actions: PinActions): MenuEntry[] => {
  if (shown === undefined) return []
  const count = messageIds.length
  return [
    { type: "item", id: "unpin", label: "Unpin", onSelect: () => actions.unpin([shown]) },
    ...(count > 1
      ? [
          {
            type: "item" as const,
            id: "unpinAll",
            label: `Unpin All ${count} Messages…`,
            onSelect: () =>
              actions.ask({
                title: `Unpin all ${count} messages?`,
                description: "They will be unpinned for everyone in this chat.",
                confirmLabel: "Unpin All",
                run: () => actions.unpin(messageIds),
              }),
          },
        ]
      : []),
  ]
}

/** The pinned bar's: its pin, or all of them. */
export const pinnedEntries = (state: PinnedBarState, actions: PinActions): MenuEntry[] => {
  const { shown } = state
  if (shown === undefined) return []
  return [{ type: "item", id: "go", label: "Go to Message", onSelect: () => actions.onOpen(shown) }, ...unpinEntries(state, actions)]
}

/** The list at the bar's end: every pin, the newest first, with a check on the shown one, then unpinning. */
export const pinnedListEntries = (state: PinnedBarState, describe: (id: MessageID) => string | undefined, actions: PinActions): MenuEntry[] => [
  ...[...state.messageIds].reverse().map(
    (id): MenuEntry => ({
      type: "radio",
      id: `pin:${id}`,
      label: describe(id) ?? "Pinned message unavailable",
      checked: id === state.shown,
      onSelect: () => actions.onOpen(id),
    }),
  ),
  { type: "separator", id: "unpinning" },
  ...unpinEntries(state, actions),
]
