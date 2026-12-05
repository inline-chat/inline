/**
 * Settings lab: `SettingsView` over a real `AppearanceController` bound to
 * this document (in-memory, so nothing persists), the fake platform with
 * lab-controlled notifications, storage and updates, an in-memory
 * preferences store with a second store as "another tab", and stubbed
 * account data. The strip switches every state; Back and Forward act like the
 * workspace's history. The panel prints the state.
 *
 * Driving it: `globalThis.__settingsLab` is the state as plain data (a
 * getter, always current) and `globalThis.__settingsLabControl` the
 * operations (see `control()` in lab.ts).
 *
 * Query parameters set the starting state for screenshots:
 *   lab-settings.html?page=appearance&theme=dark&dir=rtl&width=narrow&os=windows&permission=denied&storage=notPersistent&update=ready
 */

import "@inline/reactive/solid"
import { startDocumentAppearance } from "@inline/ui/theme/stylex"
import { memoryAppearanceStorage, THEME_IDS, THEME_TITLES, type Appearance, type ThemeId } from "@inline/ui/theme"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { OS } from "@inline/view"
import { render } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { For } from "solid-js"
import { SettingsView } from "../../features/settings"
import { labParams, SettingsLab, type LabDir, type LabEstimate, type LabPermission, type LabStorage, type LabUpdate } from "./lab"

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime")
}

// First: the document's appearance, in this task, before Solid renders. In memory, so the lab never changes the app's.
const appearance = startDocumentAppearance({ storage: memoryAppearanceStorage(), writeBootRecord: false })
const params = labParams(location.search)
appearance.setAppearance(params.theme)

const lab = new SettingsLab(appearance)
lab.os.set(params.os)
lab.setPermission(params.permission)
lab.setStorage(params.storage)
lab.setUpdate(params.update)
lab.narrow.set(params.width === "narrow")
lab.setDir(params.dir)
if (params.page) lab.history.set({ entries: [params.page], index: 0 })
lab.expose()

function Lab() {
  return (
    <div {...stylex.attrs(styles.page)}>
      <ControlStrip />
      <div {...stylex.attrs(styles.main)}>
        <div data-lab-stage="" {...sx(styles.stage, lab.narrow.get() && styles.stageNarrow)}>
          <SettingsView
            page={lab.page.get()}
            onNavigate={lab.navigate}
            appearance={lab.appearance}
            platform={lab.platform.get()}
            preferences={lab.preferences}
            account={lab.account.get()}
            pendingCount={lab.pendingCount.get()}
            shortcuts={lab.shortcuts.get()}
            notificationPrompt={lab.prompt.get()}
            buildId="web-2026.11.17-lab"
            onClearCachedMedia={lab.mediaHandler.get() ? lab.onClearCachedMedia : undefined}
          />
        </div>
        <StatePanel />
      </div>
    </div>
  )
}

function ControlStrip() {
  const history = () => lab.history.get()
  const settings = () => lab.appearance.settings.get()
  return (
    <header aria-label="Lab controls" {...stylex.attrs(styles.strip)}>
      <h1 {...stylex.attrs(styles.title)}>Settings lab</h1>
      <button type="button" disabled={history().index === 0} onClick={() => lab.back()}>
        Back
      </button>
      <button type="button" disabled={history().index >= history().entries.length - 1} onClick={() => lab.forward()}>
        Forward
      </button>
      <Segmented<Appearance>
        label="Theme"
        value={settings().appearance}
        options={["light", "dark", "system"]}
        onChange={(next) => lab.setAppearance(next)}
      />
      <label {...stylex.attrs(styles.segment)}>
        Palette
        <select value={settings().theme} onChange={(event) => lab.setTheme(event.currentTarget.value as ThemeId)}>
          <For each={THEME_IDS}>{(id) => <option value={id}>{THEME_TITLES[id]}</option>}</For>
        </select>
      </label>
      <Segmented<LabDir> label="Direction" value={lab.dir.get()} options={["ltr", "rtl"]} onChange={(next) => lab.setDir(next)} />
      <Check label="Narrow" checked={lab.narrow.get()} onChange={(next) => lab.narrow.set(next)} />
      <button type="button" onClick={() => lab.showNarrowAppearance()}>
        Appearance, narrow
      </button>
      <Segmented<OS> label="OS" value={lab.os.get()} options={["mac", "windows", "linux"]} onChange={(next) => lab.os.set(next)} />
      <Segmented<LabPermission>
        label="Permission"
        value={lab.permission.get()}
        options={["default", "granted", "denied", "unavailable"]}
        onChange={(next) => lab.setPermission(next)}
      />
      <Segmented<LabStorage>
        label="Storage"
        value={lab.storage.get()}
        options={["persistent", "notPersistent", "unknown", "unavailable"]}
        onChange={(next) => lab.setStorage(next)}
      />
      <Segmented<LabEstimate>
        label="Usage"
        value={lab.estimate.get()}
        options={["measuring", "small", "large"]}
        onChange={(next) => lab.setEstimate(next)}
      />
      <Segmented<LabUpdate>
        label="Update"
        value={lab.update.get()}
        options={["none", "available", "ready"]}
        onChange={(next) => lab.setUpdate(next)}
      />
      <Check label="Signed in" checked={lab.signedIn.get()} onChange={(next) => lab.signedIn.set(next)} />
      <Check label="Account loading" checked={lab.accountLoading.get()} onChange={(next) => lab.setAccountLoading(next)} />
      <Segmented<"0" | "1" | "3">
        label="Unsent"
        value={String(lab.pendingCount.get()) as "0" | "1" | "3"}
        options={["0", "1", "3"]}
        onChange={(next) => lab.pendingCount.set(Number(next))}
      />
      <Check label="Media cache handler" checked={lab.mediaHandler.get()} onChange={(next) => lab.mediaHandler.set(next)} />
      <button type="button" onClick={() => lab.otherTabUpdate({ sendKey: lab.otherTab.sendKey.peek() === "enter" ? "modEnter" : "enter" })}>
        Other tab: toggle send key
      </button>
      <button type="button" onClick={() => lab.otherTabUpdate({ spellCheck: !lab.otherTab.spellCheck.peek() })}>
        Other tab: toggle spell check
      </button>
    </header>
  )
}

function StatePanel() {
  const snapshot = () => lab.snapshot.get()
  const rest = () => {
    const { events: _events, preferences: _preferences, otherTabPreferences: _other, appearance: _appearance, ...others } = snapshot()
    return others
  }
  return (
    <aside aria-label="Lab state" {...stylex.attrs(styles.panel)}>
      <h2 {...stylex.attrs(styles.panelTitle)}>Preferences (this tab, other tab)</h2>
      <pre {...stylex.attrs(styles.pre)}>
        {JSON.stringify({ preferences: snapshot().preferences, otherTabPreferences: snapshot().otherTabPreferences }, null, 2)}
      </pre>
      <h2 {...stylex.attrs(styles.panelTitle)}>State</h2>
      <pre {...stylex.attrs(styles.pre)}>{JSON.stringify(rest(), null, 2)}</pre>
      <h2 {...stylex.attrs(styles.panelTitle)}>Appearance</h2>
      <pre {...stylex.attrs(styles.pre)}>{JSON.stringify(snapshot().appearance, null, 2)}</pre>
      <h2 {...stylex.attrs(styles.panelTitle)}>Events</h2>
      <pre {...stylex.attrs(styles.pre)}>{snapshot().events.join("\n")}</pre>
    </aside>
  )
}

/** The lab's own switchers: plain radios and checkboxes, so the lab does not depend on the kit it shows. */
function Segmented<T extends string>(props: { label: string; value: T; options: readonly T[]; onChange: (value: T) => void }) {
  return (
    <fieldset {...stylex.attrs(styles.segmented)}>
      <legend {...stylex.attrs(styles.legend)}>{props.label}</legend>
      <For each={props.options}>
        {(option) => (
          <label {...stylex.attrs(styles.segment)}>
            <input
              type="radio"
              name={`lab-${props.label}`}
              value={option}
              checked={props.value === option}
              onChange={() => props.onChange(option)}
            />
            {option}
          </label>
        )}
      </For>
    </fieldset>
  )
}

function Check(props: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label {...stylex.attrs(styles.segment)}>
      <input type="checkbox" checked={props.checked} onChange={(event) => props.onChange(event.currentTarget.checked)} />
      {props.label}
    </label>
  )
}

const styles = stylex.create({
  page: {
    position: "fixed",
    inset: 0,
    display: "flex",
    flexDirection: "column",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  strip: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.md,
    paddingBlock: space.md,
    paddingInline: space.xl,
    backgroundColor: color.sidebarBackground,
    borderBlockEndWidth: "1px",
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
  },
  title: { margin: 0, fontSize: font.sizeTitle3, fontWeight: font.weightSemibold },
  main: { flexGrow: 1, minBlockSize: 0, display: "flex", gap: space.xl, padding: space.xl },
  stage: {
    flexGrow: 1,
    minInlineSize: 0,
    display: "flex",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.content,
    overflow: "hidden",
  },
  stageNarrow: { flexGrow: 0, inlineSize: "400px" },
  panel: {
    inlineSize: "320px",
    flexShrink: 0,
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: space.sm,
  },
  panelTitle: { margin: 0, fontSize: font.sizeCallout, fontWeight: font.weightSemibold, color: color.secondaryLabel },
  pre: {
    margin: 0,
    padding: space.md,
    fontFamily: font.familyMono,
    fontSize: font.sizeFootnote,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    backgroundColor: color.textBackground,
    borderRadius: radius.control,
  },
  segmented: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    margin: 0,
    paddingBlock: space.xxs,
    paddingInline: space.sm,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.control,
  },
  legend: { float: "inline-start", marginInlineEnd: space.sm, padding: 0, color: color.secondaryLabel },
  segment: { display: "inline-flex", alignItems: "center", gap: space.xs },
})

const container = document.getElementById("root")
if (container) render(() => <Lab />, container)
