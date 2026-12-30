/** A space's picture and the name beside it, wherever a space is shown. */

import type { SpaceRow } from "@inline/core-protocol"
import { avatarLetter } from "@inline/ui"
import { shownPhoto, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"

/** A space's name without the emoji it starts with, which its picture shows (Mac `Space.displayName`). */
export const spaceTitle = (name: string): string =>
  name
    .trim()
    .replace(/^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}]*\s*/u, "") || "Untitled Space"

/** Mac `SpaceAvatar`: the space's photo, or its first letter or emoji, in a square a third round. */
export function SpacePicture(props: { space: Pick<SpaceRow, "name" | "photoUrl"> | undefined; size: number }) {
  const { photo, missing } = shownPhoto(() => props.space?.photoUrl)
  return (
    <span aria-hidden="true" {...sx(styles.picture, dynamic.box(props.size))}>
      <Show when={photo()} fallback={avatarLetter(props.space?.name ?? "")}>
        {(src) => <img src={src()} alt="" draggable="false" decoding="async" onError={() => missing(src())} {...stylex.attrs(styles.photo)} />}
      </Show>
    </span>
  )
}

const styles = stylex.create({
  picture: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    overflow: "hidden",
    backgroundColor: color.spaceIcon,
    color: color.secondaryLabel,
    fontWeight: font.weightSemibold,
  },
  photo: { display: "block", inlineSize: "100%", blockSize: "100%", objectFit: "cover" },
})

const dynamic = stylex.create({
  box: (size: number) => ({
    inlineSize: size,
    blockSize: size,
    borderRadius: size / 3,
    fontSize: Math.round(size * 0.55),
    lineHeight: `${size}px`,
  }),
})
