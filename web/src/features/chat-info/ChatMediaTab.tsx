/**
 * One shared-media tab: a grid of square cells for photos and videos (the
 * Mac's, `media-grid.ts`), a card of rows for files, voice and links, and
 * the footer (loading, Load More, failed with Retry, empty).
 * Cells reserve their square before anything loads, so nothing shifts.
 * Each cell and row reads only its own item.
 */

import type { RowKey } from "@inline/core-protocol"
import { attach } from "@inline/reactive/solid"
import { Button, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { createMemo, For, Match, Show, Switch } from "solid-js"
// The file itself, not the content index: chat info does not load the content views.
import { downloadSizeText } from "../content/transfer"
import type { ChatInfoModel } from "./chat-info-model"
import { rows } from "./rows"
import type { ChatMediaItem, ChatMediaModel, ChatMediaTabId } from "./chat-media-model"

/** The box a cell asks a photo variant for. */
const CELL_BOX = { width: 160, height: 160 }

type ItemOf<K extends ChatMediaItem["kind"]> = Extract<ChatMediaItem, { readonly kind: K }>

const ofKind = <K extends ChatMediaItem["kind"]>(item: ChatMediaItem | undefined, kind: K): ItemOf<K> | undefined =>
  item?.kind === kind ? (item as ItemOf<K>) : undefined

export function ChatMediaTab(props: { model: ChatInfoModel; tab: ChatMediaTabId }) {
  // One panel per tab (the kit's Tabs renders each tab's own): `tab` is fixed for its life.
  const media = props.model.mediaTab(props.tab)
  const ids = () => media.ids.get()
  return (
    <div {...stylex.attrs(styles.panel)}>
      <Show
        when={props.tab === "media"}
        fallback={
          <Show when={ids().length > 0}>
            <div {...stylex.attrs(rows.card)}>
              <ul aria-label={tabLabels[props.tab]} {...stylex.attrs(rows.cardList, styles.rows)}>
                <For each={ids()}>{(key) => <MediaRow model={props.model} media={media} id={key} />}</For>
              </ul>
            </div>
          </Show>
        }
      >
        <MediaGrid model={props.model} media={media} ids={ids()} />
      </Show>
      <span ref={attach(media.sentinel)} aria-hidden="true" {...stylex.attrs(styles.sentinel)} />
      <Footer media={media} />
    </div>
  )
}

const tabLabels: Record<ChatMediaTabId, string> = { media: "Photos and videos", files: "Files", voice: "Voice memos", links: "Links" }

function MediaGrid(props: { model: ChatInfoModel; media: ChatMediaModel; ids: readonly RowKey[] }) {
  return (
    <Show when={props.ids.length > 0}>
      <div ref={attach(props.model.mediaVisibility)}>
        <ul ref={attach(props.model.mediaGrid.root)} aria-label="Photos and videos" {...stylex.attrs(styles.grid)}>
          {/* By position: a cell's index (its tab stop, its part in the grid) stays; the item at it may change. */}
          <For each={props.ids} keyed={false}>
            {(key, index) => <MediaCell model={props.model} media={props.media} id={key()} index={index} />}
          </For>
        </ul>
      </div>
    </Show>
  )
}

function MediaCell(props: { model: ChatInfoModel; media: ChatMediaModel; id: RowKey; index: number }) {
  const item = () => props.media.item(props.id).get()
  const mediaItem = () => ofKind(item(), "media")
  // Asked once per item change, not per read.
  const source = createMemo(() => {
    const current = mediaItem()
    const sources = props.model.media?.sources
    if (!current?.photo || !sources) return undefined
    return sources.photo(current.photo, CELL_BOX, current.owner, current.video !== undefined)
  })
  const corners = () => props.model.mediaGrid.corners(props.index)
  return (
    <li {...stylex.attrs(styles.cellItem)}>
      <button
        ref={attach(props.model.mediaGrid.cell(props.index))}
        type="button"
        tabindex={props.model.mediaGrid.isTabStop(props.index).get() ? 0 : -1}
        aria-label={mediaItem()?.label ?? "Media"}
        onClick={() => props.model.mediaGrid.open(props.index)}
        {...sx(
          styles.cell,
          corners().topStart && styles.topStart,
          corners().topEnd && styles.topEnd,
          corners().bottomStart && styles.bottomStart,
          corners().bottomEnd && styles.bottomEnd,
          styles.focusRing,
          styles.cellRing,
        )}
      >
        <Show when={source()} keyed>
          {(current) => <Thumbnail source={current} />}
        </Show>
        <Show when={mediaItem()?.durationText}>
          {(duration) => <span {...stylex.attrs(styles.duration)}>{duration()}</span>}
        </Show>
      </button>
    </li>
  )
}

type Source = NonNullable<ReturnType<NonNullable<ChatInfoModel["media"]>["sources"]["photo"]>>

function Thumbnail(props: { source: Source }) {
  // Keyed by its source above: `source` is fixed for its life.
  const ready = () => {
    const state = props.source.state.get()
    return state.status === "ready" ? state : undefined
  }
  return (
    <span ref={attach(props.source.part)} {...stylex.attrs(styles.thumbnailBox)}>
      <Show when={ready()}>
        {(state) => <img src={state().url} alt="" draggable={false} decoding="async" {...stylex.attrs(styles.thumbnail)} />}
      </Show>
    </span>
  )
}

function MediaRow(props: { model: ChatInfoModel; media: ChatMediaModel; id: RowKey }) {
  const item = () => props.media.item(props.id).get()
  const handlers = () => props.model.media
  const progress = (file: ItemOf<"file">) => handlers()?.downloads?.progress(file.rowId)
  return (
    <Switch>
      <Match when={ofKind(item(), "file")}>
        {(file) => (
          <li {...stylex.attrs(styles.row, rows.line)}>
            <span aria-hidden="true" {...stylex.attrs(styles.badge)}>
              {file().typeText}
            </span>
            <span {...stylex.attrs(styles.rowText)}>
              <span dir="auto" {...stylex.attrs(styles.rowTitle)}>
                {file().fileName}
              </span>
              <span {...stylex.attrs(styles.rowSubtitle)}>
                {downloadSizeText(file().sizeText, progress(file()))} · {file().dateText}
              </span>
            </span>
            <Show when={handlers()?.downloads}>
              {(downloads) => (
                <Button
                  size="small"
                  aria-label={`${progress(file()) ? "Cancel download of" : "Download"} ${file().fileName}`}
                  onClick={() => {
                    if (progress(file())) downloads().cancel(file().rowId)
                    else downloads().start(file().rowId, file().media)
                  }}
                >
                  {progress(file()) ? "Cancel" : "Download"}
                </Button>
              )}
            </Show>
          </li>
        )}
      </Match>
      <Match when={ofKind(item(), "voice")}>
        {(voice) => (
          <li {...stylex.attrs(styles.row, rows.line)}>
            <span aria-hidden="true" {...stylex.attrs(styles.badge)}>
              ♪
            </span>
            <span {...stylex.attrs(styles.rowText)}>
              <span {...stylex.attrs(styles.rowTitle)}>Voice memo</span>
              <span dir="auto" {...stylex.attrs(styles.rowSubtitle)}>
                {voice().senderName} · {voice().dateText}
              </span>
            </span>
            <span {...stylex.attrs(styles.rowMeta)}>{voice().durationText}</span>
          </li>
        )}
      </Match>
      <Match when={ofKind(item(), "link")}>
        {(link) => (
          <li {...stylex.attrs(styles.row, rows.line)}>
            <span aria-hidden="true" {...stylex.attrs(styles.badge)}>
              ↗
            </span>
            <span {...stylex.attrs(styles.rowText)}>
              <Show
                when={link().url}
                fallback={
                  <span dir="auto" {...stylex.attrs(styles.rowTitle)}>
                    {link().title}
                  </span>
                }
              >
                {(url) => (
                  <a
                    href={url()}
                    target="_blank"
                    rel="noopener noreferrer"
                    dir="auto"
                    onClick={(event) => {
                      const open = handlers()?.onOpenLink
                      if (!open) return
                      event.preventDefault()
                      open(url())
                    }}
                    {...stylex.attrs(styles.rowTitle, styles.link, styles.focusRing)}
                  >
                    {link().title}
                  </a>
                )}
              </Show>
              <Show when={link().subtitle}>
                <span dir="auto" {...stylex.attrs(styles.rowSubtitle)}>
                  {link().subtitle}
                </span>
              </Show>
            </span>
          </li>
        )}
      </Match>
    </Switch>
  )
}

/** The tab's footer. The status line is one element across its states, so the live region exists before it speaks. */
function Footer(props: { media: ChatMediaModel }) {
  const footer = () => props.media.footer.get()
  const statusText = () => {
    const current = footer()
    if (current.kind === "loading") return current.empty ? "Loading history…" : "Loading…"
    if (current.kind === "empty") return current.text
    return ""
  }
  return (
    <Switch fallback={<p role="status" {...stylex.attrs(styles.footer)}>{statusText()}</p>}>
      <Match when={footer().kind === "more"}>
        <div {...stylex.attrs(styles.footer)}>
          <Button size="small" onClick={() => props.media.loadMore()}>
            Load More
          </Button>
        </div>
      </Match>
      <Match when={footer().kind === "failed"}>
        <div role="alert" {...stylex.attrs(styles.footer)}>
          <span>Couldn't load history.</span>
          <Button size="small" onClick={() => props.media.retry()}>
            Retry
          </Button>
        </div>
      </Match>
    </Switch>
  )
}

const styles = stylex.create({
  panel: { display: "flex", flexDirection: "column", gap: space.md, minInlineSize: 0 },
  grid: {
    display: "grid",
    // `columnsFor` in media-grid.ts (StyleX needs literals here): 128 px at least, and three across at any width.
    gridTemplateColumns: "repeat(auto-fill, minmax(min(128px, calc((100% - 4px) / 3)), 1fr))",
    gap: "2px",
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  cellItem: { display: "block", minInlineSize: 0 },
  cell: {
    position: "relative",
    display: "block",
    inlineSize: "100%",
    // The square is reserved before anything loads: no layout shift.
    aspectRatio: "1",
    padding: 0,
    borderWidth: 0,
    borderRadius: 0,
    overflow: "hidden",
    backgroundColor: color.controlTrack,
    cursor: "pointer",
    contentVisibility: "auto",
    containIntrinsicSize: "auto 128px",
  },
  topStart: { borderStartStartRadius: "10px" },
  topEnd: { borderStartEndRadius: "10px" },
  bottomStart: { borderEndStartRadius: "10px" },
  bottomEnd: { borderEndEndRadius: "10px" },
  focusRing: {
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  // Over the cells beside it, which are drawn after it.
  cellRing: { zIndex: { default: "auto", ":focus-visible": 1 } },
  thumbnailBox: { position: "absolute", inset: 0, display: "block" },
  thumbnail: { display: "block", inlineSize: "100%", blockSize: "100%", objectFit: "cover" },
  duration: {
    position: "absolute",
    insetBlockEnd: space.xs,
    insetInlineEnd: space.xs,
    paddingInline: space.xs,
    borderRadius: radius.menuItem,
    backgroundColor: "rgb(0 0 0 / 0.55)",
    color: "white",
    fontSize: font.sizeFootnote,
    fontVariantNumeric: "tabular-nums",
  },
  rows: { marginInline: 0, marginBlockEnd: 0, padding: 0, listStyle: "none" },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.lg,
    minBlockSize: "48px",
    paddingInline: space.lg,
    paddingBlock: space.sm,
    contentVisibility: "auto",
    containIntrinsicSize: "auto 48px",
  },
  badge: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "36px",
    blockSize: "36px",
    borderRadius: radius.control,
    backgroundColor: color.controlTrack,
    color: color.secondaryLabel,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightSemibold,
  },
  rowText: { display: "flex", flexDirection: "column", minInlineSize: 0, flexGrow: 1 },
  rowTitle: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minInlineSize: 0 },
  rowSubtitle: { color: color.secondaryLabel, fontSize: font.sizeCallout, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  rowMeta: { color: color.secondaryLabel, fontSize: font.sizeCallout, fontVariantNumeric: "tabular-nums", flexShrink: 0 },
  link: { color: color.label, textDecoration: { default: "none", ":hover": "underline" } },
  sentinel: { display: "block", blockSize: "1px" },
  footer: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.md,
    margin: 0,
    minBlockSize: "2.5em",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
  },
})
