/**
 * Message lab: every case the message row views handle, a streaming row, and
 * 500 rows in a plain scrolling container to judge density. Switch light,
 * dark, direction and DM layout in the strip; "Update counts" shows how many
 * times each row's DOM has changed since it mounted (one count per batch of
 * DOM changes, from a MutationObserver per row), so you can check that a
 * reaction, a flash or a streaming update touches one row only.
 *
 * Query parameters set the starting state for screenshots:
 *   lab-messages.html?theme=dark&dir=rtl&counts=1&style=minimal
 *
 * `globalThis.__messageLab` is the lab: `state()` reads the row menu (open,
 * items with `aria-label` and `aria-keyshortcuts`), the reaction chips
 * (name, tooltip, pressed) and the picker anchor; `rightClick(rowId)`,
 * `loadEmojiNames()`, `closePicker()`.
 */

import { attach } from "@inline/reactive/solid"
import * as stylex from "@stylexjs/stylex"
import { personPhoto } from "@inline/chat-ui"
import type { MessageRow } from "@inline/core-protocol"
import type { TimelineItem } from "@inline/timeline"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { render } from "@solidjs/web"
import { createMemo, createSignal, For, Match, Switch, untrack } from "solid-js"
import {
  CONTENT_SLOT_SECTIONS,
  DaySeparatorRow,
  LoadingOlderRow,
  MessageActionsRegion,
  type MessageRowContext,
  type MessageRowHandlers,
  MessageRowSignalView,
  presentSender,
  presentVia,
  slottedContent,
  UnreadLineRow,
} from "../../features/message"
import { createContentEnv, MessageContent } from "../../features/content"
import { STREAM_ROW_ID, userById, VIEWER_ID } from "./fixtures"
import { exposeLab, MessageLab } from "./lab-model"

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime")
}

type Theme = "system" | "light" | "dark"
type Dir = "ltr" | "rtl"

const params = new URLSearchParams(location.search)
const initialTheme: Theme = params.get("theme") === "dark" ? "dark" : params.get("theme") === "light" ? "light" : "system"
const initialDir: Dir = params.get("dir") === "rtl" ? "rtl" : "ltr"

const applyTheme = (theme: Theme) => {
  document.documentElement.style.colorScheme = theme === "system" ? "light dark" : theme
}
const applyDir = (dir: Dir) => {
  document.documentElement.dir = dir
}
applyTheme(initialTheme)
applyDir(initialDir)

const minimal = params.get("style") === "minimal"

const lab = new MessageLab()
exposeLab(lab)

// ---------------------------------------------------------------------------
// Update counts: a MutationObserver per row counts the batches of DOM changes
// the row gets after it mounts (in Solid a row's component runs once; an
// update re-runs only the bindings that read what changed). The badge is
// written directly and its own changes are not counted, so counting never
// updates anything else.

const updateCounts = new Map<string, number>()
const badges = new Map<string, HTMLElement>()
let countsVisible = params.get("counts") === "1"

const setCountsVisible = (visible: boolean) => {
  countsVisible = visible
  for (const badge of badges.values()) badge.hidden = !visible
}

/** Wires one row's probe: `element` holds the row and, last, its badge. */
const probe = (id: string) => (element: HTMLElement) => {
  const badge = element.lastElementChild instanceof HTMLElement ? element.lastElementChild : null
  if (badge) {
    badges.set(id, badge)
    badge.textContent = String(updateCounts.get(id) ?? 0)
    badge.hidden = !countsVisible
  }
  const observer = new MutationObserver((records) => {
    if (badge && records.every((record) => badge.contains(record.target))) return
    const count = (updateCounts.get(id) ?? 0) + 1
    updateCounts.set(id, count)
    if (badge) badge.textContent = String(count)
  })
  observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
  return () => {
    observer.disconnect()
    if (badge && badges.get(id) === badge) badges.delete(id)
  }
}

// ---------------------------------------------------------------------------
// Row context: created once per DM setting, so rows keep their props.

const handlers: MessageRowHandlers = {
  onReplyClick: (_rowId, messageId) => {
    const target = lab.galleryItems.find((item) => item.kind === "message" && item.row.messageId === messageId)
    if (target?.kind !== "message") {
      lab.note(`Reply target ${messageId} is not loaded`)
      return
    }
    document.querySelector(`[data-message-row="${target.row.id}"]`)?.scrollIntoView({ block: "center" })
    lab.flash(target.row.id)
    lab.note(`Jumped to message ${messageId}`)
  },
  onReactionClick: (rowId, reaction) => {
    lab.toggleReaction(rowId, reaction.emoji)
    lab.note(`${reaction.mine ? "Removed" : "Added"} ${reaction.emoji}`)
  },
  onSenderClick: (userId) => lab.note(`Sender ${userId}`),
  onMention: (target) => lab.note(`Mention ${JSON.stringify(target)}`),
  onThreadRef: (target) => lab.note(`Thread ${JSON.stringify(target)}`),
  onBotCommand: (node) => lab.note(`Bot command ${node.command}`),
  onAppLink: (link) => lab.note(`App link ${link.href}`),
  onExternalLink: (link, event) => {
    event.preventDefault()
    lab.note(`External link ${link.href} (not followed in the lab)`)
  },
}

// The real content views (features/content), placed through the row's three
// slots. One environment and one source for the page, so rows keep their props.
const contentEnv = createContentEnv({
  layout: minimal ? { minimal: { textWidth: 600 } } : {},
  handlers: {
    onAction: ({ button }) => {
      lab.note(`Button ${button.label}`)
      return new Promise((resolve) => setTimeout(resolve, 1200))
    },
    onOpenReplies: ({ chatId }) => lab.note(`Open replies in chat ${chatId}`),
    onOpenMedia: ({ key }) => lab.note(`Open media ${key}`),
    onExternalLink: (link, event) => {
      event.preventDefault()
      lab.note(`External link ${link.href} (not followed in the lab)`)
    },
    onCopyText: (text) => lab.note(`Copy ${text.slice(0, 40)}`),
  },
  names: {
    user: (id) => {
      const user = userById.get(id)
      if (!user) return undefined
      const sender = presentSender(user)
      return { name: sender.fullName, seed: sender.seed, ...personPhoto(sender) }
    },
  },
})

const content = slottedContent((message: () => MessageRow, slot) => (
  <MessageContent message={message()} env={contentEnv} sections={CONTENT_SLOT_SECTIONS[slot]} />
))

const highlightRangesFor = (rowId: string) => lab.find.rangesFor(rowId)

const contexts = new Map<boolean, MessageRowContext>()
const contextFor = (isDM: boolean): MessageRowContext => {
  let context = contexts.get(isDM)
  if (!context) {
    context = {
      times: lab.times,
      minimal,
      isDM,
      handlers,
      actions: lab.actions,
      content,
      highlightRangesFor,
      emojiEngine: lab.emoji.engine,
      viewerId: VIEWER_ID,
    }
    contexts.set(isDM, context)
  }
  return context
}

// ---------------------------------------------------------------------------
// Rows

const dayItem = (item: TimelineItem) => (item.kind === "day" ? item : undefined)
const messageItem = (item: TimelineItem) => (item.kind === "message" ? item : undefined)

/** One timeline item, the way the timeline view will place it. */
function Item(props: { item: TimelineItem; context: MessageRowContext; scope?: string }) {
  return (
    <Switch>
      <Match when={dayItem(props.item)}>
        {(day) => <DaySeparatorRow itemKey={day().key} label={lab.formatter.dayLabel(day().date).text} />}
      </Match>
      <Match when={props.item.kind === "unread"}>
        <UnreadLineRow itemKey={props.item.key} />
      </Match>
      <Match when={messageItem(props.item)}>
        {(item) => (
          <LabRow
            rowId={item().row.id}
            firstInGroup={item().firstInGroup}
            lastInGroup={item().lastInGroup}
            startsDay={item().startsDay}
            itemKey={item().key}
            initial={item().row}
            context={props.context}
            probeId={props.scope ? `${props.scope}/${item().row.id}` : item().row.id}
          />
        )}
      </Match>
    </Switch>
  )
}

function LabRow(props: {
  rowId: string
  firstInGroup: boolean
  lastInGroup: boolean
  startsDay?: boolean
  itemKey: string
  initial: MessageRow
  context: MessageRowContext
  /** Update-count key; the same row shown twice gets two. */
  probeId?: string
}) {
  // Presentations for the row's first message, built once per row (the lab's rows keep their ID).
  const sender = createMemo(() => lab.sender(props.initial))
  const reply = createMemo(() => lab.reply(props.initial))
  const via = createMemo(() => {
    const { via } = props.initial
    return via && presentVia(via, sender(), via.kind === "bot" ? userById.get(via.botUserId) : undefined)
  })
  // The row is keyed by its ID, so its probe key is fixed for its life: read once.
  const probeKey = untrack(() => props.probeId ?? props.rowId)
  return (
    <div ref={attach(probe(probeKey))} {...stylex.attrs(styles.probe)}>
      <MessageRowSignalView
        row={lab.row(props.rowId)}
        firstInGroup={props.firstInGroup}
        lastInGroup={props.lastInGroup}
        startsDay={props.startsDay}
        itemKey={props.itemKey}
        context={props.context}
        sender={sender()}
        reply={reply()}
        via={via()}
        highlight={lab.highlightFor(props.rowId).get()}
      />
      <span aria-hidden="true" {...stylex.attrs(styles.badge)} />
    </div>
  )
}

function Gallery(props: { context: MessageRowContext }) {
  return (
    <MessageActionsRegion controller={lab.actions} style={styles.list}>
      <LoadingOlderRow itemKey="loading" loading={lab.loadingOlder.get()} />
      <For each={lab.galleryItems}>{(item) => <Item item={item} context={props.context} />}</For>
    </MessageActionsRegion>
  )
}

function StreamingRow(props: { context: MessageRowContext }) {
  const streaming = () => lab.streaming.get()
  return (
    <div>
      <div {...stylex.attrs(styles.controls)}>
        <button type="button" onClick={() => (streaming() ? lab.stopStream() : lab.startStream(30))}>
          {streaming() ? "Stop" : "Start"} streaming (30 updates/s)
        </button>
        <button type="button" onClick={() => lab.startStream(60)} disabled={streaming()}>
          Start at 60/s
        </button>
        <button type="button" onClick={() => lab.resetStream()}>
          Reset
        </button>
      </div>
      <MessageActionsRegion controller={lab.actions} style={styles.list}>
        <LabRow
          rowId={STREAM_ROW_ID}
          firstInGroup
          lastInGroup
          itemKey={`m:${STREAM_ROW_ID}`}
          initial={lab.row(STREAM_ROW_ID).peek() as MessageRow}
          context={props.context}
        />
      </MessageActionsRegion>
    </div>
  )
}

const DIRS = ["ltr", "rtl"] as const

/**
 * The same rows in a left-to-right and a right-to-left interface, whatever
 * the page's direction switch says. The panel's `dir` stands for the
 * interface; rows inherit it and only their text takes its own direction.
 */
function DirectionPanels(props: { context: MessageRowContext }) {
  return (
    <div {...stylex.attrs(styles.panels)}>
      <For each={DIRS}>
        {(dir) => (
          <div dir={dir} {...stylex.attrs(styles.panel)}>
            <p {...stylex.attrs(styles.panelTitle)}>{dir === "ltr" ? "Left-to-right interface" : "Right-to-left interface"}</p>
            <MessageActionsRegion controller={lab.actions} style={styles.list}>
              <For each={lab.directionItems}>{(item) => <Item item={item} context={props.context} scope={dir} />}</For>
            </MessageActionsRegion>
          </div>
        )}
      </For>
    </div>
  )
}

function ContentRows(props: { context: MessageRowContext }) {
  return (
    <MessageActionsRegion controller={lab.actions} style={styles.list}>
      <For each={lab.contentItems}>{(item) => <Item item={item} context={props.context} />}</For>
    </MessageActionsRegion>
  )
}

function LongList(props: { context: MessageRowContext }) {
  return (
    <MessageActionsRegion controller={lab.actions} style={styles.scroller}>
      <For each={lab.longItems}>{(item) => <Item item={item} context={props.context} />}</For>
    </MessageActionsRegion>
  )
}

const revealRow = (rowId: string | undefined) => {
  if (rowId) document.querySelector(`[data-message-row="${rowId}"]`)?.scrollIntoView({ block: "center" })
}

/** Find in chat, as the find bar will drive it: the active match's row is highlighted. */
function FindBar() {
  return (
    <div role="search" {...stylex.attrs(styles.check)}>
      <input
        type="search"
        aria-label="Find in chat"
        placeholder="Find (try “deploy”)"
        onInput={(event) => revealRow(lab.search(event.currentTarget.value))}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return
          event.preventDefault()
          revealRow(lab.nextMatch(event.shiftKey ? -1 : 1))
        }}
      />
      <button type="button" aria-label="Previous match" onClick={() => revealRow(lab.nextMatch(-1))}>
        ↑
      </button>
      <button type="button" aria-label="Next match" onClick={() => revealRow(lab.nextMatch(1))}>
        ↓
      </button>
      <output aria-live="polite">{lab.findStatus.get()}</output>
    </div>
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

const randomLongRow = (): string | undefined => {
  const messages = lab.longItems.filter((item) => item.kind === "message")
  const item = messages[Math.floor(Math.random() * messages.length)]
  return item?.kind === "message" ? item.row.id : undefined
}

function Lab() {
  const [theme, setTheme] = createSignal<Theme>(initialTheme)
  const [dir, setDir] = createSignal<Dir>(initialDir)
  // A new context when the DM switch changes: rows get it as a prop and update in place.
  const context = () => contextFor(lab.isDM.get())
  return (
    <div {...stylex.attrs(styles.page, minimal && styles.listWidth)}>
      <header {...stylex.attrs(styles.header)}>
        <h1 {...stylex.attrs(styles.title)}>Message lab</h1>
        <Segmented
          label="Appearance"
          value={theme()}
          options={["system", "light", "dark"]}
          onChange={(next) => {
            applyTheme(next)
            setTheme(next)
          }}
        />
        <Segmented
          label="Direction"
          value={dir()}
          options={["ltr", "rtl"]}
          onChange={(next) => {
            applyDir(next)
            setDir(next)
          }}
        />
        <label {...stylex.attrs(styles.check)}>
          <input type="checkbox" checked={lab.isDM.get()} onChange={(event) => lab.isDM.set(event.currentTarget.checked)} />
          DM chat
        </label>
        <label {...stylex.attrs(styles.check)}>
          <input type="checkbox" checked={countsVisible} onChange={(event) => setCountsVisible(event.currentTarget.checked)} />
          Update counts
        </label>
        <label {...stylex.attrs(styles.check)}>
          <input
            type="checkbox"
            checked={lab.loadingOlder.get()}
            onChange={(event) => lab.loadingOlder.set(event.currentTarget.checked)}
          />
          Loading older
        </label>
        <button
          type="button"
          onClick={() => {
            const id = randomLongRow()
            if (!id) return
            lab.toggleReaction(id, "🔥")
            document.querySelector(`[data-message-row="${id}"]`)?.scrollIntoView({ block: "center" })
            lab.flash(id)
            lab.note(`Toggled 🔥 on ${id} and flashed it: only that row updates`)
          }}
        >
          React and flash a random row
        </button>
        <FindBar />
        <Log />
      </header>
      <main {...stylex.attrs(styles.main)}>
        <section aria-labelledby="gallery-title" {...stylex.attrs(styles.section)}>
          <h2 id="gallery-title" {...stylex.attrs(styles.sectionTitle)}>
            Gallery
          </h2>
          <p {...stylex.attrs(styles.hint)}>
            Runs of several senders, own and others, every entity, long words and code lines, right to left and mixed
            text, emoji-only, each delivery state, edited, replies, reactions, unsupported content, the media slot and
            the separators. Right-click a message for its menu; links keep the browser&apos;s menu.
          </p>
          <Gallery context={context()} />
        </section>
        <section aria-labelledby="content-title" {...stylex.attrs(styles.section)}>
          <h2 id="content-title" {...stylex.attrs(styles.sectionTitle)}>
            Content
          </h2>
          <p {...stylex.attrs(styles.hint)}>
            The real content views in the row&apos;s slots: a photo out to the bubble&apos;s edges above its caption,
            a link preview and a reply summary below the text, &quot;Sent via&quot; before the time, bot buttons
            under the bubble, a sticker and a see-through picture without a caption with no bubble, and rich blocks in place of the text
            (it must appear once). Media has no URL here, so boxes show their reserved size.
          </p>
          <ContentRows context={context()} />
        </section>
        <section aria-labelledby="direction-title" {...stylex.attrs(styles.section)}>
          <h2 id="direction-title" {...stylex.attrs(styles.sectionTitle)}>
            Direction
          </h2>
          <p {...stylex.attrs(styles.hint)}>
            Arabic from another sender must sit at the interface&apos;s start with its avatar and name there too;
            your own messages at its end, in either script. Only the text inside each bubble takes its own direction.
          </p>
          <DirectionPanels context={context()} />
        </section>
        <section aria-labelledby="stream-title" {...stylex.attrs(styles.section)}>
          <h2 id="stream-title" {...stylex.attrs(styles.sectionTitle)}>
            Streaming
          </h2>
          <StreamingRow context={context()} />
        </section>
        <section aria-labelledby="long-title" {...stylex.attrs(styles.section)}>
          <h2 id="long-title" {...stylex.attrs(styles.sectionTitle)}>
            500 rows
          </h2>
          <LongList context={context()} />
        </section>
      </main>
    </div>
  )
}

/** Plain radio buttons, so the lab does not depend on the kit for its own chrome. */
function Segmented<T extends string>(props: { label: string; value: T; options: readonly T[]; onChange: (value: T) => void }) {
  return (
    <fieldset {...stylex.attrs(styles.segmented)}>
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
  // As the timeline's root: an album goes by the list's width.
  listWidth: { containerType: "inline-size" },
  page: {
    position: "fixed",
    inset: 0,
    overflow: "auto",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  header: {
    position: "sticky",
    top: 0,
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
  segmented: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    margin: 0,
    padding: 0,
    borderStyle: "none",
  },
  legend: { float: "inline-start", marginInlineEnd: space.sm, color: color.secondaryLabel },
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
  section: { display: "flex", flexDirection: "column", gap: space.md },
  sectionTitle: { margin: 0, paddingInline: space.xl, fontSize: font.sizeTitle2, fontWeight: font.weightSemibold },
  hint: { margin: 0, paddingInline: space.xl, color: color.secondaryLabel },
  controls: { display: "flex", gap: space.md, paddingInline: space.xl, paddingBlockEnd: space.md },
  list: {
    paddingBlockStart: "14px",
    paddingBlockEnd: "10px",
    borderBlockWidth: "1px",
    borderBlockStyle: "solid",
    borderBlockColor: color.separator,
  },
  scroller: {
    blockSize: "640px",
    overflowY: "auto",
    overflowAnchor: "none",
    paddingBlockStart: "14px",
    paddingBlockEnd: "10px",
    borderBlockWidth: "1px",
    borderBlockStyle: "solid",
    borderBlockColor: color.separator,
  },
  probe: { position: "relative" },
  panels: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
    gap: space.lg,
  },
  panel: { minInlineSize: 0 },
  panelTitle: { margin: 0, paddingInline: space.xl, paddingBlockEnd: space.xs, color: color.secondaryLabel },
  badge: {
    position: "absolute",
    insetBlockStart: "2px",
    insetInlineStart: "2px",
    zIndex: 1,
    minInlineSize: "16px",
    paddingInline: "4px",
    boxSizing: "border-box",
    borderRadius: radius.pill,
    backgroundColor: color.orange,
    color: "#000000",
    fontSize: "10px",
    lineHeight: "14px",
    textAlign: "center",
    fontVariantNumeric: "tabular-nums",
    pointerEvents: "none",
    userSelect: "none",
  },
})

const root = document.getElementById("root")
if (root) render(() => <Lab />, root)
