/** A thread's picture, where a person would have a photo or a letter. */

import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { firstCharacter } from "../avatar/avatar"
import { color } from "../tokens/color.stylex"
import { radius } from "../tokens/radius.stylex"
import { ReplyThreadIcon, ThreadIcon } from "./icons"
import { sx } from "./styles"

/**
 * The thread's emoji, else a quiet bubble (an arrow for a thread that answers
 * a message), on a faint circle. `bare` leaves the circle out, for the small
 * icons of a list. Never a colored circle with a letter: that is a person.
 *
 * Shares of the box from the Apple apps (`ThreadIconView`), as wide as they
 * come out there.
 */
export function ThreadAvatar(props: { size: number; emoji?: string; reply?: boolean; bare?: boolean }) {
  const share = () => (props.bare ? shares.bare : props.size >= 72 ? shares.large : shares.regular)
  const symbol = () => props.size * share().symbol
  return (
    <span aria-hidden="true" {...sx(styles.box, !props.bare && styles.circle, dynamic.box(props.size))}>
      <Show
        when={props.emoji}
        fallback={
          <Show when={props.reply} fallback={<ThreadIcon size={symbol()} />}>
            <ReplyThreadIcon size={symbol()} />
          </Show>
        }
      >
        {(emoji) => <span {...sx(styles.emoji, dynamic.emoji((props.size * share().emoji) / EMOJI_SIZE))}>{firstCharacter(emoji())}</span>}
      </Show>
    </span>
  )
}

const shares = {
  bare: { emoji: 0.875, symbol: 0.67 },
  regular: { emoji: 0.69, symbol: 0.54 },
  large: { emoji: 0.46, symbol: 0.46 },
}

/**
 * Emoji are laid out at this size and scaled down. Below about 24 px, Apple's
 * emoji are drawn larger than their font size, which Chrome applies to their
 * spacing but not to the picture on a Retina screen: a small emoji comes out
 * too small and left of the center.
 */
const EMOJI_SIZE = 32

const styles = stylex.create({
  box: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    boxSizing: "border-box",
    overflow: "hidden",
    borderRadius: radius.pill,
    color: color.secondaryLabel,
    userSelect: "none",
  },
  circle: { backgroundColor: color.threadIcon },
  // Opaque: an emoji takes the transparency of the text color.
  emoji: { flexShrink: 0, fontSize: "32px", lineHeight: 1, color: "CanvasText" },
})

const dynamic = stylex.create({
  box: (size: number) => ({ inlineSize: size, blockSize: size }),
  emoji: (scale: number) => ({ transform: `scale(${scale})` }),
})
