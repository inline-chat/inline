/**
 * The sidebar column, laid out as the Mac's: a title strip (the toggle and
 * which list is showing, whose menu changes it), Home or the space it is of
 * (`SpacePicker`), the chat list (`SidebarView`
 * from `web/src/features/sidebar/` over the session's `SidebarModel`), what
 * the window has to say (`StatusSurfaces.tsx`), and one quiet row of buttons.
 */

import { attach, createModel } from "@inline/reactive/solid"
import { ContextMenuController } from "@inline/ui"
import { IconButton, keepFocus, MenuContent } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { SIDEBAR_ITEM_SIZES } from "@inline/ui/theme"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { FOCUS_REGION_ATTRIBUTE } from "./focus"
import { BackIcon, BellIcon, ChevronIcon, GearIcon, PlusIcon, SearchIcon, SidebarIcon } from "./icons"
import { NowPlayingPlayer } from "../features/now-playing/NowPlayingPlayer"
import { SidebarView } from "../features/sidebar"
import { modeLabels, sortLabels, switchModes } from "../features/sidebar/labels"
import { FolderDialog } from "../features/sidebar/FolderDialog"
import { openChatsMenu } from "../features/sidebar/open-chats-menu"
import type { PaneId } from "@inline/view"
import { sidebarChatActions, sidebarFolderActions, type SidebarSort } from "@inline/view/features"
import type { AppServices } from "./services"
import type { ShellModel } from "./shell-model"
import { SpacePicker } from "./SpacePicker"
import { SidebarStatus } from "./StatusSurfaces"
import { TitleStrip } from "./TitleStrip"
import { UpdateButton } from "./UpdateButton"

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
        leading={
          // On a phone there is no chat beside the list.
          <Show when={!props.shell.narrow.get()}>
            <SidebarToggle shell={props.shell} />
          </Show>
        }
        trailing={
          <Show when={props.services.update.get().status === "ready"}>
            <UpdateButton services={props.services} />
          </Show>
        }
      >
        <ViewMenu services={props.services} shell={props.shell} />
      </TitleStrip>
      <SpacePicker session={props.shell.session} />
      <div {...stylex.attrs(styles.list)}>
        <SidebarView
          model={props.shell.session.sidebar}
          ready={props.shell.sidebarReady}
          failed={props.shell.sidebarFailed}
          onRetry={() => void props.shell.session.retrySync()}
          actions={(item) => sidebarChatActions(props.shell.session.actions, props.shell.session.sidebar, item)}
          folderActions={(folder) => sidebarFolderActions(props.shell.session.actions, props.shell.session.sidebar, folder)}
          typingFor={props.shell.typingFor}
          handle={props.shell.sidebarHandle}
          density={props.services.appearance.sidebarItemSize.get()}
          unreadStyle={props.services.appearance.unreadBadgeStyle.get() === "numbered" ? "count" : "dot"}
          onNewThread={() => props.shell.session.openNewThread()}
          onOpened={(event) => props.shell.openedFromSidebar(event)}
          onMove={props.shell.session.actions.moveInSidebar}
          onFiles={(item, files) => props.shell.attachments.forChat(item.chatId).add(files)}
        />
      </div>
      <SidebarStatus shell={props.shell} overList />
      {/* Between the list and the buttons, where the Mac's is: the list ends above it. */}
      <NowPlayingPlayer model={props.shell.nowPlaying} />
      <FolderDialog editor={props.shell.folderEditor} />
      <Footer services={props.services} shell={props.shell} />
    </nav>
  )
}

/** The sidebar's button; on a phone, the way back. */
export function SidebarToggle(props: { shell: ShellModel }) {
  const collapsed = () => props.shell.sidebarCollapsed.get()
  return (
    <Show
      when={props.shell.narrow.get()}
      fallback={
        <IconButton
          label={collapsed() ? "Show Sidebar" : "Hide Sidebar"}
          icon={<SidebarIcon />}
          size="small"
          aria-expanded={collapsed() ? "false" : "true"}
          onClick={() => props.shell.toggleSidebar()}
        />
      }
    >
      <IconButton label={props.shell.backShowsList.get() ? "Back to Chats" : "Back"} icon={<BackIcon />} size="small" onClick={() => props.shell.toggleSidebar()} />
    </Show>
  )
}

/** Back at the start of a page's strip beside the sidebar: what Escape does on most. On a phone `SidebarToggle` is the way back. */
export function PageBack(props: { shell: ShellModel; paneId: PaneId }) {
  return <IconButton label="Back" icon={<BackIcon />} size="small" onClick={() => props.shell.leavePage(props.paneId)} />
}

/** The strip's title names the list on screen; its menu has the other lists, their order and the rows' size (the Mac's View Options). */
function ViewMenu(props: { services: AppServices; shell: ShellModel }) {
  // Fixed for the column's life.
  const menu = createModel(() => {
    const { sidebar } = props.shell.session
    const { appearance } = props.services
    return new ContextMenuController({
      label: "View Options",
      items: () => [
        ...switchModes.map((mode) => ({
          type: "radio" as const,
          id: mode,
          label: modeLabels[mode],
          checked: sidebar.mode.get() === mode,
          onSelect: () => sidebar.setMode(mode),
        })),
        { type: "separator", id: "sort" },
        // The other lists always have the newest message first.
        ...(["opened", "activity"] satisfies SidebarSort[]).map((sort) => ({
          type: "radio" as const,
          id: sort,
          label: sortLabels[sort],
          checked: (sidebar.mode.get() === "inbox" ? sidebar.sort.get() : "activity") === sort,
          disabled: sidebar.mode.get() !== "inbox" && sort === "opened",
          onSelect: () => sidebar.setSort(sort),
        })),
        { type: "separator", id: "size" },
        ...SIDEBAR_ITEM_SIZES.map((size) => ({
          type: "radio" as const,
          id: size,
          label: size === "compact" ? "Compact Rows" : "Rows with Previews",
          checked: appearance.sidebarItemSize.get() === size,
          onSelect: () => appearance.setSidebarItemSize(size),
        })),
        ...(sidebar.hasFolders.get()
          ? [
              { type: "separator" as const, id: "folder" },
              { type: "item" as const, id: "newFolder", label: "New Folder…", onSelect: () => props.shell.folderEditor.create() },
            ]
          : []),
        ...openChatsMenu(props.shell.session, (request) => props.shell.messageActions.ask(request)),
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
      <MenuContent menu={menu.menu} />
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
        onClick={() => {
          if (asks()) void prompt()?.requestPermission()
          else void props.shell.session.workspace.open({ kind: "settings", page: "notifications" })
        }}
      />
      <Show when={asks()}>
        <span aria-hidden="true" {...stylex.attrs(styles.dot)} />
      </Show>
    </span>
  )
}

/** What can be made or started: the Mac sidebar's "+" menu, and New Message (Quick Search's people). */
function NewButton(props: { shell: ShellModel }) {
  // The shell is the column's for its life (one per `Shell`).
  const menu = createModel(() => {
    const shell = props.shell
    const workspace = shell.session.workspace
    return new ContextMenuController({
      label: "New",
      items: () => {
        // `get`: the menu keeps its entries in a computed, current as spaces come and go.
        const spaces = shell.quickSearch.get()?.local.spaces.get() ?? []
        return [
          { type: "item", id: "thread", label: "New Thread", onSelect: () => shell.session.openNewThread() },
          { type: "item", id: "message", label: "New Message…", onSelect: () => shell.openQuickSearch() },
          { type: "separator", id: "spaces" },
          // Its page has the link and the invitation by email.
          ...(spaces.length > 0
            ? [
                {
                  type: "submenu" as const,
                  id: "invite",
                  label: "Invite to Space",
                  items: spaces.map((space) => ({
                    type: "item" as const,
                    id: `space-${space.spaceId}`,
                    label: space.title,
                    onSelect: () => void workspace.open({ kind: "space", spaceId: space.spaceId, page: "members" }),
                  })),
                },
              ]
            : []),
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
      <MenuContent menu={menu.menu} />
    </>
  )
}

const TOUCH = "@media (pointer: coarse)"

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
    blockSize: size.control,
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
    paddingBlockStart: "6px",
    paddingBlockEnd: `max(6px, ${covered.bottom})`,
    paddingInline: "12px",
  },
  footerButton: {
    inlineSize: { default: "26px", [TOUCH]: "40px" },
    blockSize: { default: "26px", [TOUCH]: "40px" },
    borderRadius: "8px",
    color: { default: color.iconGray, ":hover": color.secondaryLabel },
  },
  slot: { position: "relative", display: "inline-flex" },
  dot: {
    position: "absolute",
    insetBlockStart: { default: "3px", [TOUCH]: "10px" },
    insetInlineEnd: { default: "3px", [TOUCH]: "10px" },
    inlineSize: "6px",
    blockSize: "6px",
    borderRadius: radius.pill,
    backgroundColor: color.accent,
    pointerEvents: "none",
  },
})
