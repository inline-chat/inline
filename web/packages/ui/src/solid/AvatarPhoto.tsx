/** The photo inside an avatar's box, in its own shape. */

import * as stylex from "@stylexjs/stylex"
import { createSignal } from "solid-js"
import { detectCutout, isKnownCutout } from "../avatar/photo-shape"
import { color } from "../tokens/color.stylex"
import { radius } from "../tokens/radius.stylex"
import { sx } from "./styles"

/**
 * Fills its box with a person's photo: cropped to a circle, or whole with
 * nothing behind it when the photo is a cutout (see `photo-shape.ts`). The box
 * must not clip or color itself.
 */
export function AvatarPhoto(props: { src: string; loading?: "lazy" }) {
  const [cutout, setCutout] = createSignal<string | undefined>(undefined)
  const [unreadable, setUnreadable] = createSignal<string | undefined>(undefined)
  const isCutout = () => cutout() === props.src || isKnownCutout(props.src)
  return (
    <span {...sx(styles.photo, isCutout() ? styles.cutout : styles.circle)}>
      <img
        src={props.src}
        // Reading the photo's transparency needs CORS; a server without it still shows the photo.
        crossorigin={unreadable() === props.src ? undefined : "anonymous"}
        alt=""
        draggable="false"
        loading={props.loading}
        decoding="async"
        onLoad={(event) => {
          const src = props.src
          void detectCutout(event.currentTarget, src).then((found) => {
            if (found) setCutout(src)
          })
        }}
        onError={() => setUnreadable(props.src)}
        {...sx(styles.image, isCutout() && styles.whole)}
      />
    </span>
  )
}

const styles = stylex.create({
  photo: { display: "block", width: "100%", height: "100%" },
  circle: { overflow: "hidden", borderRadius: radius.pill, backgroundColor: color.controlTrack },
  cutout: { overflow: "visible" },
  image: { display: "block", width: "100%", height: "100%", objectFit: "cover" },
  whole: { objectFit: "contain" },
})
