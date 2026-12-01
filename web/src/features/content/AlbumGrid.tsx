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
import { useModel } from "@inline/reactive/react"
import * as stylex from "@stylexjs/stylex"
import { memo } from "react"
import type { ContentEnv } from "./env"
import { DocumentRow, VisualMedia } from "./MediaViews"
import { RowContent } from "./row-content"

export const AlbumGrid = memo(function AlbumGrid(props: { rows: readonly MessageRow[]; env: ContentEnv }) {
  const media = props.rows.filter(isAlbumMedia)
  const files = props.rows.filter((row) => !isAlbumMedia(row))
  const mosaic = albumGridMosaic(media)
  return (
    <div role="group" aria-label={`Album, ${props.rows.length} items`} {...stylex.props(styles.album)}>
      {mosaic.tiles.length > 0 ? <Mosaic rows={media} mosaic={mosaic} env={props.env} /> : null}
      {files.map((row) => (
        <AlbumFile key={row.id} row={row} env={props.env} />
      ))}
    </div>
  )
})

/** A file of the album, as its own message's document row (download, upload progress). */
const AlbumFile = memo(function AlbumFile(props: { row: MessageRow; env: ContentEnv }) {
  const { row, env } = props
  const tone = row.out ? "outgoing" : "incoming"
  const ctx = useModel(() => new RowContent(env, row.id, tone), [env, row.id, tone])
  const model = mediaModel(row)
  if (!model || model.kind !== "document" || !row.media) return null
  return <DocumentRow model={model} raw={row.media} ctx={ctx} owner={ctx.mediaOwner(row)} />
})

function Mosaic(props: { rows: readonly MessageRow[]; mosaic: ReturnType<typeof albumGridMosaic>; env: ContentEnv }) {
  const { mosaic } = props
  return (
    <div {...stylex.props(styles.grid, dynamic.size(mosaic.width, mosaic.height))}>
      {props.rows.map((row, index) => {
        const tile = mosaic.tiles[index]!
        return (
          <div
            key={row.id}
            {...stylex.props(
              styles.tile,
              dynamic.place(tile.x / mosaic.width, tile.y / mosaic.height, tile.width / mosaic.width, tile.height / mosaic.height),
            )}
          >
            <AlbumTile row={row} env={props.env} width={tile.width} height={tile.height} />
          </div>
        )
      })}
    </div>
  )
}

/** One item's media, filling its tile. */
const AlbumTile = memo(function AlbumTile(props: { row: MessageRow; env: ContentEnv; width: number; height: number }) {
  const { row, env } = props
  const tone = row.out ? "outgoing" : "incoming"
  const ctx = useModel(() => new RowContent(env, row.id, tone), [env, row.id, tone])
  const media = mediaModel(row)
  if (!media || (media.kind !== "photo" && media.kind !== "video" && media.kind !== "gif")) return null
  return (
    <VisualMedia media={{ ...media, box: { width: props.width, height: props.height } }} ctx={ctx} owner={ctx.mediaOwner(row)} fill />
  )
})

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
