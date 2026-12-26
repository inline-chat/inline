/**
 * The sidebar column, laid out as the Mac's: a title strip (the toggle and
 * which list is showing, whose menu changes it), the chat list (`SidebarView`
 * from `web/src/features/sidebar/` over the session's `SidebarModel`), what
 * the window has to say (`StatusSurfaces.tsx`), and one quiet row of buttons.
 */

import { signal } from "@inline/reactive"
import { attach, createModel } from "@inline/reactive/solid"
import { LazyContextMenu } from "@inline/ui"
import { IconButton, keepFocus, LazyMenuContent } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { userGesture } from "@inline/platform"
import { SIDEBAR_ITEM_SIZES } from "@inline/ui/theme"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { Dynamic } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { FOCUS_REGION_ATTRIBUTE } from "./focus"
import { BackIcon, BellIcon, ChevronIcon, GearIcon, PlusIcon, SearchIcon, SidebarIcon } from "./icons"
import { menuKitWith } from "../features/chat/menu-kit"
import { SidebarView } from "../features/sidebar"
import { modeLabels, switchModes } from "../features/sidebar/labels"
import type { PaneId } from "@inline/view"
import type { AppServices } from "./services"
import type { ShellModel } from "./shell-model"
import { SidebarStatus } from "./StatusSurfaces"
import { TitleStrip } from "./TitleStrip"

export function SidebarColumn(props: { services: AppServices; shell: ShellModel }) {
  // A row's menu needs its list too, which comes with the content chunk.
  const rowMenus = createModel(() => menuKitWith(props.services.views.content))
  return (
    <nav
      ref={attach(props.shell.sidebarElement)}
      aria-label="Sidebar"
      {...{ [FOCUS_REGION_ATTRIBUTE]: "sidebar" }}
      {...stylex.attrs(styles.column)}
    >
      <TitleStrip
        tone="sidebar"
        leading={
          // On a phone with nothing open there is no chat to show.
          <Show when={!props.shell.narrow.get() || props.shell.session.workspace.focusedDestination.get().kind !== "empty"}>
            <SidebarToggle shell={props.shell} />
          </Show>
        }
        trailing={<UpdateButton services={props.services} />}
      >
        <ViewMenu services={props.services} shell={props.shell} />
      </TitleStrip>
      <div {...stylex.attrs(styles.list)}>
        <SidebarView
          model={props.shell.session.sidebar}
          ready={props.shell.sidebarReady}
          failed={props.shell.sidebarFailed}
          onRetry={() => void props.shell.session.retrySync()}
          actions={(item) => props.services.views.content.value.get()?.sidebarRowActions(props.shell.session.actions, item)}
          menuKit={rowMenus}
          typingFor={props.shell.typingFor}
          handle={props.shell.sidebarHandle}
          density={props.services.appearance.sidebarItemSize.get()}
          unreadStyle={props.services.appearance.unreadBadgeStyle.get() === "numbered" ? "count" : "dot"}
          onNewThread={() => void props.shell.session.workspace.open({ kind: "newThread" })}
          onOpened={(event) => props.shell.openedFromSidebar(event)}
          onMove={props.shell.session.actions.moveInSidebar}
        />
      </div>
      <SidebarStatus shell={props.shell} />
      <Footer services={props.services} shell={props.shell} />
    </nav>
  )
}

export function SidebarToggle(props: { shell: ShellModel }) {
  const collapsed = () => props.shell.sidebarCollapsed.get()
  const narrow = () => props.shell.narrow.get()
  return (
    <IconButton
      label={narrow() ? (collapsed() ? "Back to Chats" : "Show Chat") : collapsed() ? "Show Sidebar" : "Hide Sidebar"}
      icon={narrow() && collapsed() ? <BackIcon /> : <SidebarIcon />}
      size="small"
      aria-expanded={collapsed() ? "false" : "true"}
      onClick={() => props.shell.toggleSidebar()}
    />
  )
}

/** Back at the start of a page's strip (`isPage`) beside the sidebar: what Escape does. On a phone `SidebarToggle` is the way back. */
export function PageBack(props: { shell: ShellModel; paneId: PaneId }) {
  return <IconButton label="Back" icon={<BackIcon />} size="small" onClick={() => props.shell.leavePage(props.paneId)} />
}

/** The strip's title names the list on screen; its menu has the other lists and the rows' size (the Mac's View Options). */
function ViewMenu(props: { services: AppServices; shell: ShellModel }) {
  // Fixed for the column's life.
  const menu = createModel(() => {
    const { sidebar } = props.shell.session
    const { appearance } = props.services
    return new LazyContextMenu({
      label: "View Options",
      items: () => [
        ...switchModes.map((mode) => ({
          type: "radio" as const,
          id: mode,
          label: modeLabels[mode],
          checked: sidebar.mode.get() === mode,
          onSelect: () => sidebar.setMode(mode),
        })),
        { type: "separator", id: "size" },
        ...SIDEBAR_ITEM_SIZES.map((size) => ({
          type: "radio" as const,
          id: size,
          label: size === "compact" ? "Compact Rows" : "Rows with Previews",
          checked: appearance.sidebarItemSize.get() === size,
          onSelect: () => appearance.setSidebarItemSize(size),
        })),
        ...(props.services.views.content.value.get()?.openChatsMenu(props.shell.session, (request) => props.shell.messageActions.ask(request)) ?? []),
      ],
    })
  })
  return (
    <>
      <button
        type="button"
        aria-haspopup="menu"
        onMouseDown={keepFocus}
        onClick={(event) => menu.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
        {...stylex.attrs(styles.view)}
      >
        <span>{modeLabels[props.shell.session.sidebar.mode.get()]}</span>
        <ChevronIcon />
      </button>
      <LazyMenuContent menu={menu} />
    </>
  )
}

/** The Mac sidebar's footer: one row of quiet icons, evenly spread. */
function Footer(props: { services: AppServices; shell: ShellModel }) {
  const workspace = () => props.shell.session.workspace
  return (
    <footer {...stylex.attrs(styles.footer)}>
      <IconButton label="Search" icon={<SearchIcon />} style={styles.footerButton} onClick={() => props.shell.openQuickSearch()} />
      <NotificationsButton services={props.services} shell={props.shell} />
      <IconButton label="Settings" icon={<GearIcon />} style={styles.footerButton} onClick={() => void workspace().open({ kind: "settings" })} />
      <NewButton shell={props.shell} />
    </footer>
  )
}

/**
 * Notifications: until the browser has been asked, a press asks it (a dot
 * says there is something to turn on); afterwards it opens their settings.
 */
function NotificationsButton(props: { services: AppServices; shell: ShellModel }) {
  const prompt = () => props.services.notificationPrompt.get()
  const asks = () => prompt()?.showPrompt.get() === true
  return (
    <span {...stylex.attrs(styles.slot)}>
      <IconButton
        label={asks() ? "Turn On Notifications" : "Notifications"}
        icon={<BellIcon off={prompt()?.permission.get() === "denied"} />}
        style={styles.footerButton}
        onClick={(event) => {
          if (asks()) void prompt()?.requestPermission(userGesture(event))
          else void props.shell.session.workspace.open({ kind: "settings", page: "notifications" })
        }}
      />
      <Show when={asks()}>
        <span aria-hidden="true" {...stylex.attrs(styles.dot)} />
      </Show>
    </span>
  )
}

/** New Thread, New Message (Quick Search's people), Create or Join a Space: the Mac sidebar's "+" menu. */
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
        style={styles.footerButton}
        aria-haspopup="menu"
        onClick={(event) => menu.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
      />
      <LazyMenuContent menu={menu} />
    </>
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
  view: {
    display: "inline-flex",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: space.sm,
    blockSize: "28px",
    marginInlineStart: `calc(-1 * ${space.sm})`,
    paddingInline: space.sm,
    borderWidth: 0,
    borderRadius: radius.control,
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeHeadline,
    fontWeight: font.weightSemibold,
    whiteSpace: "nowrap",
    cursor: "default",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  // Mac `SidebarFooterMetrics`: 26 pt buttons with an 8 pt radius, padded 12 by 6.
  footer: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-around",
    flexShrink: 0,
    paddingBlock: "6px",
    paddingInline: "12px",
  },
  footerButton: {
    inlineSize: "26px",
    blockSize: "26px",
    borderRadius: "8px",
    color: { default: color.iconGray, ":hover": color.secondaryLabel },
  },
  slot: { position: "relative", display: "inline-flex" },
  dot: {
    position: "absolute",
    insetBlockStart: "3px",
    insetInlineEnd: "3px",
    inlineSize: "6px",
    blockSize: "6px",
    borderRadius: radius.pill,
    backgroundColor: color.accent,
    pointerEvents: "none",
  },
})
