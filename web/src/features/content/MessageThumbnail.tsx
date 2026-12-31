/**
 * A small picture of a message, beside its line in a quote, the reply banner
 * or the pinned bar (Mac `EmbeddedMessageView`): its photo, or its video's
 * thumbnail under a play glyph. Nothing for any other message.
 */

import type { MessageRow } from "@inline/core-protocol"
import { type Box, messagePreviewPhoto, strippedJpeg } from "@inline/chat-ui"
import { createDerivedModel } from "@inline/reactive/solid"
import { createMemo, Show, untrack } from "solid-js"
import type { ContentEnv } from "./env"
import { PhotoBox, PlayBadge } from "./MediaViews"
import { RowContent } from "./row-content"

const box: Box = { width: 26, height: 26 }

export function MessageThumbnail(props: { message: MessageRow; env: ContentEnv }) {
  const photo = createMemo(() => messagePreviewPhoto(props.message))
  const id = createMemo(() => props.message.id)
  const ctx = createDerivedModel(() => {
    const { env } = props
    const rowId = id()
    return untrack(() => new RowContent(env, rowId, "incoming", () => props.message))
  })
  const isVideo = () => props.message.media?.kind === "video"
  return (
    <Show when={photo()}>
      {(photo) => (
        <PhotoBox
          ctx={ctx()}
          mediaKey={`preview:${photo().id}`}
          photo={photo()}
          preview={strippedJpeg(photo().stripped)}
          box={box}
          sizing="fixed"
          radius="small"
          owner={ctx().mediaOwner(props.message)}
          thumbnail={isVideo()}
        >
          <Show when={isVideo()}>
            <PlayBadge place="thumbnail" />
          </Show>
        </PhotoBox>
      )}
    </Show>
  )
}
