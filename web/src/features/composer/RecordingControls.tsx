/**
 * The end of the composer's field while a voice message is recorded. Loaded
 * with the recorder (`features/chat/voice-chunk.ts`), before it starts.
 */

import { attach } from "@inline/reactive/solid"
import { CloseIcon, IconButton, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { composerSend, composerSendReady } from "./ComposerView"
import { SendIcon } from "./icons"
import type { ComposerModel, VoiceControl } from "./model"
import { isPlainEscape } from "./text"

/**
 * While recording: Cancel, a level dot and the time, and Send. Focus moves to the group while it shows, not to one of
 * its buttons, so Return and Space throw nothing away; and back to the editor after. Escape cancels from anywhere, as on the Mac.
 */
export function RecordingControls(props: { model: ComposerModel; voice: VoiceControl }) {
  const keepFocus = (element: HTMLElement) => {
    const doc = element.ownerDocument
    // Whatever had it: a mouse start leaves it in the editor, which is out of sight now and would lose it a frame later.
    queueMicrotask(() => element.focus({ preventScroll: true }))
    const view = doc.defaultView!
    const onKeyDown = (event: KeyboardEvent) => {
      // An open menu or dialog closes first. The tooltip of a button here does not count.
      if (!isPlainEscape(event) || doc.querySelector("dialog[open], [role=menu]:popover-open, [role=dialog]:popover-open")) return
      event.preventDefault()
      event.stopPropagation()
      props.voice.cancel()
    }
    // Before the tooltip, which hides on Escape and would keep it.
    view.addEventListener("keydown", onKeyDown, { capture: true })
    return () => {
      view.removeEventListener("keydown", onKeyDown, { capture: true })
      // The button that had it goes in the same update, and the editor is out of sight until then: look once that is done.
      queueMicrotask(() => {
        if (!doc.activeElement || doc.activeElement === doc.body) props.model.focus()
      })
    }
  }
  const seconds = () => Math.floor(props.voice.recorder.elapsed.get() / 1000)
  const time = () => `${Math.floor(seconds() / 60)}:${String(seconds() % 60).padStart(2, "0")}`
  return (
    <div ref={attach(keepFocus)} role="group" tabindex="-1" aria-label="Recording a voice message" {...stylex.attrs(styles.recording)}>
      <IconButton label="Cancel Recording" icon={<CloseIcon />} onClick={() => props.voice.cancel()} style={composerSend} />
      <span
        aria-hidden="true"
        {...sx(styles.recordDot, dynamic.levelScale(0.8 + Math.min(props.voice.recorder.level.get(), 1) * 0.6))}
      />
      <span role="timer" aria-live="off" {...stylex.attrs(styles.recordTime)}>
        {time()}
      </span>
      <IconButton
        label="Send Voice Message"
        icon={<SendIcon />}
        disabled={props.voice.recorder.state.get() !== "recording"}
        onClick={() => void props.voice.send()}
        style={[composerSend, composerSendReady]}
      />
    </div>
  )
}

const styles = stylex.create({
  recording: { display: "flex", alignItems: "center", gap: space.sm, flexGrow: 1, minInlineSize: 0, cursor: "default", outlineStyle: "none" },
  recordDot: {
    inlineSize: "8px",
    blockSize: "8px",
    borderRadius: radius.pill,
    backgroundColor: color.destructive,
    transitionProperty: "transform",
    transitionDuration: "80ms",
  },
  recordTime: { fontVariantNumeric: "tabular-nums", color: color.secondaryLabel, flexGrow: 1 },
})

const dynamic = stylex.create({
  levelScale: (scale: number) => ({ transform: `scale(${scale})` }),
})
