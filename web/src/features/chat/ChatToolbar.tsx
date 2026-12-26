/**
 * The trailing end of a chat's title strip (Mac `Features/Chat/Toolbar`):
 * for a thread, the first participants' faces, which open Chat Info; and the
 * chat's notifications, a bell that shows the chat's mode (follow the
 * account, all, mentions, none) and changes it from its menu.
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import type { DialogRow, MemberRow, UserRow } from "@inline/core-protocol"
import { computed, untracked, type ReadSignal } from "@inline/reactive"
import { createDerivedModel } from "@inline/reactive/solid"
import { LazyContextMenu } from "@inline/ui"
import { Avatar, IconButton, LazyMenuContent, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { AccountSession, ChatModel } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import type { Loadable } from "../../app/views"
import type { ChatMenuActions, ChatMenus } from "./chat-menus"
import type { ContentChunk } from "./content-chunk"
import { menuKitWith } from "./menu-kit"
import { notificationMode, notificationModeLabel, type NotificationMode } from "./notification-modes"

/**
 * The chat's people while its pane is open (a thread's roster; a direct chat has none to show), and the strip's two
 * menus: the bell's and "…". What they offer comes with the content chunk; one asked for sooner waits for it.
 */
class ToolbarModel {
  readonly people: ReadSignal<{ readonly users: readonly UserRow[]; readonly count: number }>
  readonly dialog: ReadSignal<DialogRow | undefined>
  readonly notifications: LazyContextMenu
  readonly more: LazyContextMenu
  readonly #toolbar: ChatToolbarProps
  #menus: ChatMenus | undefined
  readonly #stopChat: () => void

  constructor(session: AccountSession, chat: ChatModel, roster: boolean, toolbar: ChatToolbarProps) {
    const chatId = chat.chatId
    this.#toolbar = toolbar
    // The `chat` query brings the chat's dialog row and keeps it current, whatever the sidebar shows.
    const chatSub = session.client.subscribe({ kind: "chat", chatId })
    this.#stopChat = () => chatSub.unsubscribe()
    this.dialog = session.dialogFor(chatId)
    const store = session.client.store
    const kit = menuKitWith(toolbar.content)
    this.notifications = new LazyContextMenu({ label: "Notifications", kit, items: () => this.menus()?.notifications() ?? [] })
    this.more = new LazyContextMenu({ label: "Chat actions", kit, items: () => this.menus()?.more() ?? [] })
    if (!roster) {
      this.people = computed(() => ({ users: [], count: 0 }))
      return
    }
    const { roster: list } = chat
    this.people = computed(() => {
      // People only: the roster also lists the groups with access. Counted by
      // key: after a reload only the first few rows are here at first.
      const members = list.get()?.list.get().filter((key) => key.startsWith("member:")) ?? []
      const users: UserRow[] = []
      for (const key of members.slice(0, 3)) {
        const member = store.rowByKey(key).get() as MemberRow | undefined
        const user = member && store.row("user", member.userId).get()
        if (user) users.push(user)
      }
      return { users, count: members.length }
    })
  }

  /** The menus' lists and dialogs, once their code is here. */
  menus(): ChatMenus | undefined {
    const { chat, content, session } = this.#toolbar
    const chunk = content.value.get()
    return (this.#menus ??=
      chunk && untracked(() => new chunk.ChatMenus({ session, chat, dialog: this.dialog, actions: this.#toolbar })))
  }

  /** The pointer or focus is on "…". */
  nearMore(): void {
    untracked(() => this.menus()?.followRole())
  }

  dispose(): void {
    this.#stopChat()
    this.notifications.dispose()
    this.more.dispose()
    this.#menus?.dispose()
  }
}

type ChatToolbarProps = ChatMenuActions & {
  session: AccountSession
  chat: ChatModel
  isDirect: boolean
  /** The content chunk: what the menus offer is part of it. */
  content: Loadable<ContentChunk>
}

export function ChatToolbar(props: ChatToolbarProps) {
  // Rebuilt when the chat turns out to be direct (or not) once its header loads; the menus and
  // dialogs are built again with it (keyed).
  const model = createDerivedModel(() => new ToolbarModel(props.session, props.chat, !props.isDirect, props))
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
  const mode = () => notificationMode(model.dialog.get())
  const people = () => model.people.get()
  const peer = () => props.toolbar.session.client.store.row("user", props.toolbar.chat.chat.get()?.peerUserId ?? "").get() as UserRow | undefined
  return (
    <div {...stylex.attrs(styles.toolbar)}>
      {/* A thread keeps the faces' place, whatever their number and before they are here, so nothing beside them moves. */}
      <Show when={!props.toolbar.isDirect}>
        <span {...stylex.attrs(styles.peoplePlace)}>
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
                      <Avatar name={userDisplayName(user)} seed={userAvatarSeed(user)} src={user.photoUrl} transparent={user.photoTransparent} size="medium" />
                    </span>
                  )}
                </For>
              </span>
            </button>
          </Show>
        </span>
      </Show>
      {/* The nudge's place, from the first frame; its button comes with the content chunk. */}
      <Show when={props.toolbar.isDirect && !peer()?.bot}>
        <span {...stylex.attrs(styles.nudge)}>
          <Show when={props.toolbar.content.value.get()} keyed>
            {(chunk) => {
              const menus = untracked(() => model.menus()!)
              return <chunk.NudgeButton menus={menus} />
            }}
          </Show>
        </span>
      </Show>
      <IconButton
        label={`Notifications: ${notificationModeLabel(mode())}`}
        icon={<BellIcon mode={mode()} />}
        size="small"
        aria-haspopup="menu"
        onClick={(event) => model.notifications.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
      />
      <LazyMenuContent menu={model.notifications} />
      <IconButton
        label="More"
        icon={<MoreIcon />}
        size="small"
        aria-haspopup="menu"
        onPointerEnter={() => model.nearMore()}
        onFocus={() => model.nearMore()}
        onClick={(event) => model.more.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
      />
      <LazyMenuContent menu={model.more} />
      <Show when={props.toolbar.content.value.get()} keyed>
        {(chunk) => <chunk.ChatMenuDialogs menus={model.menus()!} />}
      </Show>
    </div>
  )
}

export function MoreIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </svg>
  )
}

/** The Mac's `bell`, `at` for mentions, `bell.slash` for none. */
function BellIcon(props: { mode: NotificationMode }) {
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
  // Three faces.
  nudge: { display: "flex", minInlineSize: size.controlSmall },
  peoplePlace: { display: "flex", justifyContent: "flex-end", minInlineSize: "68px" },
  face: { display: "flex", borderRadius: radius.pill, boxShadow: `0 0 0 1.5px ${color.windowBackground}` },
  faceOverlap: { marginInlineStart: "-6px" },
})
