/**
 * The message composer: renders a `ComposerModel` (see model.ts), laid out as
 * the Mac's: attach, the field, and the microphone as round buttons beside it.
 *
 * The editing surface is one element handed to the composer package's DOM
 * binding through the model's `surface` part; the view renders no children
 * into it. Everything that changes while typing is read by the small
 * expressions and child components that show it, so typing updates nothing
 * here; the placeholder and the send button change only when emptiness or
 * sendability flips. See README.md.
 */

import type { ComposerClassNames } from "@inline/composer"
import { attach, createModel } from "@inline/reactive/solid"
import { LazyContextMenu } from "@inline/ui"
import { CloseIcon, IconButton, LazyMenuContent, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Dynamic, type JSX } from "@solidjs/web"
import { children, createUniqueId, Show } from "solid-js"
import { AttachButton, AttachmentStrip } from "./AttachmentStrip"
import type { ComposerAttachments } from "./attachments"
import { composerSize } from "./composer.stylex"
import { MicIcon, PendingIcon, SendIcon, SilentIcon } from "./icons"
import type { ComposerModel } from "./model"
import { isPlainEscape, sendShortcut } from "./text"

export type ComposerViewProps = {
  /** Created by the caller with `createComposerModel`, one per chat. */
  model: ComposerModel
  /** "Message", "Message Ada", "Reply" (in a reply thread), as the Mac app words it. Default "Message". */
  placeholder?: string
  /** The editor's accessible name. Default: the placeholder. */
  label?: string
  /** The user's spell check setting. Default true. */
  spellcheck?: boolean
  /**
   * The chat's attachments (`createComposerAttachments`, wired into the model
   * with `withAttachments`): the strip above the editor and the "Attach
   * files" button beside the field. Without it the composer is text only.
   */
  attachments?: ComposerAttachments
  /**
   * What stands at the end of the field while there is nothing to send (the
   * emoji button); Send takes its place, as on the Mac. The caller gives it
   * Send's size from the first frame, so nothing moves when its code arrives.
   */
  trailing?: JSX.Element
  /** Round buttons between the field and the microphone (the agent's stop button). Out of sight while recording. */
  beside?: JSX.Element
  /** What draws `model.suggested` over the empty field, in the placeholder's place. */
  suggestion?: JSX.Element
}

type DivMouseEvent = MouseEvent & { currentTarget: HTMLDivElement; target: Element }
type ButtonMouseEvent = MouseEvent & { currentTarget: HTMLButtonElement; target: Element }

export function ComposerView(props: ComposerViewProps) {
  // The surface belongs to one model: a new model builds a new composer.
  return <Show when={props.model} keyed>{(model) => <Composer {...props} model={model} />}</Show>
}

function Composer(props: ComposerViewProps) {
  const placeholder = () => props.placeholder ?? "Message"
  const errorId = createUniqueId()
  // `spellcheck` is read once here (the surface's initial value); the attribute below follows the prop.
  // `attachments` belongs to the model's chat, as the model does.
  const surface = createModel(() =>
    props.model.surface({
      classNames: editorClassNames,
      spellcheck: props.spellcheck ?? true,
      ...(props.attachments ? { attachments: props.attachments } : {}),
    }),
  )

  /** A press on the pill's own padding puts the caret in the editor instead of doing nothing. */
  const focusFromChrome = (event: DivMouseEvent) => {
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    props.model.focus()
  }

  // While recording, the recording has the whole width.
  const recording = () => isRecording(props.model)

  return (
    <div {...stylex.attrs(styles.region)}>
      <div {...stylex.attrs(styles.bar)}>
        <Show when={recording() ? undefined : props.attachments}>
          {(attachments) => <AttachButton attachments={attachments()} style={styles.side} />}
        </Show>
        <div onMouseDown={focusFromChrome} {...stylex.attrs(styles.pill)}>
          <Banner model={props.model} />
          <Show when={props.attachments}>{(attachments) => <AttachmentStrip attachments={attachments()} />}</Show>
          <div onMouseDown={focusFromChrome} {...stylex.attrs(styles.row)}>
            <div {...sx(styles.field, recording() && styles.away)}>
              <div
                ref={attach(surface)}
                aria-label={props.label ?? placeholder()}
                aria-placeholder={props.model.suggested.get()?.concat(", press Tab to use") ?? placeholder()}
                aria-describedby={errorId}
                spellcheck={props.spellcheck ?? true}
                {...stylex.attrs(styles.editor)}
              />
              <Placeholder model={props.model} text={placeholder()} />
              {props.suggestion}
            </div>
            <FieldEnd model={props.model} trailing={props.trailing} />
          </div>
        </div>
        <div {...sx(styles.beside, recording() && styles.away)}>{props.beside}</div>
        <Show when={recording() ? undefined : props.model.voice}>{(voice) => <MicButton model={props.model} voice={voice()} />}</Show>
      </div>
      <ErrorLine model={props.model} id={errorId} />
      <AutocompleteLayer model={props.model} />
    </div>
  )
}

/** The autocomplete popup, once its chunk (cursor and view) is here: loaded on the first trigger. */
function AutocompleteLayer(props: { model: ComposerModel }) {
  return (
    <Show when={props.model.autocomplete.chunk.get()?.AutocompletePopup}>
      {(Popup) => (
        // Keyed: the popup attaches the cursor's listbox once.
        <Show when={props.model.autocomplete.cursor.get()} keyed>
          {(cursor) => <Dynamic component={Popup()} model={props.model} cursor={cursor} />}
        </Show>
      )}
    </Show>
  )
}

function Placeholder(props: { model: ComposerModel; text: string }) {
  return (
    <Show when={props.model.empty.get() && props.model.suggested.get() === undefined}>
      <div aria-hidden="true" {...stylex.attrs(styles.placeholder)}>
        <span {...stylex.attrs(styles.placeholderText)}>{props.text}</span>
      </div>
    </Show>
  )
}

const noSilent = { get: () => false, peek: () => false }
const idleRecorder = { get: () => "idle" as const, peek: () => "idle" as const }

type Voice = NonNullable<ComposerModel["voice"]>

const recorderState = (model: ComposerModel) => (model.voice?.recorder.state ?? idleRecorder).get()
const isRecording = (model: ComposerModel) => recorderState(model) !== "idle"

/** The microphone beside the field. It stays while something is being written, and does nothing then (Mac `voiceButton`). */
function MicButton(props: { model: ComposerModel; voice: Voice }) {
  const busy = () => {
    const composer = props.model.composer
    return !props.model.empty.get() || composer.canSend.get() || composer.editing.get() !== null
  }
  return (
    <IconButton
      label="Record Voice Message"
      icon={<MicIcon />}
      disabled={busy()}
      onClick={() => void props.voice.start()}
      style={[styles.side, busy() && styles.sideIdle]}
    />
  )
}

/** The end of the field: `trailing` while there is nothing to send, else Send in its place; or the recording. */
function FieldEnd(props: { model: ComposerModel; trailing?: JSX.Element }) {
  // Resolved once: the slot is tested and then placed.
  const trailing = children(() => props.trailing)
  const recording = () => isRecording(props.model)
  const ready = () => props.model.composer.canSend.get() || props.model.composer.sending.get()
  return (
    <>
      <Show when={trailing()}>
        <div {...sx(styles.trailing, (ready() || recording()) && styles.trailingAway)}>{trailing()}</div>
      </Show>
      <Show when={!recording() && (ready() || !trailing())}>
        <SendButton model={props.model} />
      </Show>
      <Show when={recording() ? props.model.voice : undefined}>
        {(voice) => (
          <RecordingControls model={props.model} voice={voice()} />
        )}
      </Show>
    </>
  )
}

/**
 * While recording: Cancel, a level dot and the time, and Send. Focus moves to the group while it shows, not to one of
 * its buttons, so Return and Space throw nothing away; and back to the editor after. Escape cancels from anywhere, as on the Mac.
 */
function RecordingControls(props: { model: ComposerModel; voice: Voice }) {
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
      <IconButton label="Cancel Recording" icon={<CloseIcon />} onClick={() => props.voice.cancel()} style={styles.send} />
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
        disabled={recorderState(props.model) !== "recording"}
        onClick={() => void props.voice.send()}
        style={[styles.send, styles.sendReady]}
      />
    </div>
  )
}

function SendButton(props: { model: ComposerModel }) {
  const canSend = () => props.model.composer.canSend.get()
  const sending = () => props.model.composer.sending.get()
  const editing = () => props.model.composer.editing.get() !== null
  const silent = () => (props.model.silent?.value ?? noSilent).get()
  // A secondary click offers "Send as Silent" (the Mac compose menu's option), kept on until turned off.
  // The model is fixed for this component (`ComposerView` is keyed by it).
  const menu = createModel(() => {
    const toggle = props.model.silent
    if (!toggle) return undefined
    return new LazyContextMenu({
      label: "Send options",
      items: () => [
        {
          type: "checkbox",
          id: "silent",
          label: "Send as Silent",
          // `get`: the menu keeps its entries in a computed.
          checked: toggle.value.get(),
          onCheckedChange: (checked: boolean) => toggle.set(checked),
        },
      ],
    })
  })
  return (
    <>
      <IconButton
        label={editing() ? "Save" : silent() ? "Send silently" : "Send"}
        icon={sending() ? <PendingIcon /> : silent() && !editing() ? <SilentIcon /> : <SendIcon />}
        aria-haspopup={menu ? "menu" : undefined}
        onContextMenu={(event: ButtonMouseEvent) => {
          if (!menu) return
          event.preventDefault()
          menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false })
        }}
        // aria-disabled, not disabled: a disabled button drops keyboard focus mid-send.
        aria-disabled={canSend() ? "false" : "true"}
        aria-busy={sending() ? "true" : undefined}
        aria-keyshortcuts={sendShortcut(props.model.sendKey.get(), props.model.platform)}
        onClick={(event: ButtonMouseEvent) => {
          if (!canSend()) return
          props.model.send()
          // Pressed with the keyboard: the button leaves with the text, the focus stays in the composer.
          if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) props.model.focus()
        }}
        style={[styles.send, canSend() || sending() ? styles.sendReady : styles.sendIdle]}
      />
      {menu ? <LazyMenuContent menu={menu} /> : null}
    </>
  )
}

function Banner(props: { model: ComposerModel }) {
  return (
    <Show when={props.model.banner.get()}>
      {(banner) => (
        <div {...stylex.attrs(styles.banner)}>
          <span aria-hidden="true" {...stylex.attrs(styles.bannerBar)} />
          <div {...stylex.attrs(styles.bannerText)}>
            <div {...stylex.attrs(styles.bannerTitle)}>
              {banner().kind === "edit" ? (
                "Edit Message"
              ) : banner().preview?.senderName ? (
                <>
                  Reply to <bdi>{banner().preview?.senderName}</bdi>
                </>
              ) : (
                "Reply"
              )}
            </div>
            <Show when={banner().preview?.text}>
              {(text) => (
                <div dir="auto" {...stylex.attrs(styles.bannerPreview)}>
                  {text()}
                </div>
              )}
            </Show>
          </div>
          <IconButton
            size="small"
            label={banner().kind === "edit" ? "Cancel edit" : "Cancel reply"}
            icon={<CloseIcon size={12} />}
            onClick={() => {
              props.model.dismissBanner()
              props.model.focus()
            }}
          />
        </div>
      )}
    </Show>
  )
}

/** Always rendered so screen readers announce a new error; empty and zero-height without one. */
const noError = { get: () => null, peek: () => null }

function ErrorLine(props: { model: ComposerModel; id: string }) {
  return (
    <div id={props.id} role="alert" {...stylex.attrs(styles.error)}>
      {props.model.errorText.get() ?? (props.model.voice?.error ?? noError).get()}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Styles

const marks = stylex.create({
  line: {},
  bold: { fontWeight: font.weightBold },
  italic: { fontStyle: "italic" },
  underline: { textDecorationLine: "underline" },
  strikethrough: { textDecorationLine: "line-through" },
  code: {
    fontFamily: font.familyMono,
    fontSize: "0.92em",
    backgroundColor: color.controlTrack,
    borderRadius: radius.small,
  },
  pre: { fontFamily: font.familyMono, fontSize: "0.92em" },
  link: { color: color.link },
  highlight: { backgroundColor: `color-mix(in srgb, ${color.yellow} 35%, transparent)` },
  blockquote: { color: color.secondaryLabel },
  atom: { color: color.accent, fontWeight: font.weightMedium, cursor: "default" },
})

/** Class names the composer binding puts on lines, marked runs and atoms. */
const editorClassNames: ComposerClassNames = {
  line: stylex.attrs(marks.line).class,
  bold: stylex.attrs(marks.bold).class,
  italic: stylex.attrs(marks.italic).class,
  underline: stylex.attrs(marks.underline).class,
  strikethrough: stylex.attrs(marks.strikethrough).class,
  code: stylex.attrs(marks.code).class,
  pre: stylex.attrs(marks.pre).class,
  textUrl: stylex.attrs(marks.link).class,
  link: stylex.attrs(marks.link).class,
  highlight: stylex.attrs(marks.highlight).class,
  blockquote: stylex.attrs(marks.blockquote).class,
  atom: stylex.attrs(marks.atom).class,
}

const styles = stylex.create({
  region: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    minInlineSize: 0,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    color: color.label,
  },
  bar: {
    display: "flex",
    alignItems: "flex-end",
    columnGap: composerSize.sideGap,
    minInlineSize: 0,
  },
  side: {
    flexShrink: 0,
    inlineSize: composerSize.sideButton,
    blockSize: composerSize.sideButton,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.composeOutline,
    borderRadius: radius.pill,
    backgroundColor: { default: color.textBackground, ":hover": color.controlHover, ":active": color.controlPressed },
    color: color.label,
  },
  // No box of its own: empty, it leaves no gap.
  beside: { display: "contents" },
  // The glyph dims, the circle stays.
  sideIdle: { opacity: 1, color: color.tertiaryLabel },
  pill: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minInlineSize: 0,
    backgroundColor: color.textBackground,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.composeOutline,
    borderRadius: composerSize.pillRadius,
    cursor: "text",
  },
  row: {
    display: "flex",
    alignItems: "flex-end",
    minInlineSize: 0,
  },
  field: {
    position: "relative",
    flexGrow: 1,
    minInlineSize: 0,
  },
  away: { display: "none" },
  editor: {
    boxSizing: "border-box",
    minBlockSize: composerSize.minHeight,
    maxBlockSize: composerSize.maxHeight,
    overflowY: "auto",
    overscrollBehavior: "contain",
    paddingBlockStart: composerSize.textPaddingAbove,
    paddingBlockEnd: composerSize.textPaddingBelow,
    // Scrolling to the caret keeps the padding: the last line never sits on the edge.
    scrollPaddingBlock: composerSize.textPaddingAbove,
    paddingInlineStart: composerSize.textPaddingInline,
    paddingInlineEnd: space.sm,
    // A draft reads like the message it becomes.
    fontFamily: chatText.messageFontFamily,
    fontSize: chatText.messageFontSize,
    lineHeight: chatText.messageLineHeight,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    textAlign: "start",
    caretColor: color.accent,
    // The Mac composer has no focus ring: the caret says it.
    outline: "none",
    cursor: "text",
  },
  placeholder: {
    position: "absolute",
    insetBlockStart: 0,
    insetInline: 0,
    display: "flex",
    alignItems: "baseline",
    gap: space.md,
    paddingBlockStart: composerSize.textPaddingAbove,
    paddingBlockEnd: composerSize.textPaddingBelow,
    paddingInlineStart: composerSize.textPaddingInline,
    paddingInlineEnd: space.sm,
    fontFamily: chatText.messageFontFamily,
    fontSize: chatText.messageFontSize,
    lineHeight: chatText.messageLineHeight,
    color: color.placeholderText,
    pointerEvents: "none",
    userSelect: "none",
    whiteSpace: "nowrap",
    overflow: "hidden",
  },
  placeholderText: { flexShrink: 0 },
  send: {
    flexShrink: 0,
    inlineSize: composerSize.sendButton,
    blockSize: composerSize.sendButton,
    margin: composerSize.sendInset,
    borderRadius: radius.pill,
    transitionProperty: "background-color, color",
    transitionDuration: motion.durationFast,
  },
  trailing: { display: "flex", flexShrink: 0, margin: composerSize.sendInset },
  // An open picker keeps its button.
  trailingAway: { display: { default: "none", ":has(:popover-open)": "flex" } },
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
  sendReady: {
    backgroundColor: { default: color.accent, ":hover": color.accentHover, ":active": color.accentPressed },
    color: color.onAccent,
  },
  sendIdle: {
    backgroundColor: { default: "transparent", ":hover": "transparent", ":active": "transparent" },
    color: color.tertiaryLabel,
    cursor: "default",
  },
  banner: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    paddingBlockStart: space.sm,
    paddingInlineStart: composerSize.textPaddingInline,
    paddingInlineEnd: space.sm,
    minInlineSize: 0,
    cursor: "default",
  },
  bannerBar: {
    alignSelf: "stretch",
    flexShrink: 0,
    inlineSize: "2px",
    borderRadius: radius.pill,
    backgroundColor: color.accent,
  },
  bannerText: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minInlineSize: 0,
    lineHeight: font.lineHeightTight,
  },
  bannerTitle: {
    fontSize: font.sizeCallout,
    fontWeight: font.weightSemibold,
    color: color.accent,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  bannerPreview: {
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    textAlign: "start",
  },
  error: {
    paddingInline: composerSize.textPaddingInline,
    fontSize: font.sizeCallout,
    lineHeight: font.lineHeightTight,
    color: color.red,
    display: { default: "block", ":empty": "none" },
  },
})

/** The look of the round buttons beside the field, for one the caller adds (`beside`). */
export const composerSideButton = styles.side
/** The placeholder's place and look, for a suggested message. */
export const composerPlaceholder = styles.placeholder

const dynamic = stylex.create({
  levelScale: (scale: number) => ({ transform: `scale(${scale})` }),
})
