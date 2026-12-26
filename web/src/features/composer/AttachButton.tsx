/**
 * The composer's other attachment views: the "Attach files" button and the
 * drop overlay a chat pane mounts. They render `ComposerAttachments` and
 * `DropTarget` (framework-free); nothing here holds state that matters.
 */

import { attach } from "@inline/reactive/solid"
import { IconButton } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import type { ComposerAttachments } from "./attachments"
import type { DropTarget } from "./drop-target"
import { AttachIcon } from "./icons"

/**
 * "Attach files": opens the system file picker. Enabled while editing a
 * message, as on the Mac (its menu button is enabled while `canMutateDraft`):
 * the files wait in the strip and go with the next message; Save sends only
 * the edit.
 */
export function AttachButton(props: { attachments: ComposerAttachments; style?: stylex.StyleXStyles }) {
  let input: HTMLInputElement | undefined
  return (
    <>
      <IconButton
        label="Attach files"
        icon={<AttachIcon />}
        onClick={() => input?.click()}
        style={props.style}
      />
      <input
        ref={(element) => (input = element)}
        type="file"
        multiple
        hidden
        tabindex={-1}
        aria-hidden="true"
        // A file choice is a commit: the native change event.
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ""
          if (files.length > 0) props.attachments.add(files)
        }}
      />
    </>
  )
}

/**
 * The drop target over a chat pane while files are dragged over it. Mount it
 * inside the element handed to `DropTarget.attach`; it covers its nearest
 * positioned ancestor and lets every pointer event through.
 */
export function DropOverlay(props: { target: DropTarget; label?: string }) {
  return (
    <Show when={props.target.active.get()}>
      <div aria-hidden="true" {...stylex.attrs(styles.overlay)}>
        <div {...stylex.attrs(styles.overlayFrame)}>
          <span {...stylex.attrs(styles.overlayIcon)}>
            <AttachIcon size={22} />
          </span>
          <span {...stylex.attrs(styles.overlayText)}>{props.label ?? "Drop files to attach them"}</span>
        </div>
      </div>
    </Show>
  )
}

/** Hands the chat pane's root to a drop target: `ref={useDropTarget(target)}`. Call it in JSX or a component body. */
export const useDropTarget = (target: DropTarget) => attach(target)

const styles = stylex.create({
  overlay: {
    position: "absolute",
    inset: 0,
    zIndex: 1,
    display: "flex",
    padding: space.md,
    boxSizing: "border-box",
    backgroundColor: `color-mix(in srgb, ${color.windowBackground} 70%, transparent)`,
    pointerEvents: "none",
  },
  overlayFrame: {
    flexGrow: 1,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    borderWidth: "2px",
    borderStyle: "dashed",
    borderColor: color.accent,
    borderRadius: radius.content,
    color: color.accent,
  },
  overlayIcon: { display: "inline-flex" },
  overlayText: { fontSize: font.sizeTitle3, fontWeight: font.weightSemibold },
})
