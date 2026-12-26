/** The photo inside an avatar's box, in its own shape. */

import * as stylex from "@stylexjs/stylex"
import { createSignal } from "solid-js"
import { detectTransparency, isKnownTransparent } from "../avatar/photo-shape"
import { color } from "../tokens/color.stylex"
import { radius } from "../tokens/radius.stylex"
import { sx } from "./styles"

/**
 * The photo to draw, or undefined when there is none that can be shown: no address, or it failed
 * (no network and never cached, or gone). Hand `missing` to the photo, and draw the letter without one.
 */
export const shownPhoto = (src: () => string | undefined) => {
  const [failed, missing] = createSignal<string | undefined>(undefined)
  return { photo: () => (src() && src() !== failed() ? src() : undefined), missing }
}

/**
 * Fills its box with a person's photo: cropped to a circle, or whole with
 * nothing behind it when the photo is transparent. `transparent` is what the
 * server says; without it the photo's pixels are read once it loads (see
 * `photo-shape.ts`). The box must not clip or color itself.
 * `onMissing` says the photo cannot be shown at all (`shownPhoto`).
 */
export function AvatarPhoto(props: { src: string; transparent?: boolean; loading?: "lazy"; onMissing: (src: string) => void }) {
  const [detected, setDetected] = createSignal<string | undefined>(undefined)
  const [unreadable, setUnreadable] = createSignal<string | undefined>(undefined)
  const isTransparent = () => props.transparent ?? (detected() === props.src || isKnownTransparent(props.src))
  return (
    <span {...sx(styles.photo, isTransparent() ? styles.unclipped : styles.circle)}>
      <img
        src={props.src}
        // Reading the photo's transparency needs CORS, so it is asked for only when the server
        // didn't say; a server without it still shows the photo.
        crossorigin={props.transparent === undefined && unreadable() !== props.src ? "anonymous" : undefined}
        alt=""
        draggable="false"
        loading={props.loading}
        decoding="async"
        onLoad={(event) => {
          if (props.transparent !== undefined) return
          const src = props.src
          void detectTransparency(event.currentTarget, src).then((found) => {
            if (found) setDetected(src)
          })
        }}
        onError={() => {
          if (props.transparent === undefined && unreadable() !== props.src) setUnreadable(props.src)
          else props.onMissing(props.src)
        }}
        {...sx(styles.image, isTransparent() && styles.whole)}
      />
    </span>
  )
}

const styles = stylex.create({
  photo: { display: "block", width: "100%", height: "100%" },
  circle: { overflow: "hidden", borderRadius: radius.pill, backgroundColor: color.controlTrack },
  unclipped: { overflow: "visible" },
  image: { display: "block", width: "100%", height: "100%", objectFit: "cover" },
  whole: { objectFit: "contain" },
})
