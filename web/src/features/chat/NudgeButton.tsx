/**
 * The title strip's Nudge button (Mac `NudgeButton`): a click sends a Nudge;
 * holding it for a moment, or its menu, asks about an Urgent Nudge. In the
 * content chunk; the strip keeps its place.
 */

import { attach, createModel } from "@inline/reactive/solid"
import { signal } from "@inline/reactive"
import { LazyContextMenu } from "@inline/ui"
import { IconButton, LazyMenuContent } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import type { ChatMenus } from "./chat-menus"
import { NUDGE_HOLD } from "./nudge"

export function NudgeButton(props: { menus: ChatMenus }) {
  // The strip builds this anew with its menus: they are fixed for its life.
  const nudge = props.menus.nudge
  const menu = createModel(() => new LazyContextMenu({ label: "Nudge", items: () => props.menus.nudges() }))
  const hold = createModel(() => {
    const holding = signal(false)
    let timer: ReturnType<typeof setTimeout> | undefined
    let from = { x: 0, y: 0 }
    /** A press that asked is not a click any more. */
    let asked = false
    const end = () => {
      clearTimeout(timer)
      holding.set(false)
    }
    const watch = (element: HTMLElement) => {
      const down = (event: PointerEvent) => {
        if (event.button !== 0 || nudge.sending.peek()) return
        asked = false
        from = { x: event.clientX, y: event.clientY }
        holding.set(true)
        clearTimeout(timer)
        timer = setTimeout(() => {
          asked = true
          end()
          nudge.askUrgent()
        }, NUDGE_HOLD.ms)
      }
      const move = (event: PointerEvent) => {
        if (holding.peek() && Math.hypot(event.clientX - from.x, event.clientY - from.y) > NUDGE_HOLD.movement) end()
      }
      const view = element.ownerDocument.defaultView!
      element.addEventListener("pointerdown", down)
      view.addEventListener("pointermove", move)
      view.addEventListener("pointerup", end)
      view.addEventListener("pointercancel", end)
      return () => {
        end()
        element.removeEventListener("pointerdown", down)
        view.removeEventListener("pointermove", move)
        view.removeEventListener("pointerup", end)
        view.removeEventListener("pointercancel", end)
      }
    }
    return {
      holding,
      watch,
      end,
      click: (event: MouseEvent) => {
        // A key press has no hold before it.
        const held = asked && event.detail !== 0
        asked = false
        if (!held) nudge.send()
      },
      dispose: end,
    }
  })
  return (
    <span ref={attach(hold.watch)} {...stylex.attrs(styles.place)}>
      <IconButton
        label="Send Nudge"
        description="Hold for Urgent Nudge."
        icon={<WaveIcon />}
        size="small"
        aria-haspopup="menu"
        aria-disabled={nudge.sending.get() ? "true" : "false"}
        onClick={hold.click}
        onKeyDown={(event) => {
          // A held Return would click, and nudge, with every repeat.
          if (event.repeat && event.key === "Enter") event.preventDefault()
        }}
        onContextMenu={(event) => {
          event.preventDefault()
          hold.end()
          menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false, returnFocus: event.currentTarget })
        }}
      />
      <Show when={hold.holding.get()}>
        <svg width={26} height={26} viewBox="0 0 26 26" fill="none" aria-hidden="true" {...stylex.attrs(styles.ring)}>
          <circle cx={13} cy={13} r={12} pathLength={1} stroke="currentColor" stroke-width={2} stroke-linecap="round" {...stylex.attrs(styles.progress)} />
        </svg>
      </Show>
      <LazyMenuContent menu={menu} />
    </span>
  )
}

/** The Mac's `hand.wave`. */
function WaveIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.2} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <g transform="rotate(-18 8 8)">
        <path d="M5.6 9V4.2a.95.95 0 0 1 1.9 0v3.4M7.5 7.4V3.1a.95.95 0 0 1 1.9 0v4.3M9.4 7.6V3.9a.95.95 0 0 1 1.9 0V8.4M11.3 8.4V5.8a.95.95 0 0 1 1.9 0v4.1c0 2.8-1.8 4.7-4.3 4.7-1.9 0-3-.8-3.9-2.2L3.1 9.5a.95.95 0 0 1 1.6-1L5.6 9.9" />
      </g>
      <path d="M2.1 5.9A6 6 0 0 1 3.6 3M12.6 14.5a6 6 0 0 0 2.2-2.4" />
    </svg>
  )
}

const fill = stylex.keyframes({ from: { strokeDashoffset: 1 }, to: { strokeDashoffset: 0 } })

const styles = stylex.create({
  place: { position: "relative", display: "flex" },
  ring: {
    position: "absolute",
    insetBlockStart: "50%",
    insetInlineStart: "50%",
    marginBlockStart: "-13px",
    marginInlineStart: "-13px",
    color: color.destructive,
    pointerEvents: "none",
    transform: "rotate(-90deg)",
  },
  progress: {
    strokeDasharray: 1,
    animationName: fill,
    // `NUDGE_HOLD.ms`: a style cannot read it from a plain file.
    animationDuration: "1.2s",
    animationTimingFunction: "linear",
    animationFillMode: "both",
  },
})
