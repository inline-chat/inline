/**
 * The settings region, as on the Mac: a searchable list of pages on the
 * leading side and the current page beside it, scrolling on its own. At a
 * narrow width it is one column with a back control. The page comes from the
 * `settings` destination (`props.page`) and choosing one calls
 * `props.onNavigate`, so the URL and Back go through the workspace. Every
 * control applies at once; there is no Save. See README.md.
 */

import { attach, createDerivedModel } from "@inline/reactive/solid"
import { Button, Listbox, sx, TextField } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { SettingsPage } from "@inline/view"
import * as stylex from "@stylexjs/stylex"
import { createMemo, createUniqueId, For, Match, Show, Switch, untrack } from "solid-js"
import type { PermissionPrompt } from "../notifications"
import { createPermissionPrompt } from "../notifications/permission"
import { pageSpec, resolvePage, SETTINGS_ITEMS, type SettingsPageId } from "./catalog"
import { BackIcon, PageIcon } from "./icons"
import { AboutPage } from "./pages/AboutPage"
import { AccountPage } from "./pages/AccountPage"
import { AppearancePage } from "./pages/AppearancePage"
import { DataPage } from "./pages/DataPage"
import { GeneralPage } from "./pages/GeneralPage"
import { NotificationsPage } from "./pages/NotificationsPage"
import { ShortcutsPage } from "./pages/ShortcutsPage"
import { UnavailablePage } from "./pages/UnavailablePage"
import type { SettingsSearchEntry } from "./search"
import { SettingsModel } from "./settings-model"
import type { SettingsViewProps } from "./types"

export function SettingsView(props: SettingsViewProps) {
  // Rebuilt when the account or the media handler comes or goes, or
  // `onNavigate` changes (memos, so an equal value rebuilds nothing). The page only
  // seeds it: later pages reach it through `model.destination(page)`.
  const hasAccount = createMemo(() => props.account !== undefined)
  const onNavigate = createMemo(() => props.onNavigate)
  const canClearMedia = createMemo(() => props.onClearCachedMedia !== undefined)
  const model = createDerivedModel(
    () =>
      new SettingsModel({
        page: untrack(() => props.page),
        hasAccount: hasAccount(),
        onNavigate: onNavigate(),
        // Search finds what the pages show.
        items: SETTINGS_ITEMS.filter(
          (item) => (item.id !== "clearCachedMedia" || canClearMedia()) && ((item.id !== "notificationMode" && item.id !== "reactionNotifications") || hasAccount()),
        ),
        platform: untrack(() => props.platform.info.shortcutModifier) === "meta" ? "mac" : "other",
        ...untrack(() => (props.clock ? { clock: props.clock } : {})),
      }),
  )
  const prompt = createDerivedModel(
    () => props.notificationPrompt ?? createPermissionPrompt({ notifications: props.platform.notifications }),
  )
  // A new model is a new view: rows and parts attach to the model they were made with.
  return (
    <Show when={model()} keyed>
      {(model) => <SettingsLayout model={model} view={props} prompt={prompt()} />}
    </Show>
  )
}

function SettingsLayout(props: { model: SettingsModel; view: SettingsViewProps; prompt: PermissionPrompt }) {
  // Rendered from the prop, so the first frame after Back is already the right page.
  const resolved = () => resolvePage(props.view.page, props.model.pages)
  const title = () => {
    const page = resolved()
    return page.kind === "page" ? pageSpec(page.id).title : page.title
  }
  const titleId = createUniqueId()

  return (
    <div data-settings-view="" {...stylex.attrs(styles.root)}>
      <div {...stylex.attrs(styles.layout)}>
        <nav aria-label="Settings" {...sx(styles.nav, props.model.narrowView.get() === "page" && styles.hideWhenNarrow)}>
          <TextField
            ref={attach(props.model.searchField)}
            label="Search settings"
            hideLabel
            type="search"
            placeholder="Search"
            autocomplete="off"
            spellcheck="false"
            onInput={(event) => props.model.setQuery(event.currentTarget.value)}
          />
          <Show
            when={!props.model.searching.get()}
            fallback={<SearchResults model={props.model} />}
          >
            <div ref={attach(props.model.pageListFrame)} {...stylex.attrs(styles.listFrame)}>
              <Listbox
                controller={props.model.pageList}
                style={styles.list}
                renderOption={(option) => (
                  <span {...stylex.attrs(styles.option)}>
                    <PageIcon icon={pageSpec(option.id as SettingsPageId).icon} />
                    <span {...stylex.attrs(styles.optionLabel)}>{option.label}</span>
                  </span>
                )}
              />
            </div>
          </Show>
        </nav>

        <section aria-labelledby={titleId} {...sx(styles.content, props.model.narrowView.get() === "list" && styles.hideWhenNarrow)}>
          <header {...stylex.attrs(styles.header)}>
            <Button
              variant="plain"
              size="small"
              icon={
                <span {...stylex.attrs(styles.backIcon)}>
                  <BackIcon />
                </span>
              }
              style={styles.back}
              onClick={() => props.model.showList()}
            >
              Settings
            </Button>
            <h1 id={titleId} {...stylex.attrs(styles.title)}>
              {title()}
            </h1>
          </header>
          <div {...stylex.attrs(styles.scroll)}>
            {/*
              One body per destination page: its part syncs the page list with
              the page once the body is in the document, never during render.
            */}
            <For each={[props.view.page]}>
              {(page) => (
                <div ref={attach(props.model.destination(page))} {...stylex.attrs(styles.body)}>
                  <PageBody model={props.model} page={page} view={props.view} prompt={props.prompt} />
                </div>
              )}
            </For>
          </div>
        </section>
      </div>
    </div>
  )
}

function PageBody(props: { model: SettingsModel; page: SettingsPage | undefined; view: SettingsViewProps; prompt: PermissionPrompt }) {
  const resolved = () => resolvePage(props.page, props.model.pages)
  const pageId = () => {
    const page = resolved()
    return page.kind === "page" ? page.id : undefined
  }
  const unavailableTitle = () => {
    const page = resolved()
    return page.kind === "unavailable" ? page.title : undefined
  }
  return (
    <Switch fallback={<Show when={unavailableTitle()}>{(title) => <UnavailablePage title={title()} />}</Show>}>
      <Match when={pageId() === "account" && props.view.account}>
        {(account) => <AccountPage model={props.model} account={account()} pendingCount={props.view.pendingCount ?? 0} />}
      </Match>
      <Match when={pageId() === "general"}>
        <GeneralPage model={props.model} preferences={props.view.preferences} platform={props.view.platform} />
      </Match>
      <Match when={pageId() === "appearance"}>
        <AppearancePage model={props.model} appearance={props.view.appearance} />
      </Match>
      <Match when={pageId() === "notifications"}>
        <NotificationsPage
          model={props.model}
          preferences={props.view.preferences}
          platform={props.view.platform}
          prompt={props.prompt}
          accountMode={props.view.account?.notificationMode}
          reactions={props.view.account?.reactionNotifications}
        />
      </Match>
      <Match when={pageId() === "data"}>
        <DataPage model={props.model} platform={props.view.platform} onClearCachedMedia={props.view.onClearCachedMedia} />
      </Match>
      <Match when={pageId() === "hotkeys"}>
        <ShortcutsPage model={props.model} shortcuts={props.view.shortcuts} />
      </Match>
      <Match when={pageId() === "updates"}>
        <AboutPage model={props.model} platform={props.view.platform} buildId={props.view.buildId} />
      </Match>
    </Switch>
  )
}

function SearchResults(props: { model: SettingsModel }) {
  const results = () => props.model.results.get()
  return (
    <div {...stylex.attrs(styles.listFrame)}>
      <div ref={attach(props.model.resultList.passiveRoot)} {...stylex.attrs(styles.results)}>
        <For each={results()}>{(result) => <ResultRow model={props.model} result={result} />}</For>
      </div>
      <p role="status" {...sx(results().length === 0 ? styles.empty : styles.visuallyHidden)}>
        {results().length === 0 ? "No settings match." : results().length === 1 ? "1 setting" : `${results().length} settings`}
      </p>
    </div>
  )
}

function ResultRow(props: { model: SettingsModel; result: SettingsSearchEntry }) {
  // Rows are keyed by entry (the search index's own objects), so the ID is fixed for the row's life.
  const active = () => props.model.resultList.isActive(props.result.id).get()
  return (
    <div ref={attach(props.model.resultList.option(props.result.id))} {...sx(styles.result, active() && styles.resultActive)}>
      <span {...stylex.attrs(styles.resultTitle)}>{props.result.title}</span>
      <span {...sx(styles.resultContext, active() && styles.resultContextActive)}>
        {props.result.pageTitle} · {props.result.section}
      </span>
    </div>
  )
}

/** Below 600px of the settings pane (its own width, not the window's), one column with a back control. */
const NARROW = "@container (max-width: 599px)"

const styles = stylex.create({
  root: {
    containerType: "inline-size",
    blockSize: "100%",
    inlineSize: "100%",
    minBlockSize: 0,
    overflow: "hidden",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  layout: {
    display: "grid",
    gridTemplateColumns: { default: "220px minmax(0, 1fr)", [NARROW]: "minmax(0, 1fr)" },
    blockSize: "100%",
    minBlockSize: 0,
  },
  nav: {
    display: "flex",
    flexDirection: "column",
    gap: space.md,
    minBlockSize: 0,
    paddingBlock: space.lg,
    paddingInline: space.md,
    borderInlineEndWidth: { default: "1px", [NARROW]: "0" },
    borderInlineEndStyle: "solid",
    borderInlineEndColor: color.separator,
  },
  hideWhenNarrow: { display: { default: "flex", [NARROW]: "none" } },
  listFrame: { display: "flex", flexDirection: "column", flexGrow: 1, minBlockSize: 0, overflowY: "auto" },
  list: { borderStyle: "none", backgroundColor: "transparent", padding: 0 },
  option: { display: "flex", alignItems: "center", gap: space.md, minInlineSize: 0, color: "inherit" },
  optionLabel: { overflow: "hidden", textOverflow: "ellipsis" },
  results: { display: "flex", flexDirection: "column", gap: space.xxs, outline: "none" },
  result: {
    display: "flex",
    flexDirection: "column",
    gap: space.xxs,
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: radius.menuItem,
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
  content: { display: "flex", flexDirection: "column", minBlockSize: 0, minInlineSize: 0 },
  // The body's column, so the title starts where its cards do.
  header: {
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    gap: space.md,
    inlineSize: "100%",
    maxInlineSize: "720px",
    marginInline: "auto",
    paddingBlock: space.lg,
    paddingInline: { default: space.xxl, [NARROW]: space.lg },
  },
  back: { display: { default: "none", [NARROW]: "inline-flex" } },
  // The chevron points back in either direction.
  backIcon: { display: "inline-flex", transform: { default: null, ":dir(rtl)": "scaleX(-1)" } },
  title: { margin: 0, fontSize: font.sizeTitle2, fontWeight: font.weightSemibold },
  scroll: { flexGrow: 1, minBlockSize: 0, overflowY: "auto", overscrollBehavior: "contain" },
  body: {
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    gap: space.xxl,
    inlineSize: "100%",
    maxInlineSize: "720px",
    marginInline: "auto",
    paddingBlock: space.xl,
    paddingInline: { default: space.xxl, [NARROW]: space.lg },
    paddingBlockEnd: space.huge,
  },
})
