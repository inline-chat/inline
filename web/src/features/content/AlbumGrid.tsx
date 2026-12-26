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
 */

import { albumGridMosaic, isAlbumMedia, mediaModel } from "@inline/chat-ui"
import type { MessageRow } from "@inline/core-protocol"
import { createDerivedModel } from "@inline/reactive/solid"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { createMemo, For, Show } from "solid-js"
import type { ContentEnv } from "./env"
import { DocumentRow, VisualMedia } from "./MediaViews"
import { RowContent } from "./row-content"

/** The album's photos and videos as one grid. */
export function AlbumGrid(props: { rows: readonly MessageRow[]; env: ContentEnv }) {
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

/** One item's media, filling its tile. */
function AlbumTile(props: { row: MessageRow; env: ContentEnv; width: number; height: number }) {
  const ctx = createItemContent(
    () => props.env,
    () => props.row,
  )
  const media = createMemo(() => {
    const media = mediaModel(props.row)
    return media && (media.kind === "photo" || media.kind === "video" || media.kind === "gif") ? media : undefined
  })
  return (
    <Show when={media()}>
      {(media) => (
        <Show when={ctx()} keyed>
          {(ctx) => (
            <VisualMedia
              media={{ ...media(), box: { width: props.width, height: props.height } }}
              ctx={ctx}
              owner={ctx.mediaOwner(props.row)}
              fill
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
})

const dynamic = stylex.create({
  /** As a photo's box in `MediaViews.tsx` (`dynamic.framed`). */
  size: (width: number, height: number) => ({
    gridTemplateColumns: `minmax(0, ${width}px)`,
    aspectRatio: `${width} / ${height}`,
  }),
  place: (left: number, top: number, width: number, height: number) => ({
    insetInlineStart: `${left * 100}%`,
    insetBlockStart: `${top * 100}%`,
    inlineSize: `${width * 100}%`,
    blockSize: `${height * 100}%`,
  }),
})
