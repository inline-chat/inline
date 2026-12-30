/**
 * Settings, which has the window to itself: the way back to the chats, a
 * searchable list of pages, and the page beside it, as in the Mac's settings
 * window. In one column (a phone) the list and the page take turns. Every
 * control applies at once, but the profile and bots, which have a Save.
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import { attach, createModel } from "@inline/reactive/solid"
import { Avatar, Button, IconButton, sx, TextField } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import { encodeDestination } from "@inline/view"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For, Match, Show, Switch } from "solid-js"
import { APP_VERSION_LABEL } from "../../core/build"
import { createPermissionPrompt } from "../notifications/permission"
import { pageSpec, SETTINGS_GROUPS, type SettingsPageId, type SettingsPageSpec } from "./catalog"
import { BackIcon, ForwardIcon, PageIcon } from "./icons"
import { AboutPage } from "./pages/AboutPage"
import { AccountPage } from "./pages/AccountPage"
import { AppearancePage } from "./pages/AppearancePage"
import { BotsPage } from "./pages/BotsPage"
import { DataPage } from "./pages/DataPage"
import { GeneralPage } from "./pages/GeneralPage"
import { NotificationsPage } from "./pages/NotificationsPage"
import { PrivacyPage } from "./pages/PrivacyPage"
import { SessionsPage } from "./pages/SessionsPage"
import { ShortcutsPage } from "./pages/ShortcutsPage"
import type { SettingsSearchEntry } from "./search"
import { PAGE_LINK_ATTRIBUTE, SettingsModel } from "./settings-model"
import type { SettingsViewProps } from "./types"

export function SettingsView(props: SettingsViewProps) {
  const model = createModel(
    () =>
      new SettingsModel({
        page: props.page,
        narrow: props.narrow,
        onNavigate: props.onNavigate,
        onShowList: props.onShowList,
        platform: props.platform.info.shortcutModifier === "meta" ? "mac" : "other",
        ...(props.clock ? { clock: props.clock } : {}),
      }),
  )
  const narrow = () => model.narrow.get()
  const page = () => model.current.get()
  return (
    <div data-settings-view="" {...sx(styles.root, narrow() && styles.rootNarrow)}>
      {/* Stays while a phone shows a page: its search and its place are there again after. */}
      <nav aria-label="Settings" {...sx(styles.nav, narrow() && styles.navNarrow, narrow() && !!page() && styles.hidden)}>
        <PageList model={model} view={props} />
      </nav>
      <Show when={page()} keyed>
        {(id) => (
          <main {...stylex.attrs(styles.content)}>
            <Show when={narrow()}>
              <header {...stylex.attrs(styles.strip)}>
                <IconButton
                  label="Back to Settings"
                  icon={<BackIcon />}
                  size="small"
                  onClick={() => model.showList()}
                />
                <h1 {...stylex.attrs(styles.stripTitle)}>{pageSpec(id).title}</h1>
              </header>
            </Show>
            <div {...stylex.attrs(styles.scroll)}>
              <div {...sx(styles.body, narrow() && styles.bodyNarrow)}>
                <Show when={!narrow()}>
                  <h1 {...stylex.attrs(styles.title)}>{pageSpec(id).title}</h1>
                </Show>
                <PageBody model={model} page={id} view={props} />
              </div>
            </div>
          </main>
        )}
      </Show>
    </div>
  )
}

function PageBody(props: { model: SettingsModel; page: SettingsPageId; view: SettingsViewProps }) {
  // The page is keyed: these are read once.
  const { model, view } = props
  const { platform, preferences, account } = view
  const { sections } = account
  const pages: Record<SettingsPageId, () => JSX.Element> = {
    account: () => <AccountPage model={model} account={account} pendingCount={view.pendingCount} />,
    general: () => <GeneralPage model={model} preferences={preferences} platform={platform} />,
    appearance: () => <AppearancePage model={model} appearance={view.appearance} />,
    notifications: () => (
      <NotificationsPage
        model={model}
        preferences={preferences}
        prompt={view.notificationPrompt ?? createPermissionPrompt({ notifications: platform.notifications })}
        sections={sections}
      />
    ),
    privacy: () => <PrivacyPage model={model} sections={sections} />,
    data: () => <DataPage model={model} platform={platform} media={view.cachedMedia} />,
    sessions: () => <SessionsPage model={model} account={account} />,
    bots: () => <BotsPage model={model} bots={sections.bots} />,
    hotkeys: () => <ShortcutsPage model={model} shortcuts={view.shortcuts} />,
    updates: () => <AboutPage model={model} platform={platform} buildId={view.buildId} copyDiagnostics={view.copyDiagnostics} />,
  }
  return <>{pages[props.page]()}</>
}

function PageList(props: { model: SettingsModel; view: SettingsViewProps }) {
  const { model, view } = props
  const narrow = () => model.narrow.get()
  return (
    <>
      <header {...stylex.attrs(styles.strip)}>
        <Show
          when={narrow()}
          fallback={
            <Button variant="plain" icon={<BackIcon />} style={styles.back} onClick={() => view.onLeave()}>
              Back to Chats
            </Button>
          }
        >
          <IconButton label="Back to Chats" icon={<BackIcon />} size="small" onClick={() => view.onLeave()} />
          <h1 {...stylex.attrs(styles.stripTitle)}>Settings</h1>
        </Show>
      </header>
      <div {...sx(styles.search, narrow() && styles.searchNarrow)}>
        <TextField
          ref={attach(model.searchField)}
          label="Search settings"
          hideLabel
          type="search"
          placeholder="Search"
          autocomplete="off"
          spellcheck="false"
          onInput={(event) => model.setQuery(event.currentTarget.value)}
        />
      </div>
      <div {...sx(styles.list, narrow() && styles.listNarrow)}>
        <Show when={!model.searching.get()} fallback={<SearchResults model={model} />}>
          <div ref={attach(model.pageList)} {...sx(styles.groups, narrow() && styles.groupsNarrow)}>
            <For each={SETTINGS_GROUPS}>
              {(group) => (
                <ul {...sx(styles.group, narrow() && styles.groupNarrow)}>
                  <For each={group}>{(spec) => <PageItem model={model} spec={spec} view={view} />}</For>
                </ul>
              )}
            </For>
          </div>
        </Show>
      </div>
      <footer {...stylex.attrs(styles.foot)}>
        {view.status}
        <p {...stylex.attrs(styles.version)}>Inline {APP_VERSION_LABEL}</p>
      </footer>
    </>
  )
}

function PageItem(props: { model: SettingsModel; spec: SettingsPageSpec; view: SettingsViewProps }) {
  // The groups are constant, so the page is fixed for the item's life.
  const { model, spec, view } = props
  const narrow = () => model.narrow.get()
  const current = () => model.current.get() === spec.id
  return (
    <li {...sx(styles.item, narrow() && styles.itemNarrow)}>
      <a
        href={encodeDestination({ kind: "settings", page: spec.id })}
        aria-current={current() ? "page" : undefined}
        {...{ [PAGE_LINK_ATTRIBUTE]: spec.id }}
        draggable="false"
        onClick={(event) => {
          // Another tab or window is the browser's to open.
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          model.openPage(spec.id)
        }}
        {...sx(styles.link, narrow() && styles.linkNarrow, current() && styles.linkCurrent)}
      >
        {spec.id === "account" ? <AccountLink view={view} /> : <LinkTitle icon={<PageIcon page={spec.id} />}>{spec.title}</LinkTitle>}
        <Show when={narrow()}>
          <span {...stylex.attrs(styles.chevron)}>
            <ForwardIcon />
          </span>
        </Show>
      </a>
    </li>
  )
}

function LinkTitle(props: { icon: JSX.Element; children: string }) {
  return (
    <>
      {props.icon}
      <span {...stylex.attrs(styles.linkText)}>{props.children}</span>
    </>
  )
}

/** The person, as the Mac's first row. */
function AccountLink(props: { view: SettingsViewProps }) {
  const me = () => props.view.account.me.get()
  const name = () => userDisplayName(me())
  return (
    <>
      <span aria-hidden="true" {...stylex.attrs(styles.photo)}>
        <Show when={me()}>{(me) => <Avatar name={name()} seed={userAvatarSeed(me())} src={me().photoUrl} transparent={me().photoTransparent} size="large" />}</Show>
      </span>
      <span {...stylex.attrs(styles.person)}>
        <span dir="auto" {...stylex.attrs(styles.personName)}>
          {me() ? name() : ""}
        </span>
        <span {...stylex.attrs(styles.personNote)}>Your Account</span>
      </span>
    </>
  )
}

function SearchResults(props: { model: SettingsModel }) {
  const results = () => props.model.results.get()
  return (
    <>
      <div ref={attach(props.model.resultList.passiveRoot)} {...stylex.attrs(styles.results)}>
        <For each={results()}>{(result) => <ResultRow model={props.model} result={result} />}</For>
      </div>
      <p role="status" {...sx(results().length === 0 ? styles.empty : styles.visuallyHidden)}>
        <Switch fallback={`${results().length} settings`}>
          <Match when={results().length === 0}>No settings match.</Match>
          <Match when={results().length === 1}>1 setting</Match>
        </Switch>
      </p>
    </>
  )
}

function ResultRow(props: { model: SettingsModel; result: SettingsSearchEntry }) {
  // Rows are keyed by entry (the search index's own objects), so the ID is fixed for the row's life.
  const active = () => props.model.resultList.isActive(props.result.id).get()
  return (
    <div ref={attach(props.model.resultList.option(props.result.id))} {...sx(styles.result, active() && styles.resultActive)}>
      <span {...stylex.attrs(styles.resultTitle)}>{props.result.title}</span>
      <span {...sx(styles.resultContext, active() && styles.resultContextActive)}>
        {props.result.section === props.result.pageTitle ? props.result.pageTitle : `${props.result.pageTitle} · ${props.result.section}`}
      </span>
    </div>
  )
}

const styles = stylex.create({
  root: {
    display: "grid",
    gridTemplateColumns: "260px minmax(0, 1fr)",
    blockSize: "100%",
    minBlockSize: 0,
    overflow: "hidden",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  rootNarrow: { gridTemplateColumns: "minmax(0, 1fr)" },
  hidden: { display: "none" },
  nav: {
    display: "flex",
    flexDirection: "column",
    minBlockSize: 0,
    minInlineSize: 0,
    backgroundColor: color.sidebarBackground,
    borderInlineEndWidth: "1px",
    borderInlineEndStyle: "solid",
    borderInlineEndColor: color.separator,
  },
  navNarrow: { borderInlineEndWidth: 0 },
  strip: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    flexShrink: 0,
    blockSize: size.toolbar,
    // The small player's slim bar goes in this room (`SettingsPage`).
    marginBlockEnd: "var(--pane-bar, 0px)",
    paddingInline: space.md,
    userSelect: "none",
  },
  stripTitle: { margin: 0, fontSize: font.sizeTitle3, fontWeight: font.weightSemibold },
  back: { color: color.secondaryLabel, paddingInlineStart: space.sm },
  search: { flexShrink: 0, paddingInline: space.lg, paddingBlockEnd: space.lg },
  searchNarrow: { paddingInline: space.xl },
  list: { flexGrow: 1, minBlockSize: 0, overflowY: "auto", overscrollBehavior: "contain", paddingInline: space.md, paddingBlockEnd: space.lg },
  listNarrow: { paddingInline: space.xl },
  groups: { display: "flex", flexDirection: "column", gap: space.xl },
  groupsNarrow: { gap: space.xxl },
  group: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "1px" },
  // Cards, as a phone's settings are.
  groupNarrow: { gap: 0, borderRadius: radius.content, backgroundColor: color.textBackground, overflow: "hidden" },
  item: { display: "flex", minInlineSize: 0 },
  itemNarrow: {
    borderBlockStartWidth: { default: "1px", ":first-child": "0" },
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
  },
  link: {
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    gap: space.md,
    flexGrow: 1,
    minInlineSize: 0,
    minBlockSize: size.sidebarItem,
    paddingBlock: space.xs,
    paddingInline: space.md,
    borderRadius: radius.sidebarItem,
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    color: color.label,
    textDecoration: "none",
    cursor: "default",
    userSelect: "none",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  linkNarrow: { gap: space.lg, minBlockSize: "48px", paddingInline: space.lg, borderRadius: 0, fontSize: font.sizeTitle3 },
  linkCurrent: { backgroundColor: color.rowSelected },
  linkText: { flexGrow: 1, minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  chevron: { display: "inline-flex", flexShrink: 0, color: color.tertiaryLabel },
  photo: { display: "inline-flex", flexShrink: 0, inlineSize: size.avatarLarge, blockSize: size.avatarLarge },
  person: { display: "flex", flexDirection: "column", flexGrow: 1, minInlineSize: 0 },
  personName: { minBlockSize: "1lh", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: font.weightMedium },
  personNote: { fontSize: font.sizeCallout, color: color.secondaryLabel },
  foot: { flexShrink: 0, paddingBlockStart: space.md, paddingBlockEnd: `max(${space.md}, ${covered.bottom})` },
  version: { margin: 0, paddingInline: space.xl, fontSize: font.sizeSubheadline, color: color.secondaryLabel },
  results: { display: "flex", flexDirection: "column", gap: space.xxs, outline: "none" },
  result: {
    display: "flex",
    flexDirection: "column",
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: radius.sidebarItem,
    cursor: "default",
  },
  resultActive: { backgroundColor: color.selectedContentBackground, color: color.selectedText },
  resultTitle: { fontSize: font.sizeBody },
  resultContext: { fontSize: font.sizeCallout, color: color.secondaryLabel },
  resultContextActive: { color: "inherit", opacity: 0.85 },
  empty: { margin: 0, paddingInline: space.md, fontSize: font.sizeCallout, color: color.secondaryLabel },
  visuallyHidden: {
    position: "absolute",
    inlineSize: "1px",
    blockSize: "1px",
    margin: "-1px",
    padding: 0,
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
  },
  content: { display: "flex", flexDirection: "column", minBlockSize: 0, minInlineSize: 0, outline: "none" },
  scroll: { flexGrow: 1, minBlockSize: 0, overflowY: "auto", overscrollBehavior: "contain" },
  body: {
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    gap: space.xxxl,
    inlineSize: "100%",
    maxInlineSize: "704px",
    marginInline: "auto",
    // The title is level with the search field beside it.
    paddingBlockStart: size.toolbar,
    paddingBlockEnd: "64px",
    paddingInline: space.huge,
  },
  bodyNarrow: { paddingBlockStart: space.md, paddingInline: space.xl },
  title: { margin: 0, fontSize: font.sizeTitle1, fontWeight: font.weightSemibold, lineHeight: size.control },
})
