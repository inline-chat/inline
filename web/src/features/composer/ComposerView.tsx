/**
 * The message composer: renders a `ComposerModel` (see model.ts).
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
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Dynamic, type JSX } from "@solidjs/web"
import { createUniqueId, Match, Show, Switch } from "solid-js"
import { AttachButton, AttachmentStrip } from "./AttachmentStrip"
import type { ComposerAttachments } from "./attachments"
import { composerSize } from "./composer.stylex"
import { MicIcon, PendingIcon, SendIcon, SilentIcon } from "./icons"
import type { ComposerModel } from "./model"
import { sendShortcut } from "./text"

export type ComposerViewProps = {
  /** Created by the caller with `createComposerModel`, one per chat. */
  model: ComposerModel
  /** "Message", "Message Ada", "Reply" (in a reply thread), as the Mac app words it. Default "Message". */
  placeholder?: string
  /** The editor's accessible name. Default: the placeholder. */
  label?: string
  /** The user's spell check setting. Default true. */
  spellcheck?: boolean
  /** Show which keys send in an empty composer. Default true. */
  showSendHint?: boolean
  /**
   * The chat's attachments (`createComposerAttachments`, wired into the model
   * with `withAttachments`): the strip above the editor and the "Attach
   * files" button. Without it the composer is text only, as before.
   */
  attachments?: ComposerAttachments
  /**
   * Controls at the trailing end of the input row, before the send button
   * (the emoji button). The caller gives them a fixed size from the first
   * frame, so nothing moves when their code arrives.
   */
  trailing?: JSX.Element
}

type DivMouseEvent = MouseEvent & { currentTarget: HTMLDivElement; target: Element }
type ButtonMouseEvent = MouseEvent & { currentTarget: HTMLButtonElement; target: Element }

const keepFocus = (event: MouseEvent) => event.preventDefault()

export function ComposerView(props: ComposerViewProps) {
  // The surface belongs to one model: a new model builds a new composer.
  return <Show when={props.model} keyed>{(model) => <Composer {...props} model={model} />}</Show>
}

function Composer(props: ComposerViewProps) {
  const placeholder = () => props.placeholder ?? "Message"
  const errorId = createUniqueId()
  // `spellcheck` is read once here (the surface's initial value); the attribute below follows the prop.
  const surface = createModel(() => props.model.surface({ classNames: editorClassNames, spellcheck: props.spellcheck ?? true }))

  /** A press on the pill's own padding puts the caret in the editor instead of doing nothing. */
  const focusFromChrome = (event: DivMouseEvent) => {
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    props.model.focus()
  }

  return (
    <div {...stylex.attrs(styles.region)}>
      <div onMouseDown={focusFromChrome} {...stylex.attrs(styles.pill)}>
        <Banner model={props.model} />
        <Show when={props.attachments}>{(attachments) => <AttachmentStrip attachments={attachments()} />}</Show>
        <div onMouseDown={focusFromChrome} {...stylex.attrs(styles.row)}>
          <Show when={props.attachments}>{(attachments) => <AttachControl model={props.model} attachments={attachments()} />}</Show>
          <div {...stylex.attrs(styles.field)}>
            <div
              ref={attach(surface)}
              aria-label={props.label ?? placeholder()}
              aria-placeholder={placeholder()}
              aria-describedby={errorId}
              spellcheck={props.spellcheck ?? true}
              {...stylex.attrs(styles.editor)}
            />
            <Placeholder model={props.model} text={placeholder()} showHint={props.showSendHint ?? true} />
          </div>
          {props.trailing}
          <SendOrVoice model={props.model} />
        </div>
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

/**
 * "Attach files". Enabled while editing a message, as on the Mac (its menu
 * button is enabled while `canMutateDraft`): the files wait in the strip and
 * go with the next message; Save sends only the edit.
 */
function AttachControl(props: { model: ComposerModel; attachments: ComposerAttachments }) {
  return <AttachButton attachments={props.attachments} />
}

function Placeholder(props: { model: ComposerModel; text: string; showHint: boolean }) {
  return (
    <Show when={props.model.empty.get()}>
      <div aria-hidden="true" {...stylex.attrs(styles.placeholder)}>
        <span {...stylex.attrs(styles.placeholderText)}>{props.text}</span>
        <Show when={props.showHint}>
          <span {...stylex.attrs(styles.hint)}>{props.model.sendHint.get()}</span>
        </Show>
      </div>
    </Show>
  )
}

const noSilent = { get: () => false, peek: () => false }
const idleRecorder = { get: () => "idle" as const, peek: () => "idle" as const }

/** Send, or the microphone while the composer is empty (Telegram and the Mac), or the recording's controls. */
function SendOrVoice(props: { model: ComposerModel }) {
  const state = () => (props.model.voice?.recorder.state ?? idleRecorder).get()
  const showMic = () => {
    const composer = props.model.composer
    return props.model.empty.get() && !composer.canSend.get() && composer.editing.get() === null
  }
  return (
    <Switch fallback={<SendButton model={props.model} />}>
      <Match when={state() !== "idle" ? props.model.voice : undefined}>
        {(voice) => <RecordingControls voice={voice()} recording={state() === "recording"} onDone={() => void props.model.focus()} />}
      </Match>
      <Match when={showMic() ? props.model.voice : undefined}>
        {(voice) => (
          <IconButton
            label="Record Voice Message"
            icon={<MicIcon />}
            onMouseDown={keepFocus}
            onClick={() => void voice().start()}
            style={[styles.send, styles.mic]}
          />
        )}
      </Match>
    </Switch>
  )
}

/** While recording: Cancel, the time with a level dot, and Send. Focus moves to Cancel while it shows (Send waits for the microphone), and back to the editor after. */
function RecordingControls(props: { voice: NonNullable<ComposerModel["voice"]>; recording: boolean; onDone: () => void }) {
  const focusFirst = (element: HTMLElement) => {
    // From the microphone button (now gone): keep keyboard focus in the composer.
    const doc = element.ownerDocument
    const lost = () => !doc.activeElement || doc.activeElement === doc.body
    // The microphone button may leave in the same update: look again once it has.
    queueMicrotask(() => {
      if (lost() && element.isConnected) element.querySelector("button")?.focus({ preventScroll: true })
    })
  }
  const seconds = () => Math.floor(props.voice.recorder.elapsed.get() / 1000)
  const time = () => `${Math.floor(seconds() / 60)}:${String(seconds() % 60).padStart(2, "0")}`
  return (
    <div ref={attach(focusFirst)} role="group" aria-label="Recording a voice message" {...stylex.attrs(styles.recording)}>
      <IconButton
        label="Cancel Recording"
        icon={<CloseIcon />}
        size="small"
        onClick={() => {
          props.voice.cancel()
          props.onDone()
        }}
      />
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
        disabled={!props.recording}
        onMouseDown={keepFocus}
        onClick={() => {
          void props.voice.send()
          props.onDone()
        }}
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
          menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false, returnFocus: event.currentTarget })
        }}
        // aria-disabled, not disabled: a disabled button drops keyboard focus mid-send.
        aria-disabled={canSend() ? "false" : "true"}
        aria-busy={sending() ? "true" : undefined}
        aria-keyshortcuts={sendShortcut(props.model.sendKey.get(), props.model.platform)}
        // Keep focus (and the caret) in the editor when the button is pressed with a pointer.
        onMouseDown={keepFocus}
        onClick={() => {
          if (canSend()) props.model.send()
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
            onMouseDown={keepFocus}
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
  pill: {
    display: "flex",
    flexDirection: "column",
    minInlineSize: 0,
    backgroundColor: color.textBackground,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: {
      default: color.composeOutline,
      ":focus-within": `color-mix(in srgb, ${color.accent} 35%, ${color.composeOutline})`,
    },
    borderRadius: composerSize.pillRadius,
    transitionProperty: "border-color",
    transitionDuration: motion.durationFast,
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
  editor: {
    boxSizing: "border-box",
    minBlockSize: composerSize.minHeight,
    maxBlockSize: composerSize.maxHeight,
    overflowY: "auto",
    overscrollBehavior: "contain",
    paddingBlock: composerSize.textPaddingBlock,
    paddingInlineStart: composerSize.textPaddingInline,
    paddingInlineEnd: space.sm,
    lineHeight: composerSize.lineHeight,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    textAlign: "start",
    caretColor: color.accent,
    // The Mac composer has no focus ring; the pill's border tints instead.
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
    paddingBlock: composerSize.textPaddingBlock,
    paddingInlineStart: composerSize.textPaddingInline,
    paddingInlineEnd: space.sm,
    lineHeight: composerSize.lineHeight,
    color: color.placeholderText,
    pointerEvents: "none",
    userSelect: "none",
    whiteSpace: "nowrap",
    overflow: "hidden",
  },
  placeholderText: { flexShrink: 0 },
  hint: {
    marginInlineStart: "auto",
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    fontSize: font.sizeCallout,
    color: color.tertiaryLabel,
  },
  send: {
    flexShrink: 0,
    inlineSize: composerSize.sendButton,
    blockSize: composerSize.sendButton,
    margin: composerSize.sendInset,
    borderRadius: radius.pill,
    transitionProperty: "background-color, color",
    transitionDuration: motion.durationFast,
  },
  mic: {
    backgroundColor: { default: "transparent", ":hover": color.controlTrack },
    color: color.secondaryLabel,
  },
  recording: { display: "flex", alignItems: "center", gap: space.sm, flexShrink: 0 },
  recordDot: {
    inlineSize: "8px",
    blockSize: "8px",
    borderRadius: radius.pill,
    backgroundColor: color.destructive,
    transitionProperty: "transform",
    transitionDuration: "80ms",
  },
  recordTime: { fontVariantNumeric: "tabular-nums", fontSize: font.sizeCallout, color: color.secondaryLabel, minInlineSize: "2.5em" },
  sendReady: {
    backgroundColor: { default: color.accent, ":hover": color.accentHover, ":active": color.accentPressed },
    color: color.onAccent,
  },
  sendIdle: {
    backgroundColor: { default: color.controlTrack, ":hover": color.controlTrack, ":active": color.controlTrack },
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

const dynamic = stylex.create({
  levelScale: (scale: number) => ({ transform: `scale(${scale})` }),
})
