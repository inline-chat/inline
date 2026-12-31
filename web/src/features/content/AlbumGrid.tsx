/**
 * What was sent together: an album's grid (Mac `MessageAlbumGridView`) and
 * its files, each for its own slot of the row.
 *
 * The grid has one tile per photo or video, placed by `albumMosaic`
 * (Telegram's arrangement). Each tile is its message's own media view
 * (`VisualMedia` with the message's own row content), so loading, opening in
 * the viewer and upload progress work per item. The grid fills the place the
 * row gives it at the bubble's edges, with the row's corners; it asks for
 * `mediaMetrics.maxSide` and keeps its shape in a narrower column, as tiles
 * are placed in percentages of it.
 *
 * In the minimal message style each picture stands alone (`albumIslands`):
 * all as tall, in lines like words.
 */

import { albumGridMosaic, albumIslands, isAlbumMedia, mediaModel } from "@inline/chat-ui"
import type { MessageRow } from "@inline/core-protocol"
import { createDerivedModel } from "@inline/reactive/solid"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { createMemo, For, Show } from "solid-js"
import { minimal } from "../message/minimal.stylex"
import type { ContentEnv } from "./env"
import { DocumentRow, VisualMedia } from "./MediaViews"
import { RowContent } from "./row-content"

/** The album's photos and videos, in either message style. */
export function AlbumGrid(props: { rows: readonly MessageRow[]; env: ContentEnv }) {
  return (
    <Show when={props.env.layout.minimal} fallback={<BubbleGrid rows={props.rows} env={props.env} />}>
      {(minimal) => <Islands rows={props.rows} env={props.env} textWidth={minimal().textWidth} />}
    </Show>
  )
}

/** Each alone, where there is more than one: a lone photo over its album's files is drawn as any photo. */
function Islands(props: { rows: readonly MessageRow[]; env: ContentEnv; textWidth: number }) {
  const media = createMemo(() => props.rows.filter(isAlbumMedia))
  const islands = createMemo(() => albumIslands(media(), props.textWidth))
  const alone = () => media().length === 1
  const ratio = (index: number) => islands().ratios[index] ?? 1
  return (
    <div
      role="group"
      aria-label={`Album, ${media().length} items`}
      {...sx(!alone() && styles.islands, !alone() && dynamic.islandHeights(`${islands().wide}px`, `${islands().narrow}px`))}
    >
      <For each={media()} keyed={(row) => row.id}>
        {(row, index) => (
          <div {...sx(!alone() && styles.island, !alone() && dynamic.island(ratio(index())))}>
            <AlbumTile
              row={row()}
              env={props.env}
              {...(alone() ? {} : { width: Math.round(islands().wide * ratio(index())), height: Math.round(islands().wide) })}
            />
          </div>
        )}
      </For>
    </div>
  )
}

/** One grid. */
function BubbleGrid(props: { rows: readonly MessageRow[]; env: ContentEnv }) {
  const media = createMemo(() => props.rows.filter(isAlbumMedia))
  const mosaic = createMemo(() => albumGridMosaic(media()))
  return (
    <div role="group" aria-label={`Album, ${media().length} items`} {...sx(styles.grid, dynamic.size(mosaic().width, mosaic().height))}>
      <For each={media()} keyed={(row) => row.id}>
        {(row, index) => (
          <Show when={mosaic().tiles[index()]}>
            {(tile) => (
              <div
                {...sx(
                  styles.tile,
                  dynamic.place(
                    tile().x / mosaic().width,
                    tile().y / mosaic().height,
                    tile().width / mosaic().width,
                    tile().height / mosaic().height,
                  ),
                )}
              >
                <AlbumTile row={row()} env={props.env} width={tile().width} height={tile().height} />
              </div>
            )}
          </Show>
        )}
      </For>
    </div>
  )
}

/** The album's files, one under the other. */
export function AlbumFiles(props: { rows: readonly MessageRow[]; env: ContentEnv }) {
  const files = createMemo(() => props.rows.filter((row) => !isAlbumMedia(row)))
  return (
    <div role="group" aria-label={`${files().length} files`} {...stylex.attrs(styles.files)}>
      <For each={files()} keyed={(row) => row.id}>
        {(row) => <AlbumFile row={row()} env={props.env} />}
      </For>
    </div>
  )
}

/**
 * The row content of one item: a new one when the environment, the row ID or
 * the tone changes, as in `MessageContent`.
 */
function createItemContent(env: () => ContentEnv, row: () => MessageRow) {
  const id = createMemo(() => row().id)
  const tone = createMemo(() => (row().out ? "outgoing" : "incoming"))
  return createDerivedModel(() => new RowContent(env(), id(), tone()))
}

/** A file of the album, as its own message's document row (download, upload progress). */
function AlbumFile(props: { row: MessageRow; env: ContentEnv }) {
  const ctx = createItemContent(
    () => props.env,
    () => props.row,
  )
  const model = createMemo(() => {
    const model = mediaModel(props.row)
    return model?.kind === "document" ? model : undefined
  })
  return (
    <Show when={props.row.media ? model() : undefined}>
      {(model) => (
        <Show when={ctx()} keyed>
          {(ctx) => <DocumentRow model={model()} raw={props.row.media!} ctx={ctx} owner={ctx.mediaOwner(props.row)} />}
        </Show>
      )}
    </Show>
  )
}

/** One item's media, filling its tile, or in its own size without one. */
function AlbumTile(props: { row: MessageRow; env: ContentEnv; width?: number; height?: number }) {
  const ctx = createItemContent(
    () => props.env,
    () => props.row,
  )
  const media = createMemo(() => {
    const media = mediaModel(props.row, props.env.layout.minimal ? { minimal: true } : undefined)
    return media && (media.kind === "photo" || media.kind === "video" || media.kind === "gif") ? media : undefined
  })
  return (
    <Show when={media()}>
      {(media) => (
        <Show when={ctx()} keyed>
          {(ctx) => (
            <VisualMedia
              media={props.width !== undefined && props.height !== undefined ? { ...media(), box: { width: props.width, height: props.height } } : media()}
              ctx={ctx}
              owner={ctx.mediaOwner(props.row)}
              fill={props.width !== undefined}
            />
          )}
        </Show>
      )}
    </Show>
  )
}

const styles = stylex.create({
  files: { display: "flex", flexDirection: "column", gap: "6px", maxInlineSize: "100%" },
  grid: {
    position: "relative",
    display: "grid",
    inlineSize: "100%",
    overflow: "hidden",
    borderRadius: "inherit",
    isolation: "isolate",
  },
  tile: { position: "absolute", overflow: "hidden" },
  islands: { display: "flex", flexWrap: "wrap", gap: minimal.islandGap },
  island: { flexShrink: 0, maxInlineSize: "100%", overflow: "hidden", borderRadius: minimal.islandRadius, isolation: "isolate" },
})

const dynamic = stylex.create({
  /** As a photo's box in `MediaViews.tsx` (`dynamic.framed`). */
  size: (width: number, height: number) => ({
    gridTemplateColumns: `minmax(0, ${width}px)`,
    aspectRatio: `${width} / ${height}`,
  }),
  /** The height of all of them: the list says how wide it is, so nothing is measured. */
  islandHeights: (wide: string, narrow: string) => ({ "--island-height": { default: narrow, "@container (min-width: 600px)": wide } }),
  // `ISLAND_WIDTHS`.
  island: (ratio: number) => ({
    blockSize: "var(--island-height)",
    inlineSize: `calc(var(--island-height) * ${Math.min(Math.max(ratio, 0.6), 1.8)})`,
  }),
  place: (left: number, top: number, width: number, height: number) => ({
    insetInlineStart: `${left * 100}%`,
    insetBlockStart: `${top * 100}%`,
    inlineSize: `${width * 100}%`,
    blockSize: `${height * 100}%`,
  }),
})
