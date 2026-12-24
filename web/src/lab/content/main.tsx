/**
 * Content lab: every media kind, block kind and status, attachment, button,
 * service row and header, inside real message rows; a streaming block with
 * per-block render counts; and a height check that measures each row before
 * and after its media loads. Every byte is made in the page (canvas, WAV,
 * recorded WebM); nothing is fetched.
 *
 * Query parameters set the starting state for screenshots:
 *   lab-content.html?appearance=dark&theme=pink&dir=rtl&own=1 (own: every row is the viewer's own message)
 *
 * Controls for automation: `globalThis.__contentLabControl` (see README).
 * The block counts come from the content views' `debug.onBlockRender` hook;
 * in Solid a block view runs once per block it creates.
 */

import "@inline/reactive/solid"
import * as stylex from "@stylexjs/stylex"
import type { MessageRowId } from "@inline/core-protocol"
import { type Appearance, THEME_IDS, THEME_TITLES, type ThemeId } from "@inline/ui/theme"
import { startDocumentAppearance } from "@inline/ui/theme/stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { render } from "@solidjs/web"
import { createMemo, createSignal, For, Show } from "solid-js"
import { createTimeFormatter } from "@inline/chat-ui"
import { AlbumFiles, AlbumGrid, type ContentEnv, MessageContent, ServiceRow } from "../../features/content"
import {
  CONTENT_SLOT_SECTIONS,
  createMessageTimes,
  type MessageRowContext,
  MessageRowSignalView,
  planContent,
  presentSender,
  presentVia,
  type ReplyPresentation,
  slottedContent,
} from "../../features/message"
import { userById } from "./fixtures"
import { ContentLab, STREAM_ROW_ID } from "./lab-model"

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime")
}

const appearance = startDocumentAppearance()
const params = new URLSearchParams(location.search)
const startAppearance = params.get("appearance")
if (startAppearance === "light" || startAppearance === "dark" || startAppearance === "system") appearance.setAppearance(startAppearance)
const startTheme = params.get("theme")
if (startTheme && (THEME_IDS as readonly string[]).includes(startTheme)) appearance.setTheme(startTheme as ThemeId)
document.documentElement.dir = params.get("dir") === "rtl" ? "rtl" : "ltr"

const lab = new ContentLab({ own: params.get("own") === "1" })
const times = createMessageTimes(createTimeFormatter())

// ---------------------------------------------------------------------------
// Automation surface

const control = {
  setAppearance: (value: Appearance) => appearance.setAppearance(value),
  setTheme: (value: ThemeId) => appearance.setTheme(value),
  setDirection: (value: "ltr" | "rtl") => {
    document.documentElement.dir = value
  },
  setCanApprove: (value: boolean) => lab.setCanApprove(value),
  setSlowDelay: (ms: number) => {
    lab.slowDelay = ms
  },
  reloadMedia: () => lab.reload(),
  checkHeights: () => lab.checkHeights(),
  startStream: (rate = 30) => lab.startStream(rate),
  stopStream: () => lab.stopStream(),
  resetStream: () => lab.resetStream(),
  streamCounts: () => lab.streamCounts(),
}

Object.assign(globalThis, {
  __contentLab: {
    get log() {
      return lab.log.peek()
    },
    get heights() {
      return lab.heights.peek()
    },
    get streaming() {
      return lab.streaming.peek()
    },
    get blockRenders() {
      return Object.fromEntries(lab.blockRenders)
    },
    get rows() {
      return lab.sections.flatMap((section) => section.fixtures.map((fixture) => ({ section: section.id, id: fixture.row.id, title: fixture.title })))
    },
  },
  __contentLabControl: control,
})

// ---------------------------------------------------------------------------
// Rows

const contexts = new WeakMap<ContentEnv, MessageRowContext>()
const contextFor = (env: ContentEnv): MessageRowContext => {
  let context = contexts.get(env)
  if (!context) {
    context = {
      times,
      isDM: false,
      handlers: env.handlers,
      content: slottedContent(
        (message, slot) => {
          const album = lab.album(message().id)
          if (album && slot === "picture") return <AlbumGrid rows={album} env={env} />
          if (album && slot === "file") return <AlbumFiles rows={album} env={env} />
          return <MessageContent message={message()} env={env} sections={CONTENT_SLOT_SECTIONS[slot]} />
        },
        (row) => planContent(row, lab.album(row.id)),
      ),
    }
    contexts.set(env, context)
  }
  return context
}

function LabRow(props: { rowId: MessageRowId; title: string; reply?: ReplyPresentation | undefined; context: MessageRowContext }) {
  // The sender of the row's first version, built once per row (rows keep their ID).
  const sender = createMemo(() => {
    const initial = lab.row(props.rowId).peek()
    const user = initial && !initial.out ? userById.get(initial.fromId) : undefined
    return user ? presentSender(user) : undefined
  })
  const via = createMemo(() => {
    const via = lab.row(props.rowId).peek()?.via
    return via && presentVia(via, sender(), via.kind === "bot" ? userById.get(via.botUserId) : undefined)
  })
  return (
    <figure {...stylex.attrs(styles.fixture)}>
      <figcaption {...stylex.attrs(styles.caption)}>{props.title}</figcaption>
      <MessageRowSignalView row={lab.row(props.rowId)} firstInGroup lastInGroup context={props.context} sender={sender()} reply={props.reply} via={via()} />
    </figure>
  )
}

function Gallery(props: { context: MessageRowContext }) {
  // Keyed on the generation: "Reload media" mounts every row again (a string, so generation 0 counts as present).
  return (
    <Show when={`generation ${lab.generation.get()}`} keyed>
      <div data-lab-measure="" {...stylex.attrs(styles.gallery)}>
        <For each={lab.sections}>
          {(section) => (
            <section aria-labelledby={`section-${section.id}`} {...stylex.attrs(styles.section)}>
              <h2 id={`section-${section.id}`} {...stylex.attrs(styles.sectionTitle)}>
                {section.title}
              </h2>
              <For each={section.fixtures}>
                {(fixture) => <LabRow rowId={fixture.row.id} title={fixture.title} reply={fixture.reply} context={props.context} />}
              </For>
            </section>
          )}
        </For>
      </div>
    </Show>
  )
}

function Services(props: { env: ContentEnv }) {
  return (
    <section aria-labelledby="section-service" {...stylex.attrs(styles.section)}>
      <h2 id="section-service" {...stylex.attrs(styles.sectionTitle)}>
        Service rows
      </h2>
      <For each={lab.services}>
        {(fixture) => (
          <figure {...stylex.attrs(styles.fixture)}>
            <figcaption {...stylex.attrs(styles.caption)}>{fixture.title}</figcaption>
            <ServiceRow message={fixture.row} env={props.env} />
          </figure>
        )}
      </For>
    </section>
  )
}

function Streaming(props: { context: MessageRowContext }) {
  const streaming = () => lab.streaming.get()
  return (
    <section aria-labelledby="section-stream" {...stylex.attrs(styles.section)}>
      <h2 id="section-stream" {...stylex.attrs(styles.sectionTitle)}>
        Streaming blocks
      </h2>
      <p {...stylex.attrs(styles.hint)}>
        Each update appends a word to the last paragraph or starts a new one. Only the growing block should count up; the
        heading and the earlier paragraphs stay at their first count.
      </p>
      <div {...stylex.attrs(styles.controls)}>
        <button type="button" onClick={() => (streaming() ? lab.stopStream() : lab.startStream(30))}>
          {streaming() ? "Stop" : "Start at 30/s"}
        </button>
        <button type="button" disabled={streaming()} onClick={() => lab.startStream(60)}>
          Start at 60/s
        </button>
        <button type="button" onClick={() => lab.resetStream()}>
          Reset
        </button>
      </div>
      <div {...stylex.attrs(styles.streamLayout)}>
        <div {...stylex.attrs(styles.streamRow)}>
          <LabRow rowId={STREAM_ROW_ID} title="Agent message" context={props.context} />
        </div>
        <pre aria-label="Renders per block" ref={lab.countsTarget} {...stylex.attrs(styles.counts)} />
      </div>
    </section>
  )
}

function Heights() {
  const checking = () => lab.checking.get()
  return (
    <section aria-labelledby="section-heights" {...stylex.attrs(styles.section)}>
      <h2 id="section-heights" {...stylex.attrs(styles.sectionTitle)}>
        Height check
      </h2>
      <p {...stylex.attrs(styles.hint)}>
        Reloads every source on hold, measures each row and media box, releases the loads, waits, and measures again.
        Before and after must be equal.
      </p>
      <div {...stylex.attrs(styles.controls)}>
        <button type="button" disabled={checking()} onClick={() => void lab.checkHeights()}>
          {checking() ? "Checking…" : "Check heights"}
        </button>
      </div>
      <Show when={lab.heights.get()}>
        {(results) => (
          <table {...stylex.attrs(styles.results)}>
            <thead>
              <tr>
                <th scope="col">Row</th>
                <th scope="col">Before</th>
                <th scope="col">After</th>
                <th scope="col">Media boxes (before → after)</th>
                <th scope="col">Equal</th>
              </tr>
            </thead>
            <tbody>
              <For each={results()}>
                {(result) => (
                  <tr data-equal={String(result.equal)}>
                    <td>{result.title}</td>
                    <td {...stylex.attrs(styles.number)}>{result.before.toFixed(1)}</td>
                    <td {...stylex.attrs(styles.number)}>{result.after.toFixed(1)}</td>
                    <td {...stylex.attrs(styles.number)}>
                      {result.media.map((box) => `${box.before.toFixed(1)} → ${box.after.toFixed(1)}`).join(", ")}
                    </td>
                    <td {...stylex.attrs(result.equal ? styles.pass : styles.fail)}>{result.equal ? "yes" : "NO"}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        )}
      </Show>
    </section>
  )
}

function Log() {
  return (
    <output aria-live="polite" {...stylex.attrs(styles.log)}>
      {lab.log.get()}
    </output>
  )
}

// ---------------------------------------------------------------------------
// Page

function Lab() {
  const [dir, setDir] = createSignal(document.documentElement.dir === "rtl" ? "rtl" : "ltr")
  // A new environment (approve switch, reload) gives every row a new context.
  const context = () => contextFor(lab.env.get())
  return (
    <div {...stylex.attrs(styles.page)}>
      <header {...stylex.attrs(styles.header)}>
        <h1 {...stylex.attrs(styles.title)}>Content lab</h1>
        <label {...stylex.attrs(styles.check)}>
          Appearance
          <select
            value={appearance.appearance.get()}
            onChange={(event) => appearance.setAppearance(event.currentTarget.value as Appearance)}
          >
            <option value="system">System</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        <label {...stylex.attrs(styles.check)}>
          Theme
          <select value={appearance.theme.get()} onChange={(event) => appearance.setTheme(event.currentTarget.value as ThemeId)}>
            <For each={THEME_IDS}>
              {(id) => (
                <option value={id} selected={appearance.theme.get() === id}>
                  {THEME_TITLES[id]}
                </option>
              )}
            </For>
          </select>
        </label>
        <label {...stylex.attrs(styles.check)}>
          Direction
          <select
            value={dir()}
            onChange={(event) => {
              const next = event.currentTarget.value === "rtl" ? "rtl" : "ltr"
              document.documentElement.dir = next
              setDir(next)
            }}
          >
            <option value="ltr">Left to right</option>
            <option value="rtl">Right to left</option>
          </select>
        </label>
        <label {...stylex.attrs(styles.check)}>
          <input type="checkbox" checked={lab.canApprove.get()} onChange={(event) => lab.setCanApprove(event.currentTarget.checked)} />
          Viewer can approve
        </label>
        <label {...stylex.attrs(styles.check)}>
          Slow loads
          {/* Set once: the lab's delay is a plain field the select writes. */}
          <select value={String(lab.slowDelay)} onChange={(event) => (lab.slowDelay = Number(event.currentTarget.value))}>
            <option value="600">0.6 s</option>
            <option value="1500">1.5 s</option>
            <option value="4000">4 s</option>
          </select>
        </label>
        <button type="button" onClick={() => lab.reload()}>
          Reload media
        </button>
        <Log />
      </header>
      <main {...stylex.attrs(styles.main)}>
        <Heights />
        <Streaming context={context()} />
        <Gallery context={context()} />
        <Services env={lab.env.get()} />
      </main>
    </div>
  )
}

const styles = stylex.create({
  page: {
    minBlockSize: "100vh",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  header: {
    position: "sticky",
    insetBlockStart: 0,
    zIndex: 2,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.lg,
    paddingBlock: space.md,
    paddingInline: space.xl,
    backgroundColor: color.sidebarBackground,
    borderBlockEndWidth: "1px",
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
  },
  title: { margin: 0, fontSize: font.sizeTitle3, fontWeight: font.weightSemibold },
  check: { display: "inline-flex", alignItems: "center", gap: space.xs },
  log: {
    flexBasis: "100%",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  main: {
    display: "flex",
    flexDirection: "column",
    gap: space.huge,
    paddingBlock: space.xl,
    maxInlineSize: "960px",
    marginInline: "auto",
  },
  gallery: { display: "flex", flexDirection: "column", gap: space.huge },
  section: { display: "flex", flexDirection: "column", gap: space.md },
  sectionTitle: { margin: 0, paddingInline: space.xl, fontSize: font.sizeTitle2, fontWeight: font.weightSemibold },
  hint: { margin: 0, paddingInline: space.xl, color: color.secondaryLabel },
  controls: { display: "flex", gap: space.md, paddingInline: space.xl },
  fixture: {
    margin: 0,
    paddingBlock: space.xs,
    borderBlockStartWidth: "1px",
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
  },
  caption: { paddingInline: space.xl, paddingBlockEnd: space.xxs, fontSize: font.sizeCallout, color: color.secondaryLabel },
  streamLayout: { display: "flex", flexWrap: "wrap", gap: space.lg, alignItems: "flex-start" },
  streamRow: { flexGrow: 1, flexBasis: "420px", minInlineSize: 0 },
  counts: {
    margin: 0,
    marginInline: space.xl,
    paddingBlock: space.sm,
    paddingInline: space.md,
    minInlineSize: "200px",
    borderRadius: "6px",
    backgroundColor: color.sidebarBackground,
    fontFamily: font.familyMono,
    fontSize: font.sizeCallout,
  },
  results: { marginInline: space.xl, borderCollapse: "collapse", fontSize: font.sizeCallout },
  number: { fontVariantNumeric: "tabular-nums", paddingInline: space.md },
  pass: { color: color.green, fontWeight: font.weightSemibold },
  fail: { color: color.red, fontWeight: font.weightSemibold },
})

const root = document.getElementById("root")
if (root) render(() => <Lab />, root)
