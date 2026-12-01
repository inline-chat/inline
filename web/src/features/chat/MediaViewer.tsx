/**
 * The media viewer: a modal `<dialog>` in the top layer over the window,
 * showing one photo at fit size (or a video with the browser's controls),
 * with Previous and Next for the media of the loaded window, the position,
 * and Close. Left and Right step (mirrored in right to left), Escape and a
 * press on the backdrop close, focus returns to what opened it (the kit's
 * `DialogController`). No zoom yet. Part of the viewer's chunk.
 */

import { attach } from "@inline/reactive/solid"
import { ChevronIcon, CloseIcon, IconButton, Progress } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Match, Show, Switch } from "solid-js"
import type { MediaSource } from "../content/sources"
import type { MediaViewerModel } from "./media-viewer"

const directionOf = (element: Element): "ltr" | "rtl" =>
  element.closest("[dir]")?.getAttribute("dir") === "rtl" ||
  element.ownerDocument.documentElement.getAttribute("dir") === "rtl"
    ? "rtl"
    : "ltr"

export function MediaViewer(props: { model: MediaViewerModel }) {
  const onKeyDown = (event: KeyboardEvent & { currentTarget: HTMLDialogElement }) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (props.model.key(event.key, directionOf(event.currentTarget))) event.preventDefault()
  }
  return (
    <dialog ref={attach(props.model.dialog.content)} onKeyDown={onKeyDown} {...stylex.attrs(styles.dialog)}>
      <div ref={attach(props.model.dialog.surface)} {...stylex.attrs(styles.frame)}>
        <div {...stylex.attrs(styles.bar)}>
          <Position model={props.model} />
          <IconButton label="Close" icon={<CloseIcon />} onClick={() => props.model.close()} style={styles.button} />
        </div>
        <div {...stylex.attrs(styles.stage)}>
          <StepButton model={props.model} step="previous" />
          <Current model={props.model} />
          <StepButton model={props.model} step="next" />
        </div>
      </div>
    </dialog>
  )
}

function Position(props: { model: MediaViewerModel }) {
  return (
    <p aria-live="polite" {...stylex.attrs(styles.position)}>
      {props.model.position.get() ?? ""}
    </p>
  )
}

function StepButton(props: { model: MediaViewerModel; step: "previous" | "next" }) {
  const enabled = () => (props.step === "next" ? props.model.canNext : props.model.canPrevious).get()
  return (
    <Show when={props.model.items.length >= 2} fallback={<span {...stylex.attrs(styles.stepSpace)} />}>
      <IconButton
        label={props.step === "next" ? "Next" : "Previous"}
        icon={<ChevronIcon style={props.step === "previous" ? styles.back : undefined} />}
        disabled={!enabled()}
        onClick={() => (props.step === "next" ? props.model.next() : props.model.previous())}
        style={styles.button}
      />
    </Show>
  )
}

function Current(props: { model: MediaViewerModel }) {
  const item = () => props.model.current.get()
  const source = () => props.model.source.get()
  // Keyed by the item, so stepping to another one starts its view afresh (a video from the start).
  return (
    <Show when={item() && source() ? item()!.key : undefined} keyed fallback={<div {...stylex.attrs(styles.media)} />}>
      {(_key) => <MediaView source={source()!} kind={item()!.kind} label={item()!.kind === "video" ? "Video" : "Photo"} />}
    </Show>
  )
}

function MediaView(props: { source: MediaSource; kind: "photo" | "video"; label: string }) {
  const state = () => props.source.state.get()
  const ready = () => {
    const current = state()
    return current.status === "ready" ? current : undefined
  }
  const pending = () => {
    const current = state()
    return current.status === "pending" ? current : undefined
  }
  return (
    <div {...stylex.attrs(styles.media)}>
      <Switch
        fallback={
          <div {...stylex.attrs(styles.failed)}>
            <p {...stylex.attrs(styles.failedText)}>{`This ${props.label.toLowerCase()} couldn't be loaded.`}</p>
            <button type="button" onClick={() => props.source.retry()} {...stylex.attrs(styles.retry)}>
              Try Again
            </button>
          </div>
        }
      >
        <Match when={ready()}>
          {(current) => (
            <Show
              when={props.kind === "video"}
              fallback={<img src={current().url} alt={props.label} decoding="async" {...stylex.attrs(styles.fit)} />}
            >
              <video src={current().url} controls autoplay playsinline aria-label={props.label} {...stylex.attrs(styles.fit)} />
            </Show>
          )}
        </Match>
        <Match when={pending()}>
          {(current) => (
            <Progress
              variant="spinner"
              label={`Loading ${props.label.toLowerCase()}`}
              {...(current().progress !== undefined ? { value: current().progress } : {})}
            />
          )}
        </Match>
      </Switch>
    </div>
  )
}

const styles = stylex.create({
  dialog: {
    inlineSize: "100vw",
    blockSize: "100dvh",
    maxInlineSize: "100vw",
    maxBlockSize: "100dvh",
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    // Dark in both appearances (the Mac's Quick Look): the kit's tokens resolve to their dark values here.
    colorScheme: "dark",
    color: color.label,
    // The one raw value: a viewer's backdrop is darker than any dialog's (`color.backdrop`).
    "::backdrop": {
      backgroundColor: "rgb(0 0 0 / 0.88)",
    },
  },
  frame: {
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    fontFamily: font.familySystem,
  },
  bar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.md,
    flexShrink: 0,
    paddingBlock: space.sm,
    paddingInline: space.md,
  },
  position: {
    margin: 0,
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
  },
  stage: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    flexGrow: 1,
    minBlockSize: 0,
    paddingInline: space.sm,
    paddingBlockEnd: space.lg,
  },
  stepSpace: {
    inlineSize: 28,
    flexShrink: 0,
  },
  button: {
    color: color.label,
    flexShrink: 0,
  },
  back: {
    transform: "scaleX(-1)",
  },
  media: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flexGrow: 1,
    minInlineSize: 0,
    blockSize: "100%",
  },
  fit: {
    display: "block",
    maxInlineSize: "100%",
    maxBlockSize: "100%",
    objectFit: "contain",
  },
  failed: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.sm,
  },
  failedText: {
    margin: 0,
    fontSize: font.sizeBody,
  },
  retry: {
    paddingBlock: space.xs,
    paddingInline: space.md,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.control,
    backgroundColor: color.control,
    color: color.controlText,
    fontSize: font.sizeBody,
    cursor: "pointer",
  },
})
