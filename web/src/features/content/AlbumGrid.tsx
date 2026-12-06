/**
 * An album's grid (Mac `MessageAlbumGridView`): one tile per photo or video
 * sent together, placed by `albumMosaic` (Telegram's arrangement). Each tile
 * is its message's own media view (`VisualMedia` with the message's own row
 * content), so loading, opening in the viewer and upload progress work per
 * item; the grid rounds only its outer corners.
 *
 * The grid is at most `mediaMetrics.maxSide` wide and keeps its shape in a
 * narrower column: tiles are placed in percentages of the grid.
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

export function AlbumGrid(props: { rows: readonly MessageRow[]; env: ContentEnv }) {
  const media = createMemo(() => props.rows.filter(isAlbumMedia))
  const files = createMemo(() => props.rows.filter((row) => !isAlbumMedia(row)))
  const mosaic = createMemo(() => albumGridMosaic(media()))
  return (
    <div role="group" aria-label={`Album, ${props.rows.length} items`} {...stylex.attrs(styles.album)}>
      <Show when={mosaic().tiles.length > 0}>
        <Mosaic rows={media()} mosaic={mosaic()} env={props.env} />
      </Show>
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

function Mosaic(props: { rows: readonly MessageRow[]; mosaic: ReturnType<typeof albumGridMosaic>; env: ContentEnv }) {
  return (
    <div {...sx(styles.grid, dynamic.size(props.mosaic.width, props.mosaic.height))}>
      <For each={props.rows} keyed={(row) => row.id}>
        {(row, index) => (
          <Show when={props.mosaic.tiles[index()]}>
            {(tile) => (
              <div
                {...sx(
                  styles.tile,
                  dynamic.place(
                    tile().x / props.mosaic.width,
                    tile().y / props.mosaic.height,
                    tile().width / props.mosaic.width,
                    tile().height / props.mosaic.height,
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
  album: { display: "flex", flexDirection: "column", gap: "6px", maxInlineSize: "100%" },
  grid: {
    position: "relative",
    maxInlineSize: "100%",
    overflow: "hidden",
    // `mediaMetrics.cornerRadius` (StyleX needs the literal here).
    borderRadius: "13px",
    isolation: "isolate",
  },
  tile: { position: "absolute", overflow: "hidden" },
})

const dynamic = stylex.create({
  size: (width: number, height: number) => ({ inlineSize: `${width}px`, aspectRatio: `${width} / ${height}` }),
  place: (left: number, top: number, width: number, height: number) => ({
    insetInlineStart: `${left * 100}%`,
    insetBlockStart: `${top * 100}%`,
    inlineSize: `${width * 100}%`,
    blockSize: `${height * 100}%`,
  }),
})
