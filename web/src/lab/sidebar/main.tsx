/**
 * Sidebar lab: `SidebarView` over a real `SidebarModel`, store client and
 * scheduler, fed by a stand-in core (lab-core.ts) through the scripted
 * endpoint. The strip changes one chat, reorders, pins, switches mode,
 * scales to 5,000 chats and sets density, appearance and direction; the
 * panel shows what the last operation cost: components created (a Solid
 * component runs once, so an update that only changes a row creates none)
 * and DOM changes in the sidebar.
 *
 * Driving it: `globalThis.__sidebarLab` is the state as plain data and
 * `globalThis.__sidebarLabControl` the operations (each returns a promise of
 * `{ name, rows, lists, total, mutations, ms }`).
 *
 * Query parameters: lab-sidebar.html?count=5000&theme=dark&dir=rtl&density=compact
 */

import "@inline/reactive/solid"
import { createRenderCounter } from "@inline/reactive/solid/testing"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { render, type JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For } from "solid-js"
import { SidebarView, type SidebarDensity, type UnreadStyle } from "../../features/sidebar"
import type { Latency } from "./lab-core"
import { applyDir, applyTheme, SidebarLab, type LabDir, type LabTheme } from "./lab-model"

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime")
}

const params = new URLSearchParams(location.search)
const initialCount = Math.max(0, Math.min(20_000, Number(params.get("count") ?? 300) || 0))
const counter = createRenderCounter()
const lab = new SidebarLab(counter, initialCount)
const initialTheme: LabTheme = params.get("theme") === "dark" ? "dark" : params.get("theme") === "light" ? "light" : "system"
const initialDir: LabDir = params.get("dir") === "rtl" ? "rtl" : "ltr"
lab.setTheme(initialTheme)
lab.setDir(initialDir)
if (params.get("density") === "compact") lab.density.set("compact")
applyTheme(initialTheme)
applyDir(initialDir)

;(globalThis as { __sidebarLabControl?: unknown }).__sidebarLabControl = lab.control()

function Lab() {
  return (
    <div {...stylex.attrs(styles.page)}>
      <ControlStrip />
      <div {...stylex.attrs(styles.main)}>
        <div data-lab-stage="" {...stylex.attrs(styles.stage)}>
          <SidebarView
            model={lab.session.get().model}
            density={lab.density.get()}
            unreadStyle={lab.unreadStyle.get()}
            ready={lab.ready}
            actions={lab.actions}
            typingFor={lab.typingFor}
            onOpened={lab.onOpened}
            handle={lab.handle}
            header={lab.chrome.get() ? <StageHeader /> : undefined}
            footer={lab.chrome.get() ? <StageFooter /> : undefined}
          />
        </div>
        <Panel />
      </div>
    </div>
  )
}

function StageHeader() {
  return (
    <div {...stylex.attrs(styles.stageHeader)}>
      <strong>Inline</strong>
      <span {...stylex.attrs(styles.muted)}>header slot</span>
    </div>
  )
}

function StageFooter() {
  return <div {...stylex.attrs(styles.stageFooter, styles.muted)}>footer slot</div>
}

function ControlStrip() {
  return (
    <header {...stylex.attrs(styles.strip)}>
      <h1 {...stylex.attrs(styles.title)}>Sidebar lab</h1>
      <Group label="Row">
        <input
          type="number"
          min={1}
          value={lab.position.get()}
          aria-label="List position the row operations act on"
          onInput={(event) => lab.position.set(Math.max(1, Number(event.currentTarget.value) || 1))}
          {...stylex.attrs(styles.number)}
        />
        <Action onClick={() => lab.newMessage()}>New message</Action>
        <Action onClick={() => lab.outgoingMessage()}>Sent message</Action>
        <Action onClick={() => lab.unreadUp()}>Unread +1</Action>
        <Action onClick={() => lab.markRead()}>Mark read</Action>
        <Action onClick={() => lab.toggleMark()}>Unread mark</Action>
        <Action onClick={() => lab.draft()}>Draft</Action>
        <Action onClick={() => lab.clearDraft()}>Clear draft</Action>
        <Action onClick={() => lab.togglePin()}>Pin / unpin</Action>
        <Action onClick={() => lab.rename()}>Rename</Action>
        <Action onClick={() => lab.typing()}>Typing</Action>
        <Action onClick={() => lab.typing(undefined, "recording")}>Recording</Action>
        <Action onClick={() => lab.typing(undefined, "working")}>Working</Action>
        <Action onClick={() => lab.stopTyping()}>Stop typing</Action>
        <Action onClick={() => lab.close()}>Close</Action>
        <Action onClick={() => lab.open()}>Open</Action>
      </Group>
      <Group label="List">
        <Action onClick={() => lab.reorder()}>Reorder visible</Action>
        <Action onClick={() => lab.scale(50)}>50</Action>
        <Action onClick={() => lab.scale(500)}>500</Action>
        <Action onClick={() => lab.scale(5000)}>5,000</Action>
        <Action onClick={() => lab.scale(0)}>Empty</Action>
        <Action onClick={() => lab.restart()}>Restart</Action>
        <Action onClick={() => void lab.scrollTest()}>Scroll test (fling)</Action>
        <Action onClick={() => void lab.scrollTest(120, 20)}>Scroll test (slow)</Action>
        <Action onClick={() => lab.focusSidebar()}>Focus sidebar</Action>
      </Group>
      <Choice<"inbox" | "all">
        label="Mode"
        value={lab.session.get().model.mode.get() === "all" ? "all" : "inbox"}
        options={["inbox", "all"]}
        onChange={(value) => void lab.setMode(value)}
      />
      <Choice<string>
        label="Core latency"
        value={String(lab.latency.get())}
        options={["0", "400", "2000", "never"]}
        onChange={(value) => lab.setLatency((value === "never" ? "never" : Number(value)) as Latency)}
      />
      <Choice<SidebarDensity>
        label="Density"
        value={lab.density.get()}
        options={["standard", "compact"]}
        onChange={(v) => void lab.setDensity(v)}
      />
      <Choice<UnreadStyle>
        label="Unread"
        value={lab.unreadStyle.get()}
        options={["count", "dot"]}
        onChange={(v) => void lab.setUnreadStyle(v)}
      />
      <Choice<LabTheme> label="Appearance" value={lab.theme.get()} options={["system", "light", "dark"]} onChange={(v) => lab.setTheme(v)} />
      <Choice<LabDir> label="Direction" value={lab.dir.get()} options={["ltr", "rtl"]} onChange={(v) => lab.setDir(v)} />
      <label {...stylex.attrs(styles.check)}>
        <input type="checkbox" checked={lab.chrome.get()} onChange={(event) => lab.chrome.set(event.currentTarget.checked)} />
        Header and footer
      </label>
    </header>
  )
}

function Panel() {
  const last = () => lab.lastOp.get()
  const scroll = () => lab.lastScroll.get()
  const session = () => lab.session.get()
  return (
    <aside {...stylex.attrs(styles.panel)}>
      <h2 {...stylex.attrs(styles.panelTitle)}>Last operation</h2>
      <dl {...stylex.attrs(styles.stats)}>
        <dt>Operation</dt>
        <dd>{last()?.name ?? "none"}</dd>
        <dt>Rows created</dt>
        <dd data-lab-rows="">{last()?.rows ?? 0}</dd>
        <dt>Lists created</dt>
        <dd>{last()?.lists ?? 0}</dd>
        <dt>Components created</dt>
        <dd>{last()?.total ?? 0}</dd>
        <dt>DOM changes in the sidebar</dt>
        <dd data-lab-mutations="">{last()?.mutations ?? 0}</dd>
        <dt>Time to update</dt>
        <dd>{last() ? `${last()!.ms} ms` : "none"}</dd>
      </dl>
      <h2 {...stylex.attrs(styles.panelTitle)}>Scroll test</h2>
      <dl {...stylex.attrs(styles.stats)}>
        <dt>Frames, step</dt>
        <dd>{scroll() ? `${scroll()!.frames} frames, ${scroll()!.step} px a frame` : "not run"}</dd>
        <dt>Frame (median / p95 / max)</dt>
        <dd>{scroll() ? `${scroll()!.frameMs.median} / ${scroll()!.frameMs.p95} / ${scroll()!.frameMs.max} ms` : "not run"}</dd>
        <dt>Script per frame (median / p95 / max)</dt>
        <dd>{scroll() ? `${scroll()!.scriptMs.median} / ${scroll()!.scriptMs.p95} / ${scroll()!.scriptMs.max} ms` : "not run"}</dd>
        <dt>Long animation frames</dt>
        <dd>
          {scroll()
            ? scroll()!.longFrames.supported
              ? `${scroll()!.longFrames.count} (max ${scroll()!.longFrames.maxMs} ms, ${scroll()!.longFrames.scriptMs} ms script)`
              : "not reported by this browser"
            : "not run"}
        </dd>
        <dt>Rows created (scroll / max per frame / fill-in)</dt>
        <dd>{scroll() ? `${scroll()!.rowsRendered} / ${scroll()!.maxRowsInOneFrame} / ${scroll()!.fillRows}` : "not run"}</dd>
        <dt>DOM changes (scroll / max per frame / fill-in)</dt>
        <dd>
          {scroll() ? `${scroll()!.mutations} / ${scroll()!.maxMutationsInOneFrame} / ${scroll()!.fillMutations}` : "not run"}
        </dd>
        <dt>Options visible in the DOM (max)</dt>
        <dd>{scroll() ? scroll()!.maxRenderedAtOnce : "not run"}</dd>
      </dl>
      <h2 {...stylex.attrs(styles.panelTitle)}>State</h2>
      <dl {...stylex.attrs(styles.stats)}>
        <dt>Chats / listed</dt>
        <dd>
          {session().core.count.get()} / {session().model.items.get().length}
        </dd>
        <dt>Core answered</dt>
        <dd>{session().core.ready.get() ? "yes" : "no"}</dd>
        <dt>Focused pane shows</dt>
        <dd>{describe(session().workspace.focusedDestination.get())}</dd>
        <dt>Panes</dt>
        <dd>{session().workspace.panes.get().length}</dd>
      </dl>
      <h2 {...stylex.attrs(styles.panelTitle)}>Events</h2>
      <ul {...stylex.attrs(styles.log)}>
        <For each={lab.log.get()} keyed={false}>
          {(line) => <li>{line()}</li>}
        </For>
      </ul>
      <p {...stylex.attrs(styles.hint)}>
        Keyboard: Tab into the list, arrows, Home, End, Page keys, type a title, Enter or Space to open (with ⌘ or Ctrl
        for a new tab, Option or Alt for the other pane), Shift+F10 or the context menu key for actions.
      </p>
    </aside>
  )
}

const describe = (destination: { kind: string; chatId?: string }): string =>
  destination.chatId ? `${destination.kind} ${destination.chatId}` : destination.kind

function Group(props: { label: string; children: JSX.Element }) {
  return (
    <fieldset {...stylex.attrs(styles.group)}>
      <legend {...stylex.attrs(styles.legend)}>{props.label}</legend>
      {props.children}
    </fieldset>
  )
}

function Action(props: { onClick: () => unknown; children: JSX.Element }) {
  return (
    <button type="button" onClick={() => void props.onClick()} {...stylex.attrs(styles.button)}>
      {props.children}
    </button>
  )
}

/** The lab's own switcher: plain radio buttons, independent of the kit. */
function Choice<T extends string>(props: { label: string; value: T; options: readonly T[]; onChange: (value: T) => void }) {
  return (
    <fieldset {...stylex.attrs(styles.group)}>
      <legend {...stylex.attrs(styles.legend)}>{props.label}</legend>
      <For each={props.options}>
        {(option) => (
          <label {...stylex.attrs(styles.check)}>
            <input
              type="radio"
              name={props.label}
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
    flexShrink: 0,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.md,
    paddingBlock: space.sm,
    paddingInline: space.lg,
    borderBlockEndWidth: "1px",
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
  },
  title: { margin: 0, fontSize: font.sizeTitle3, fontWeight: font.weightSemibold },
  main: { flexGrow: 1, minHeight: 0, display: "flex" },
  stage: {
    flexShrink: 0,
    width: "280px",
    minHeight: 0,
    borderInlineEndWidth: "1px",
    borderInlineEndStyle: "solid",
    borderInlineEndColor: color.separator,
  },
  stageHeader: {
    display: "flex",
    alignItems: "baseline",
    justifyContent: "space-between",
    height: "38px",
    paddingInline: "17px",
    boxSizing: "border-box",
    paddingBlockStart: "12px",
  },
  stageFooter: { paddingBlock: space.md, paddingInline: "17px" },
  muted: { color: color.secondaryLabel, fontSize: font.sizeCallout },
  panel: { flexGrow: 1, minWidth: 0, overflow: "auto", paddingBlock: space.lg, paddingInline: space.xl },
  panelTitle: { marginBlock: `${space.lg} ${space.xs}`, marginInline: 0, fontSize: font.sizeHeadline, fontWeight: font.weightSemibold },
  stats: {
    display: "grid",
    gridTemplateColumns: "max-content 1fr",
    columnGap: space.lg,
    rowGap: space.xxs,
    margin: 0,
    fontVariantNumeric: "tabular-nums",
  },
  log: { margin: 0, paddingInlineStart: space.xl, color: color.secondaryLabel, fontSize: font.sizeCallout },
  hint: { marginBlockStart: space.xl, color: color.secondaryLabel, fontSize: font.sizeCallout, maxWidth: "520px" },
  group: {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.xs,
    margin: 0,
    paddingBlock: space.xxs,
    paddingInline: space.sm,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.control,
  },
  legend: { float: "inline-start", marginInlineEnd: space.xs, color: color.secondaryLabel, fontSize: font.sizeCallout },
  check: { display: "inline-flex", alignItems: "center", gap: space.xxs, fontSize: font.sizeCallout },
  button: { fontSize: font.sizeCallout },
  number: { width: "56px" },
})

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root")
render(() => <Lab />, root)
