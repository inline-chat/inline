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

import { albumGridMosaic, mediaModel } from "@inline/chat-ui"
import type { MessageRow } from "@inline/core-protocol"
import { useModel } from "@inline/reactive/react"
import * as stylex from "@stylexjs/stylex"
import { memo } from "react"
import type { ContentEnv } from "./env"
import { VisualMedia } from "./MediaViews"
import { RowContent } from "./row-content"

export const AlbumGrid = memo(function AlbumGrid(props: { rows: readonly MessageRow[]; env: ContentEnv }) {
  const mosaic = albumGridMosaic(props.rows)
  if (mosaic.tiles.length === 0) return null
  return (
    <div role="group" aria-label={`Album, ${props.rows.length} items`} {...stylex.props(styles.grid, dynamic.size(mosaic.width, mosaic.height))}>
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
})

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
