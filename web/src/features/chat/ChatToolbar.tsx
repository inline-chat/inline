/**
 * The trailing end of a chat's title strip (Mac `Features/Chat/Toolbar`):
 * for a thread, the first participants' faces and their count, which open
 * Chat Info; and the chat's notifications, a bell that shows the chat's mode
 * (follow the account, all, mentions, none) and changes it from its menu.
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import type { DialogRow, Intent, MemberRow, RowKey, UserRow } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { computed, signal, type ReadSignal } from "@inline/reactive"
import { useModel, useSignal } from "@inline/reactive/react"
import { LazyContextMenu } from "@inline/ui"
import { Avatar, IconButton, LazyMenuContent } from "@inline/ui/react"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { toAppUrl } from "@inline/view"
import { actionHandle, type AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { useRef } from "react"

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
  /**
   * Archived as last set from this toolbar. The view store stops updating a dialog row the
   * sidebar's list dropped (archiving it from the inbox), so the choice made here wins.
   */
  readonly archived = signal<boolean | undefined>(undefined)
  readonly #stopChat: () => void
  readonly #stop: () => void

  constructor(session: AccountSession, chatId: ChatID, roster: boolean) {
    // The `chat` query brings the chat's dialog row and keeps it current, whatever the sidebar shows.
    const chatSub = session.client.subscribe({ kind: "chat", chatId })
    this.#stopChat = () => chatSub.unsubscribe()
    this.dialog = session.dialogFor(chatId)
    const store = session.client.store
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

  dispose(): void {
    this.#stop()
    this.#stopChat()
  }
}

export function ChatToolbar(props: {
  session: AccountSession
  chatId: ChatID
  isDirect: boolean
  onOpenPeople: () => void
  /** Copy to the clipboard, with its toast. Without it the copy items are left out. */
  copy?: (text: string, what: string) => void
}) {
  const { session, chatId } = props
  const model = useModel(() => new ToolbarModel(session, chatId, !props.isDirect), [session, chatId, props.isDirect])
  const people = useSignal(model.people)
  const dialog = useSignal(model.dialog)
  const mode: Mode = dialog?.notificationMode ?? "default"
  const menu = useModel(
    () =>
      new LazyContextMenu({
        label: "Notifications",
        items: () => {
          const current: Mode = model.dialog.peek()?.notificationMode ?? "default"
          return MODES.map(({ mode: value, label }) => ({
            type: "radio" as const,
            id: value,
            label,
            checked: current === value,
            onSelect: () =>
              void actionHandle(session.client.intent({ kind: "setDialogNotifications", chatId, mode: value }), "change the chat's notifications", {
                store: session.client.store,
                tracker: session.intents,
              }),
          }))
        },
      }),
    [model, session, chatId],
  )
  const modeLabel = MODES.find((entry) => entry.mode === mode)?.label ?? "Default"
  // "…": the Mac toolbar menu's everyday items. The callbacks are read when it opens.
  const latest = useRef({ props, dialog })
  latest.current = { props, dialog }
  const more = useModel(
    () =>
      new LazyContextMenu({
        label: "Chat actions",
        items: () => {
          // The row this view rendered (it follows the dialog); a bare peek could be stale.
          const row = latest.current.dialog
          const archived = model.archived.peek() ?? row?.archived === true
          const unread = (row?.unreadCount ?? 0) > 0 || row?.unreadMark === true
          const run = (intent: Intent, what: string) =>
            void actionHandle(session.client.intent(intent), what, { store: session.client.store, tracker: session.intents })
          const copy = latest.current.props.copy
          return [
            { type: "item" as const, id: "info", label: "Chat Info", onSelect: () => latest.current.props.onOpenPeople() },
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
            { type: "separator" as const, id: "state" },
            unread
              ? { type: "item" as const, id: "read", label: "Mark as Read", onSelect: () => run({ kind: "readAll", chatId }, "mark the chat read") }
              : { type: "item" as const, id: "unread", label: "Mark as Unread", onSelect: () => run({ kind: "markUnread", chatId }, "mark the chat unread") },
            {
              type: "item" as const,
              id: "archive",
              label: archived ? "Unarchive" : "Archive",
              onSelect: () => {
                model.archived.set(!archived)
                run({ kind: "setDialogArchived", chatId, archived: !archived }, archived ? "unarchive the chat" : "archive the chat")
              },
            },
          ]
        },
      }),
    [model, session, chatId],
  )
  return (
    <div {...stylex.props(styles.toolbar)}>
      {/* A thread keeps the faces' place while its roster arrives, so the title does not move. */}
      {!props.isDirect && people.count === 0 ? <span aria-hidden="true" {...stylex.props(styles.peopleSpace)} /> : null}
      {people.count > 0 ? (
        <button
          type="button"
          aria-label={`${people.count} ${people.count === 1 ? "participant" : "participants"}, Chat Info`}
          onClick={props.onOpenPeople}
          {...stylex.props(styles.people)}
        >
          <span aria-hidden="true" {...stylex.props(styles.faces)}>
            {people.users.map((user, index) => (
              <span key={user.id} {...stylex.props(styles.face, index > 0 && styles.faceOverlap)}>
                <Avatar name={userDisplayName(user)} seed={userAvatarSeed(user)} src={user.photoUrl} size="small" />
              </span>
            ))}
          </span>
          <span aria-hidden="true" {...stylex.props(styles.count)}>
            {people.count}
          </span>
        </button>
      ) : null}
      <IconButton
        label={`Notifications: ${modeLabel}`}
        icon={<BellIcon mode={mode} />}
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
          const rect = event.currentTarget.getBoundingClientRect()
          more.openAt({ x: rect.left, y: rect.bottom, width: rect.width, height: 0 }, { keyboard: event.detail === 0, returnFocus: event.currentTarget })
        }}
      />
      <LazyMenuContent menu={more} />
    </div>
  )
}

function MoreIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </svg>
  )
}

/** The Mac's `bell`, `at` for mentions, `bell.slash` for none. */
function BellIcon(props: { mode: Mode }) {
  if (props.mode === "mentions") {
    return (
      <svg width={15} height={15} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="2.6" />
        <path d="M10.6 8v1.1a1.9 1.9 0 0 0 3.8 0V8a6.4 6.4 0 1 0-2.6 5.2" />
      </svg>
    )
  }
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 7a4 4 0 0 1 8 0v2.6l1.4 2H2.6L4 9.6V7zM6.6 13.4a1.6 1.6 0 0 0 2.8 0" />
      {props.mode === "none" ? <path d="M2.5 2.5l11 11" /> : null}
      {props.mode === "all" ? <circle cx="12.5" cy="3.5" r="1.6" fill="currentColor" stroke="none" /> : null}
    </svg>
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
