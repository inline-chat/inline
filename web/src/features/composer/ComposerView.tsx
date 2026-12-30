/**
 * The message composer: renders a `ComposerModel` (see model.ts), laid out as
 * the Mac's: attach, the field, and the microphone as round buttons beside it.
 *
 * The editing surface is one element handed to the composer package's DOM
 * binding through the model's `surface` part; the view renders no children
 * into it. Everything that changes while typing is read by the small
 * expressions and child components that show it, so typing updates nothing
 * here; the placeholder and the send button change only when emptiness or
 * sendability flips.
 */

import type { ComposerClassNames } from "@inline/composer"
import type { MessageRow } from "@inline/core-protocol"
import { attach, createModel } from "@inline/reactive/solid"
import { ContextMenuController } from "@inline/ui"
import { CloseIcon, IconButton, MenuContent, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import type { JSX } from "@solidjs/web"
import { children, createUniqueId, Show } from "solid-js"
import { AttachButton } from "./AttachButton"
import { AttachmentStrip } from "./AttachmentStrip"
import type { ComposerAttachments } from "./attachments"
import { AutocompletePopup } from "./AutocompletePopup"
import { composerSize } from "./composer.stylex"
import { MicIcon, PendingIcon, SendIcon, SilentIcon } from "./icons"
import type { ComposerModel, SilentToggle } from "./model"
import { RecordingControls } from "./RecordingControls"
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
  /**
   * The chat's attachments (`createComposerAttachments`, wired into the model
   * with `withAttachments`): the strip above the editor and the "Attach
   * files" button beside the field. Without it the composer is text only.
   */
  attachments?: ComposerAttachments
  /**
   * What stands at the end of the field while there is nothing to send (the
   * emoji button); Send takes its place, as on the Mac.
   */
  trailing?: JSX.Element
  /** Round buttons between the field and the microphone (the agent's stop button). Out of sight while recording. */
  beside?: JSX.Element
  /** A row under the text, inside the field (an agent's controls). Out of sight while recording. */
  below?: JSX.Element
  /** The picture of the message being replied to or edited, beside its line. */
  thumbnail?: (message: () => MessageRow) => JSX.Element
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
  const hintId = createUniqueId()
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
          <Banner model={props.model} thumbnail={props.thumbnail} />
          <Show when={props.attachments}>{(attachments) => <AttachmentStrip attachments={attachments()} />}</Show>
          <div onMouseDown={focusFromChrome} {...stylex.attrs(styles.row)}>
            <div {...sx(styles.field, recording() && styles.away)}>
              <div
                ref={attach(surface)}
                aria-label={props.label ?? placeholder()}
                aria-placeholder={props.model.suggested.get()?.concat(", press Tab to use") ?? placeholder()}
                aria-describedby={`${errorId} ${hintId}`}
                spellcheck={props.spellcheck ?? true}
                {...stylex.attrs(styles.editor)}
              />
              <Placeholder model={props.model} text={placeholder()} />
              {props.suggestion}
              <CommandHintLine model={props.model} id={hintId} />
            </div>
            <FieldEnd model={props.model} trailing={props.trailing} />
          </div>
          <div {...sx(styles.below, recording() && styles.away)}>{props.below}</div>
        </div>
        <div {...sx(styles.beside, recording() && styles.away)}>{props.beside}</div>
        <Show when={recording() ? undefined : props.model.voice}>{(voice) => <MicButton model={props.model} voice={voice()} />}</Show>
      </div>
      <ErrorLine model={props.model} id={errorId} />
      <AutocompletePopup model={props.model} />
    </div>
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

/**
 * What the command in the field takes, where its next word goes (Mac
 * `ComposeCommandArgsHintView`). It is placed by an unseen copy of the text
 * before it, set as the editor sets it, and never is part of the message.
 */
function CommandHintLine(props: { model: ComposerModel; id: string }) {
  const hint = () => props.model.hint.get()
  const missing = () => hint()?.missing === true
  return (
    <>
      <Show when={hint()}>
        {(shown) => (
          <div aria-hidden="true" {...stylex.attrs(styles.placeholder, styles.hint)}>
            <span {...stylex.attrs(styles.hintBefore)}>{shown().after}</span>
            <span {...sx(styles.hintName, shown().missing && styles.hintMissing)}>
              {shown().missing ? `${shown().name} required` : shown().name}
            </span>
          </div>
        )}
      </Show>
      {/* Said when a send is refused for it; the rest is only the field's description. */}
      <span role="alert" {...stylex.attrs(styles.unseen)}>
        {missing() ? `${hint()?.name} is required` : ""}
      </span>
      <span id={props.id} {...stylex.attrs(styles.unseen)}>
        {hint() && !missing() ? `Command argument: ${hint()?.name}` : ""}
      </span>
    </>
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

/** The crossed bell where Send is not: that sends do not notify, and the way to turn it off. */
function SilentMark(props: { model: ComposerModel; silent: SilentToggle }) {
  return (
    <IconButton
      label="Sending silently"
      description="Click to turn off"
      icon={<SilentIcon />}
      onClick={(event: ButtonMouseEvent) => {
        props.silent.set(false)
        // Pressed with the keyboard: the button leaves, the focus stays in the composer.
        if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) props.model.focus()
      }}
      style={[styles.send, styles.silentMark]}
    />
  )
}

/** The end of the field: `trailing` while there is nothing to send, else Send in its place; or the recording. */
function FieldEnd(props: { model: ComposerModel; trailing?: JSX.Element }) {
  // Resolved once: the slot is tested and then placed.
  const trailing = children(() => props.trailing)
  const recording = () => isRecording(props.model)
  const ready = () => props.model.composer.canSend.get() || props.model.composer.sending.get()
  const silent = () => (!ready() && !recording() && trailing() && props.model.silent?.value.get() ? props.model.silent : undefined)
  return (
    <>
      <Show when={silent()}>{(toggle) => <SilentMark model={props.model} silent={toggle()} />}</Show>
      <Show when={trailing()}>
        <div {...sx(styles.trailing, (ready() || recording()) && styles.trailingAway)}>{trailing()}</div>
      </Show>
      <Show when={!recording() && (ready() || !trailing())}>
        <SendButton model={props.model} />
      </Show>
      <Show when={recording() ? props.model.voice : undefined}>
        {(voice) => <RecordingControls model={props.model} voice={voice()} />}
      </Show>
    </>
  )
}

function SendButton(props: { model: ComposerModel }) {
  const canSend = () => props.model.composer.canSend.get()
  const sending = () => props.model.composer.sending.get()
  const editing = () => props.model.composer.editing.get() !== null
  const silent = () => (props.model.silent?.value ?? noSilent).get()
  // A secondary click or a long press offers "Send as Silent" (the Mac compose menu's option), kept on until turned off.
  // The model is fixed for this component (`ComposerView` is keyed by it).
  const menu = createModel(() => {
    const toggle = props.model.silent
    if (!toggle) return undefined
    return new ContextMenuController({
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
        {...(menu ? { part: menu.target, description: "Right-click for options" } : {})}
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
      {menu ? <MenuContent menu={menu.menu} /> : null}
    </>
  )
}

function Banner(props: { model: ComposerModel; thumbnail: ComposerViewProps["thumbnail"] }) {
  return (
    <Show when={props.model.banner.get()}>
      {(banner) => (
        <div {...stylex.attrs(styles.banner)}>
          <span aria-hidden="true" {...stylex.attrs(styles.bannerBar)} />
          <Show when={banner().preview?.message}>{(message) => props.thumbnail?.(message)}</Show>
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

const TOUCH = "@media (pointer: coarse)"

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
    position: "relative",
    flexShrink: 0,
    inlineSize: composerSize.sideButton,
    blockSize: composerSize.sideButton,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.composeOutline,
    borderRadius: radius.pill,
    backgroundColor: { default: color.textBackground, ":hover": color.controlHover, ":active": color.controlPressed },
    color: color.label,
    "::before": { content: "''", position: "absolute", inset: composerSize.sideReach },
  },
  // No box of its own: empty, it leaves no gap.
  beside: { display: "contents" },
  below: { display: "block" },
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
    // A draft reads like the message it becomes. Safari on an iPhone zooms into a field with smaller text than 16.
    fontFamily: chatText.messageFontFamily,
    fontSize: { default: chatText.messageFontSize, [TOUCH]: `max(16px, ${chatText.messageFontSize})` },
    lineHeight: { default: chatText.messageLineHeight, [TOUCH]: `max(20px, ${chatText.messageLineHeight})` },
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
    fontSize: { default: chatText.messageFontSize, [TOUCH]: `max(16px, ${chatText.messageFontSize})` },
    lineHeight: { default: chatText.messageLineHeight, [TOUCH]: `max(20px, ${chatText.messageLineHeight})` },
    color: color.placeholderText,
    pointerEvents: "none",
    userSelect: "none",
    whiteSpace: "nowrap",
    overflow: "hidden",
  },
  placeholderText: { minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis" },
  // The command's own line, when empty lines stand above it.
  hint: { alignItems: "last baseline", gap: 0 },
  hintBefore: { flexShrink: 0, whiteSpace: "pre", visibility: "hidden" },
  hintName: { minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis" },
  hintMissing: { color: color.red },
  unseen: {
    position: "absolute",
    inlineSize: "1px",
    blockSize: "1px",
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
  },
  send: {
    position: "relative",
    flexShrink: 0,
    inlineSize: composerSize.sendButton,
    blockSize: composerSize.sendButton,
    margin: composerSize.sendInset,
    borderRadius: radius.pill,
    transitionProperty: "background-color, color",
    transitionDuration: motion.durationFast,
    "::before": { content: "''", position: "absolute", inset: composerSize.sendReach },
  },
  trailing: { display: "flex", flexShrink: 0, margin: composerSize.sendInset },
  // An open picker keeps its button.
  trailingAway: { display: { default: "none", ":has(:popover-open)": "flex" } },
  sendReady: {
    backgroundColor: { default: color.accent, ":hover": color.accentHover, ":active": color.accentPressed },
    color: color.onAccent,
  },
  silentMark: { marginInlineEnd: 0, color: color.secondaryLabel },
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
/** Buttons in Send's place at the end of the field: its size, and its look when there is something to send. */
export const composerSend = styles.send
export const composerSendReady = styles.sendReady
