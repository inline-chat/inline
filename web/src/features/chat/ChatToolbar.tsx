/**
 * The trailing end of a chat's title strip (Mac `Features/Chat/Toolbar`):
 * for a thread, the first participants' faces, which open Chat Info; and the
 * chat's notifications, a bell that shows the chat's mode (follow the
 * account, all, mentions, none) and changes it from its menu. In a strip as
 * narrow as a phone the title comes first: no faces, as the title opens Chat
 * Info too, and a bell only while it says something, or none in the narrowest.
 * Its menu is in "…" then.
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import type { DialogRow, MemberRow, UserRow } from "@inline/core-protocol"
import { computed, type ReadSignal } from "@inline/reactive"
import { attach, createDerivedModel } from "@inline/reactive/solid"
import { ContextMenuController, type Part } from "@inline/ui"
import { Avatar, IconButton, MenuContent, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { AccountSession, ChatModel } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import type { AgentChanges } from "./agent-controls"
import { AgentPanel } from "./agent-panel"
import { AgentPanelButton } from "./AgentPanel"
import { ChatMenuDialogs, ChatMenus, type ChatMenuActions } from "./chat-menus"
import { NudgeButton } from "./NudgeButton"
import { notificationMode, notificationModeLabel, type NotificationMode } from "./notification-modes"

/**
 * The chat's people while its pane is open (a thread's roster; a direct chat has none to show), and the strip's two
 * menus: the bell's and "…".
 */
class ToolbarModel {
  readonly people: ReadSignal<{ readonly users: readonly UserRow[]; readonly count: number }>
  readonly dialog: ReadSignal<DialogRow | undefined>
  readonly menus: ChatMenus
  readonly notifications: ContextMenuController
  readonly more: ContextMenuController
  readonly agents: AgentPanel
  readonly #stopChat: () => void
  /** For the bell's place in the strip. */
  readonly bell: Part = {
    attach: (element) => {
      this.#bell = element
      return () => {
        if (this.#bell === element) this.#bell = undefined
      }
    },
  }
  #bell: HTMLElement | undefined

  constructor(session: AccountSession, chat: ChatModel, roster: boolean, toolbar: ChatToolbarProps) {
    const chatId = chat.chatId
    // The `chat` query brings the chat's dialog row and keeps it current, whatever the sidebar shows.
    const chatSub = session.client.subscribe({ kind: "chat", chatId })
    this.#stopChat = () => chatSub.unsubscribe()
    this.dialog = session.dialogFor(chatId)
    const store = session.client.store
    this.agents = new AgentPanel({ session, chat, changes: toolbar.agentChanges })
    this.menus = new ChatMenus({
      session,
      chat,
      dialog: this.dialog,
      actions: toolbar,
      agentControls: {
        offered: computed(() => this.agents.agents.get().some(({ settings }) => settings)),
        shown: toolbar.agentControls,
        set: (shown) => toolbar.showAgentControls(shown),
      },
    })
    this.notifications = new ContextMenuController({ label: "Notifications", items: () => this.menus.notifications() })
    this.more = new ContextMenuController({ label: "Chat actions", items: () => this.menus.more({ notifications: this.#bell?.getClientRects().length === 0 }) })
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

  dispose(): void {
    this.#stopChat()
    this.notifications.dispose()
    this.more.dispose()
    this.agents.dispose()
    this.menus.dispose()
  }
}

type ChatToolbarProps = ChatMenuActions & {
  session: AccountSession
  chat: ChatModel
  isDirect: boolean
  agentChanges: AgentChanges
  /** Whether the agent's row shows under the composer. */
  agentControls: ReadSignal<boolean>
  showAgentControls: (shown: boolean) => void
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
      <Show when={props.toolbar.isDirect && !peer()?.bot}>
        <span {...stylex.attrs(styles.nudge)}>
          <NudgeButton menus={model.menus} />
        </span>
      </Show>
      <AgentPanelButton panel={model.agents} session={props.toolbar.session} />
      <span ref={attach(model.bell)} {...sx(styles.bell, mode() === "default" && styles.bellSilent)}>
        <IconButton
          label={`Notifications: ${notificationModeLabel(mode())}`}
          icon={<BellIcon mode={mode()} />}
          size="small"
          aria-haspopup="menu"
          onClick={(event) => model.notifications.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
        />
      </span>
      <MenuContent menu={model.notifications.menu} />
      <IconButton
        label="More"
        icon={<MoreIcon />}
        size="small"
        aria-haspopup="menu"
        onPointerEnter={() => model.menus.followRole()}
        onFocus={() => model.menus.followRole()}
        onClick={(event) => model.more.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
      />
      <MenuContent menu={model.more.menu} />
      <ChatMenuDialogs menus={model.menus} />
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

/** The strip's width (`TitleStrip` is the container): as narrow as a phone, and too narrow for any bell. */
const NARROW_STRIP = "@container (max-width: 480px)"
const NARROWEST_STRIP = "@container (max-width: 279px)"

const styles = stylex.create({
  toolbar: { display: "flex", alignItems: "center", gap: space.xs },
  people: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minBlockSize: size.control,
    paddingBlock: "2px",
    paddingInline: space.xs,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: "transparent", ":hover": `color-mix(in srgb, ${color.label} 8%, transparent)` },
    color: color.secondaryLabel,
    cursor: "pointer",
  },
  faces: { display: "flex", alignItems: "center" },
  nudge: { display: "flex", minInlineSize: size.controlSmall },
  bell: { display: { default: "flex", [NARROWEST_STRIP]: "none" } },
  bellSilent: { display: { default: "flex", [NARROW_STRIP]: "none" } },
  // Three faces.
  peoplePlace: { display: { default: "flex", [NARROW_STRIP]: "none" }, justifyContent: "flex-end", minInlineSize: "68px" },
  face: { display: "flex", borderRadius: radius.pill, boxShadow: `0 0 0 1.5px ${color.windowBackground}` },
  faceOverlap: { marginInlineStart: "-6px" },
})
