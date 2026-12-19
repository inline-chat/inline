/**
 * The sidebar column: its title strip (the toggle and the update
 * affordance), the chat list (`SidebarView` from `web/src/features/sidebar/`
 * over the session's `SidebarModel`), and the account footer with Sign Out.
 */

import { signal } from "@inline/reactive"
import { attach, createModel } from "@inline/reactive/solid"
import { LazyContextMenu } from "@inline/ui"
import { IconButton, LazyMenuContent } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { userDisplayName } from "@inline/chat-ui"
import { Dynamic } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { FOCUS_REGION_ATTRIBUTE } from "./focus"
import { GearIcon, PlusIcon, SidebarIcon } from "./icons"
import { SidebarView } from "../features/sidebar"
import type { AppServices } from "./services"
import type { ShellModel } from "./shell-model"
import { StripTitle, TitleStrip } from "./TitleStrip"

export function SidebarColumn(props: { services: AppServices; shell: ShellModel }) {
  return (
    <nav
      ref={attach(props.shell.sidebarElement)}
      aria-label="Sidebar"
      {...{ [FOCUS_REGION_ATTRIBUTE]: "sidebar" }}
      {...stylex.attrs(styles.column)}
    >
      <TitleStrip
        tone="sidebar"
        leading={<SidebarToggle shell={props.shell} />}
        trailing={
          <>
            <UpdateButton services={props.services} />
            <NewButton shell={props.shell} />
          </>
        }
      >
        <StripTitle>Inline</StripTitle>
      </TitleStrip>
      <div {...stylex.attrs(styles.list)}>
        <SidebarView
          model={props.shell.session.sidebar}
          ready={props.shell.sidebarReady}
          actions={props.shell.session.actions.sidebarActionsFor}
          typingFor={props.shell.typingFor}
          handle={props.shell.sidebarHandle}
          density={props.services.appearance.sidebarItemSize.get()}
          unreadStyle={props.services.appearance.unreadBadgeStyle.get() === "numbered" ? "count" : "dot"}
          onOpened={(event) => {
            const shell = props.shell
            if (event.intent === "here") shell.showChatColumn()
            if (event.via === "pointer" && event.intent === "here" && !shell.narrow.peek()) shell.focusComposerWhenReady()
          }}
        />
      </div>
      <AccountFooter services={props.services} shell={props.shell} />
    </nav>
  )
}

export function SidebarToggle(props: { shell: ShellModel }) {
  const collapsed = () => props.shell.sidebarCollapsed.get()
  const narrow = () => props.shell.narrow.get()
  return (
    <IconButton
      label={narrow() ? (collapsed() ? "Back to Chats" : "Show Chat") : collapsed() ? "Show Sidebar" : "Hide Sidebar"}
      icon={<SidebarIcon />}
      size="small"
      aria-expanded={collapsed() ? "false" : "true"}
      onClick={() => props.shell.toggleSidebar()}
    />
  )
}

/**
 * New Thread, New Message (Quick Search's people), Create or Join a Space:
 * the Mac sidebar's "+" menu. The menu's code is the shared menu kit chunk.
 */
function NewButton(props: { shell: ShellModel }) {
  // The shell is the column's for its life (one per `Shell`).
  const menu = createModel(() => {
    const shell = props.shell
    const workspace = shell.session.workspace
    return new LazyContextMenu({
      label: "New",
      items: () => {
        // The account's spaces (Quick Search's local list once loaded): each opens its page (members, invites).
        // `get`: the menu keeps its entries in a computed, current as spaces come and go.
        const spaces = shell.quickSearch.get()?.local.spaces.get() ?? []
        return [
          { type: "item", id: "thread", label: "New Thread", onSelect: () => void workspace.open({ kind: "newThread" }) },
          { type: "item", id: "message", label: "New Message…", onSelect: () => shell.openQuickSearch() },
          { type: "separator", id: "spaces" },
          ...spaces.slice(0, 20).map((space) => ({
            type: "item" as const,
            id: `space-${space.spaceId}`,
            label: `${space.title}…`,
            onSelect: () => void workspace.open({ kind: "space", spaceId: space.spaceId, page: "members" }),
          })),
          { type: "item", id: "space", label: "Create or Join a Space", onSelect: () => void workspace.open({ kind: "createSpace" }) },
        ]
      },
    })
  })
  return (
    <>
      <IconButton
        label="New"
        icon={<PlusIcon />}
        size="small"
        aria-haspopup="menu"
        onClick={(event) => {
          const button = event.currentTarget
          const rect = button.getBoundingClientRect()
          menu.openAt(
            { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
            { keyboard: event.detail === 0, returnFocus: button },
          )
        }}
      />
      <LazyMenuContent menu={menu} />
    </>
  )
}

function AccountFooter(props: { services: AppServices; shell: ShellModel }) {
  const me = () => props.shell.session.me.get()
  const workspace = () => props.shell.session.workspace
  return (
    <footer {...stylex.attrs(styles.footer)}>
      <button
        type="button"
        {...stylex.attrs(styles.name)}
        onClick={() => void workspace().open({ kind: "settings", page: "account" })}
        title="Account settings"
      >
        <span dir="auto">{me() ? userDisplayName(me()!) : ""}</span>
      </button>
      <IconButton
        label="Settings"
        icon={<GearIcon />}
        size="small"
        onClick={() => void workspace().open({ kind: "settings" })}
      />
    </footer>
  )
}

/** `UpdateButton.tsx`, loaded once an update is ready. */
const updateButton = signal<typeof import("./UpdateButton") | null>(null)
let updateButtonRequested = false

function UpdateButton(props: { services: AppServices }) {
  const ready = () => {
    const isReady = props.services.update.get().status === "ready"
    if (isReady && !updateButtonRequested) {
      updateButtonRequested = true
      void import("./UpdateButton").then(
        (module) => updateButton.set(module),
        () => {
          updateButtonRequested = false
        },
      )
    }
    return isReady
  }
  return (
    <Show when={ready() ? updateButton.get() : null}>
      {(module) => <Dynamic component={module().UpdateButton} services={props.services} />}
    </Show>
  )
}

const styles = stylex.create({
  column: {
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    minInlineSize: 0,
    backgroundColor: color.sidebarBackground,
  },
  list: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minBlockSize: 0,
  },
  footer: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    flexShrink: 0,
    paddingBlock: space.sm,
    paddingInline: space.lg,
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
  },
  name: {
    appearance: "none",
    borderWidth: 0,
    backgroundColor: "transparent",
    padding: 0,
    cursor: "pointer",
    flexGrow: 1,
    textAlign: "start",
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeCallout,
  },
})
