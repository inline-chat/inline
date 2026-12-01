/**
 * The trailing end of a chat's title strip (Mac `Features/Chat/Toolbar`):
 * for a thread, the first participants' faces and their count, which open
 * Chat Info; and the chat's notifications, a bell that shows the chat's mode
 * (follow the account, all, mentions, none) and changes it from its menu.
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import type { ChatRow, DialogRow, Intent, MemberRow, RowKey, UserRow } from "@inline/core-protocol"
import { memberRowId } from "@inline/core-protocol"
import type { ChatID, SpaceID } from "@inline/ids"
import { computed, type ReadSignal } from "@inline/reactive"
import { createDerivedModel, createModel } from "@inline/reactive/solid"
import { LazyContextMenu } from "@inline/ui"
import { Avatar, IconButton, LazyMenuContent, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { toAppUrl } from "@inline/view"
import { actionHandle, chatTitle, type AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { createSignal, For, Show } from "solid-js"
import { canClearHistory } from "./clear-history-rule"
import { chatExit, type ChatExit } from "./chat-exit"
import type { ChatTranslation } from "./chat-translation"

/** The Delete History dialog's code, loaded when it is first chosen. */
type ClearHistoryChunk = typeof import("./ClearHistoryDialog")
type ChatExitChunk = typeof import("./ChatExitDialog")

type Mode = "default" | "all" | "mentions" | "none"

const MODES: readonly { mode: Mode; label: string }[] = [
  { mode: "default", label: "Default" },
  { mode: "all", label: "All Messages" },
  { mode: "mentions", label: "Mentions" },
  { mode: "none", label: "None" },
]

/** The chat's people while its pane is open (a thread's roster; a direct chat has none to show). */
class ToolbarModel {
  readonly people: ReadSignal<{ readonly users: readonly UserRow[]; readonly count: number }>
  readonly dialog: ReadSignal<DialogRow | undefined>
  readonly chat: ReadSignal<ChatRow | undefined>
  readonly title: ReadSignal<string>
  /** Whether "Delete History…" is offered (`canClearHistory`); a space thread knows once `ensureRole` has the viewer's role. */
  readonly clearable: ReadSignal<boolean>
  readonly #session: AccountSession
  readonly #stopChat: () => void
  readonly #stop: () => void
  #stopSpace: (() => void) | undefined

  constructor(session: AccountSession, chatId: ChatID, roster: boolean) {
    this.#session = session
    // The `chat` query brings the chat's dialog row and keeps it current, whatever the sidebar shows.
    const chatSub = session.client.subscribe({ kind: "chat", chatId })
    this.#stopChat = () => chatSub.unsubscribe()
    this.dialog = session.dialogFor(chatId)
    const store = session.client.store
    this.chat = computed(() => {
      const row = store.row("chat", chatId).get()
      return row?.kind === "chat" ? (row as ChatRow) : undefined
    })
    this.title = computed(() => {
      const chat = this.chat.get()
      const peer = chat?.peerUserId === undefined ? undefined : store.row("user", chat.peerUserId).get()
      return chatTitle(chat, peer?.kind === "user" ? (peer as UserRow) : undefined, chat?.peerUserId)
    })
    this.clearable = computed(() => {
      const chat = this.chat.get()
      const space = chat?.spaceId
      const member = space === undefined ? undefined : store.row("member", memberRowId({ spaceId: space }, session.userId)).get()
      return canClearHistory(chat, session.userId, member?.kind === "member" ? (member as MemberRow) : undefined)
    })
    if (!roster) {
      this.people = computed(() => ({ users: [], count: 0 }))
      this.#stop = () => {}
      return
    }
    const handle = session.client.subscribe({ kind: "chatParticipants", chatId })
    this.#stop = () => handle.unsubscribe()
    this.people = computed(() => {
      // People only: the roster also lists the groups with access.
      const members = (handle.list.get() as RowKey[]).flatMap((key) => {
        const row = store.rowByKey(key).get() as MemberRow | undefined
        return row?.kind === "member" ? [row] : []
      })
      const users: UserRow[] = []
      for (const member of members.slice(0, 3)) {
        const user = store.row("user", member.userId).get() as UserRow | undefined
        if (user) users.push(user)
      }
      return { users, count: members.length }
    })
  }

  /** The viewer's role in the thread's space, for the menu (asked for when the menu opens, kept while the pane is). */
  ensureRole(): void {
    const chat = this.chat.peek()
    if (this.#stopSpace || !chat?.spaceId || chat.peerUserId !== undefined) return
    const space: SpaceID = chat.spaceId
    const handle = this.#session.client.subscribe({ kind: "spaceMembers", spaceId: space })
    this.#stopSpace = () => handle.unsubscribe()
  }

  dispose(): void {
    this.#stop()
    this.#stopChat()
    this.#stopSpace?.()
  }
}

type ChatToolbarProps = {
  session: AccountSession
  chatId: ChatID
  isDirect: boolean
  onOpenPeople: () => void
  /** Copy to the clipboard, with its toast. Without it the copy items are left out. */
  copy?: (text: string, what: string) => void
  /** A short confirmation ("History deleted"). */
  toast?: (title: string) => void
  /** The chat's translation, for "Translate Messages". */
  translation?: Pick<ChatTranslation, "enabled" | "setEnabled">
}

export function ChatToolbar(props: ChatToolbarProps) {
  // Rebuilt when the chat turns out to be direct (or not) once its header loads; the menus and
  // dialogs are built again with it (keyed).
  const model = createDerivedModel(() => new ToolbarModel(props.session, props.chatId, !props.isDirect))
  return (
    <Show when={model()} keyed>
      {(current) => <ToolbarBody model={current} toolbar={props} />}
    </Show>
  )
}

/**
 * One toolbar model's controls (keyed above): `model`, and the session and
 * chat it was built for, are fixed for its life. `toolbar` is the toolbar's
 * props, read where used.
 */
function ToolbarBody(props: { model: ToolbarModel; toolbar: ChatToolbarProps }) {
  const model = props.model
  const mode = (): Mode => model.dialog.get()?.notificationMode ?? "default"
  const menu = createModel(() => {
    const current = model
    const session = props.toolbar.session
    const chatId = props.toolbar.chatId
    return new LazyContextMenu({
      label: "Notifications",
      items: () => {
        const selected: Mode = current.dialog.get()?.notificationMode ?? "default"
        return MODES.map(({ mode: value, label }) => ({
          type: "radio" as const,
          id: value,
          label,
          checked: selected === value,
          onSelect: () =>
            void actionHandle(session.client.intent({ kind: "setDialogNotifications", chatId, mode: value }), "change the chat's notifications", {
              store: session.client.store,
              tracker: session.intents,
            }),
        }))
      },
    })
  })
  const modeLabel = () => MODES.find((entry) => entry.mode === mode())?.label ?? "Default"
  // Delete History: its code loads when chosen; each choice mounts a fresh, open dialog.
  const [clearing, setClearing] = createSignal<{ readonly chunk: ClearHistoryChunk } | undefined>(undefined)
  // Delete or Leave Chat: its code loads when chosen, like Delete History.
  const [exiting, setExiting] = createSignal<{ readonly chunk: ChatExitChunk; readonly exit: ChatExit } | undefined>(undefined)
  const openExit = (exit: ChatExit) => void import("./ChatExitDialog").then((chunk) => setExiting({ chunk, exit }))
  const openClearHistory = () => void import("./ClearHistoryDialog").then((chunk) => setClearing({ chunk }))
  // "…": the Mac toolbar menu's everyday items. The callbacks (`props.toolbar.copy`, ...) are read when it opens.
  const more = createModel(() => {
    const current = model
    const session = props.toolbar.session
    const chatId = props.toolbar.chatId
    return new LazyContextMenu({
      label: "Chat actions",
      items: () => {
        // Read with `get`: the menu keeps its entries in a computed, current while these change.
        const row = current.dialog.get()
        const archived = row?.archived === true
        const unread = (row?.unreadCount ?? 0) > 0 || row?.unreadMark === true
        const run = (intent: Intent, what: string) =>
          void actionHandle(session.client.intent(intent), what, { store: session.client.store, tracker: session.intents })
        const copy = props.toolbar.copy
        const translation = props.toolbar.translation
        return [
          { type: "item" as const, id: "info", label: "Chat Info", onSelect: () => props.toolbar.onOpenPeople() },
          ...(copy
            ? [
                { type: "separator" as const, id: "copy" },
                {
                  type: "item" as const,
                  id: "link",
                  label: "Copy Link",
                  onSelect: () => copy(toAppUrl({ kind: "chat", chatId }, location.origin), "Link copied"),
                },
                { type: "item" as const, id: "id", label: "Copy Chat ID", onSelect: () => copy(String(chatId), "Chat ID copied") },
              ]
            : []),
          ...(translation
            ? [
                { type: "separator" as const, id: "translation" },
                {
                  type: "checkbox" as const,
                  id: "translate",
                  label: "Translate Messages",
                  checked: translation.enabled.get(),
                  onCheckedChange: (checked: boolean) => void translation.setEnabled(checked),
                },
              ]
            : []),
          { type: "separator" as const, id: "state" },
          unread
            ? { type: "item" as const, id: "read", label: "Mark as Read", onSelect: () => run({ kind: "readAll", chatId }, "mark the chat read") }
            : { type: "item" as const, id: "unread", label: "Mark as Unread", onSelect: () => run({ kind: "markUnread", chatId }, "mark the chat unread") },
          {
            type: "item" as const,
            id: "archive",
            label: archived ? "Unarchive" : "Archive",
            onSelect: () => run({ kind: "setDialogArchived", chatId, archived: !archived }, archived ? "unarchive the chat" : "archive the chat"),
          },
          ...(() => {
            // The Mac's last group: Delete History, then the way out of the thread.
            const exit = chatExit(current.chat.get(), session.userId)
            const danger = [
              ...(current.clearable.get()
                ? [{ type: "item" as const, id: "clearHistory", label: "Delete History…", destructive: true, onSelect: openClearHistory }]
                : []),
              ...(exit
                ? [
                    {
                      type: "item" as const,
                      id: "exit",
                      label: exit === "delete" ? "Delete Chat…" : "Leave Chat…",
                      destructive: true,
                      onSelect: () => openExit(exit),
                    },
                  ]
                : []),
            ]
            return danger.length > 0 ? [{ type: "separator" as const, id: "danger" }, ...danger] : []
          })(),
        ]
      },
    })
  })
  const people = () => model.people.get()
  return (
    <div {...stylex.attrs(styles.toolbar)}>
      {/* A thread keeps the faces' place while its roster arrives, so the title does not move. */}
      <Show when={!props.toolbar.isDirect && people().count === 0}>
        <span aria-hidden="true" {...stylex.attrs(styles.peopleSpace)} />
      </Show>
      <Show when={people().count > 0}>
        <button
          type="button"
          aria-label={`${people().count} ${people().count === 1 ? "participant" : "participants"}, Chat Info`}
          onClick={() => props.toolbar.onOpenPeople()}
          {...stylex.attrs(styles.people)}
        >
          <span aria-hidden="true" {...stylex.attrs(styles.faces)}>
            <For each={people().users}>
              {(user, index) => (
                <span {...sx(styles.face, index() > 0 && styles.faceOverlap)}>
                  <Avatar name={userDisplayName(user)} seed={userAvatarSeed(user)} src={user.photoUrl} size="small" />
                </span>
              )}
            </For>
          </span>
          <span aria-hidden="true" {...stylex.attrs(styles.count)}>
            {people().count}
          </span>
        </button>
      </Show>
      <IconButton
        label={`Notifications: ${modeLabel()}`}
        icon={<BellIcon mode={mode()} />}
        size="small"
        aria-haspopup="menu"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          menu.openAt({ x: rect.left, y: rect.bottom, width: rect.width, height: 0 }, { keyboard: event.detail === 0, returnFocus: event.currentTarget })
        }}
      />
      <LazyMenuContent menu={menu} />
      <IconButton
        label="More"
        icon={<MoreIcon />}
        size="small"
        aria-haspopup="menu"
        onClick={(event) => {
          model.ensureRole()
          const rect = event.currentTarget.getBoundingClientRect()
          more.openAt({ x: rect.left, y: rect.bottom, width: rect.width, height: 0 }, { keyboard: event.detail === 0, returnFocus: event.currentTarget })
        }}
      />
      <LazyMenuContent menu={more} />
      {/* Keyed on the choice: each Delete History (or Leave) mounts a fresh dialog. */}
      <Show when={clearing()} keyed>
        {(choice) => (
          <choice.chunk.ClearHistoryLauncher
            session={props.toolbar.session}
            chatId={props.toolbar.chatId}
            chatTitle={model.title.get()}
            onDone={() => props.toolbar.toast?.("History deleted")}
          />
        )}
      </Show>
      <Show when={exiting()} keyed>
        {(choice) => (
          <choice.chunk.ChatExitLauncher
            session={props.toolbar.session}
            chatId={props.toolbar.chatId}
            viewerId={props.toolbar.session.userId}
            exit={choice.exit}
            chatTitle={model.title.get()}
            onDone={(done) => props.toolbar.toast?.(done)}
          />
        )}
      </Show>
    </div>
  )
}

function MoreIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </svg>
  )
}

/** The Mac's `bell`, `at` for mentions, `bell.slash` for none. */
function BellIcon(props: { mode: Mode }) {
  return (
    <Show
      when={props.mode !== "mentions"}
      fallback={
        <svg width={15} height={15} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.5} stroke-linecap="round" aria-hidden="true">
          <circle cx="8" cy="8" r="2.6" />
          <path d="M10.6 8v1.1a1.9 1.9 0 0 0 3.8 0V8a6.4 6.4 0 1 0-2.6 5.2" />
        </svg>
      }
    >
      <svg width={15} height={15} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.5} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 7a4 4 0 0 1 8 0v2.6l1.4 2H2.6L4 9.6V7zM6.6 13.4a1.6 1.6 0 0 0 2.8 0" />
        <Show when={props.mode === "none"}>
          <path d="M2.5 2.5l11 11" />
        </Show>
        <Show when={props.mode === "all"}>
          <circle cx="12.5" cy="3.5" r="1.6" fill="currentColor" stroke="none" />
        </Show>
      </svg>
    </Show>
  )
}

const styles = stylex.create({
  toolbar: { display: "flex", alignItems: "center", gap: space.xs },
  people: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    paddingBlock: "2px",
    paddingInline: space.xs,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: "transparent", ":hover": `color-mix(in srgb, ${color.label} 8%, transparent)` },
    color: color.secondaryLabel,
    cursor: "pointer",
  },
  faces: { display: "flex", alignItems: "center" },
  peopleSpace: { inlineSize: "56px", blockSize: "24px" },
  face: { display: "flex", borderRadius: radius.pill, boxShadow: `0 0 0 1.5px ${color.windowBackground}` },
  faceOverlap: { marginInlineStart: "-6px" },
  count: { fontSize: font.sizeCallout, fontVariantNumeric: "tabular-nums" },
})
