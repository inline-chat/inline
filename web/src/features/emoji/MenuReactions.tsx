/** The quick reactions at the top of a message's menu, over a line. Behavior is in `menu-reactions.ts`. */

import { attach } from "@inline/reactive/solid"
import { sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { For } from "solid-js"
import type { MenuReactions } from "./menu-reactions"
import { MoreIcon, quickStyles } from "./ReactionPicker"

export function MenuReactionsRow<Id>(props: { reactions: MenuReactions<Id>; onPointerEnter?: () => void }) {
  return (
    <>
      <div
        ref={attach(props.reactions.row)}
        role="group"
        aria-label="Quick reactions"
        onPointerEnter={() => props.onPointerEnter?.()}
        {...stylex.attrs(styles.row)}
      >
        <div {...stylex.attrs(quickStyles.strip, styles.strip)}>
          <For each={props.reactions.items.get()} keyed={false}>
            {(item) => (
              <button
                type="button"
                role="menuitemcheckbox"
                tabindex={-1}
                aria-checked={item().mine ? "true" : "false"}
                aria-label={`React with ${item().emoji}`}
                onClick={() => props.reactions.choose(item().emoji)}
                {...sx(quickStyles.quick, quickStyles.focusRing, item().mine && quickStyles.quickMine)}
              >
                <span aria-hidden="true" {...stylex.attrs(quickStyles.emojiText)}>
                  {item().emoji}
                </span>
              </button>
            )}
          </For>
        </div>
        <button
          type="button"
          role="menuitem"
          tabindex={-1}
          aria-label="More reactions"
          aria-haspopup="dialog"
          onClick={() => props.reactions.more()}
          {...stylex.attrs(quickStyles.more, quickStyles.focusRing, styles.more)}
        >
          <MoreIcon />
        </button>
      </div>
      <div role="separator" {...stylex.attrs(styles.line)} />
    </>
  )
}

const styles = stylex.create({
  // As wide as the menu's items make it: the rest of the row is a scroll away, or behind "+".
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    inlineSize: 0,
    minInlineSize: "100%",
  },
  strip: { flexGrow: 1, paddingInlineStart: 0 },
  more: { marginInlineEnd: 0 },
  // The menu's own separator.
  line: { height: "1px", marginBlock: space.xs, marginInline: space.md, backgroundColor: color.separator },
})
