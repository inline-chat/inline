/**
 * The media viewer: a modal `<dialog>` in the top layer over the window,
 * showing one photo at fit size (or a video with the browser's controls),
 * with Previous and Next for the media of the loaded window, the position,
 * More (the same menu as a secondary click) and Close. A photo the chat already shows is drawn from that image until
 * its large size arrives, and can be zoomed (`viewer-zoom.ts`). Left and Right
 * step (mirrored in right to left; on a focused video they seek, on a photo
 * that is zoomed in they move it), and a video the browser cannot play says
 * so and offers its file. For a finger there are no step buttons to see: it
 * swipes to the next one, and down to close (`viewer-swipe.ts`).
 * Escape and a click beside the media close, focus returns to what opened it (the kit's
 * `DialogController`). Part of the viewer's chunk.
 */

import { attach, attachCurrent, createDerivedModel } from "@inline/reactive/solid"
import { ChevronIcon, CloseIcon, IconButton, MenuContent, Progress, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import * as stylex from "@stylexjs/stylex"
import { createMemo, Show, untrack } from "solid-js"
import { RevealController } from "../content/reveal"
import { shownPhotoUrl } from "../content/shown-photos"
import type { MediaSource } from "../content/sources"
import { MoreIcon } from "./ChatToolbar"
import { type MediaViewerModel, VideoPlayback, type ViewerItem } from "./media-viewer"
import { SWIPE_GAP } from "./viewer-swipe"
import type { ViewerZoom } from "./viewer-zoom"

const directionOf = (element: Element): "ltr" | "rtl" =>
  element.closest("[dir]")?.getAttribute("dir") === "rtl" ||
  element.ownerDocument.documentElement.getAttribute("dir") === "rtl"
    ? "rtl"
    : "ltr"

/** Not the empty stage: a press on these never closes the viewer. */
const CONTENT = "[data-viewer-content], button"
const onStage = (event: Event) => event.target instanceof Element && event.target.closest(CONTENT) === null

export function MediaViewer(props: { model: MediaViewerModel }) {
  const onKeyDown = (event: KeyboardEvent & { currentTarget: HTMLDialogElement }) => {
    // Shift types "+" on many keyboards.
    if (event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && event.key !== "+")) return
    if (event.target instanceof Element && event.target.closest("[role=menu]")) return
    // A focused video's own keys: the arrows seek.
    if (event.target instanceof Element && event.target.localName === "video") return
    if (event.key === " ") {
      if (event.target instanceof Element && event.target.closest("button, a")) return
      event.preventDefault()
      if (event.repeat) return
      // A video without one yet, or that cannot be played, has nothing to pause.
      if (props.model.current.peek()?.kind !== "video") return props.model.close()
      const video = event.currentTarget.querySelector("video")
      if (!video) return
      if (video.paused) void video.play().catch(() => undefined)
      else video.pause()
      return
    }
    if (props.model.key(event.key, directionOf(event.currentTarget))) event.preventDefault()
  }
  // The frame fills the window, so the dialog never sees a press outside its surface. A click closes
  // when it both starts and ends beside the media: letting go of a drag that began on it does not.
  let pressedStage = false
  const swipe = () => props.model.swipe.view.get()
  return (
    <dialog ref={attach(props.model.dialog.content)} onKeyDown={onKeyDown} {...stylex.attrs(styles.dialog)}>
      <div
        ref={attach(props.model.frame)}
        tabindex={-1}
        onPointerDown={(event) => {
          pressedStage = onStage(event)
        }}
        onPointerUp={(event) => {
          // A drag that ends on the media still clicks the stage, which holds both.
          if (!onStage(event)) pressedStage = false
        }}
        onClick={(event) => {
          if (pressedStage && onStage(event)) props.model.close()
          pressedStage = false
        }}
        {...sx(styles.frame, swipe().glides && styles.settles, swipe().y > 0 && dynamic.fade(1 - swipe().y / FADES_OVER))}
      >
        <div {...stylex.attrs(styles.bar)}>
          <Position model={props.model} />
          <div {...stylex.attrs(styles.barButtons)}>
            <Show when={props.model.actions.get().length > 0}>
              <IconButton
                label="More"
                icon={<MoreIcon />}
                aria-haspopup="menu"
                onClick={(event) => props.model.menu.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
                style={styles.button}
              />
            </Show>
            <IconButton label="Close" icon={<CloseIcon />} onClick={() => props.model.close()} style={styles.button} />
          </div>
        </div>
        <div ref={[attach(props.model.menu.target), attach(props.model.swipe.part)]} {...stylex.attrs(styles.stage)}>
          <StepButton model={props.model} step="previous" />
          <div {...sx(styles.track, swipe().glides && styles.glides, (swipe().x !== 0 || swipe().y !== 0) && dynamic.moved(swipe().x, swipe().y))}>
            <Current model={props.model} />
            <Beside model={props.model} />
          </div>
          <StepButton model={props.model} step="next" />
        </div>
      </div>
      <MenuContent menu={props.model.menu.menu} />
    </dialog>
  )
}

function Position(props: { model: MediaViewerModel }) {
  return (
    <p aria-live="polite" data-viewer-content="" {...stylex.attrs(styles.position)}>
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
        busy={!enabled()}
        onClick={() => (props.step === "next" ? props.model.next() : props.model.previous())}
        style={[styles.button, styles.step]}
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
      {(_key) => <MediaView source={source()!} item={item()!} zoom={props.model.zoom} save={props.model.save} />}
    </Show>
  )
}

/** The picture of the one a finger is bringing in. It is not the viewer's own until it is there. */
function Beside(props: { model: MediaViewerModel }) {
  return (
    <Show when={props.model.beside.get()} keyed>
      {({ item, source, by }) => {
        const url = () => {
          const state = source?.state.get()
          return (state?.status === "ready" ? state.url : undefined) ?? shownPhotoUrl((item.photo ?? item.video?.thumbnail)?.id)
        }
        return (
          <div aria-hidden="true" {...sx(styles.media, styles.beside, by === 1 ? dynamic.after(SWIPE_GAP) : dynamic.before(SWIPE_GAP))}>
            <div {...sx(styles.box, item.width > 0 && item.height > 0 && dynamic.box(item.width, item.height))}>
              <Show when={url()}>{(src) => <img src={src()} alt="" decoding="sync" {...stylex.attrs(styles.layer)} />}</Show>
            </div>
          </div>
        )
      }}
    </Show>
  )
}

function MediaView(props: { source: MediaSource; item: ViewerItem; zoom: ViewerZoom; save: () => (() => void) | undefined }) {
  const label = () => (props.item.kind === "video" ? "Video" : "Photo")
  const url = createMemo(() => {
    const state = props.source.state.get()
    return state.status === "ready" ? state.url : undefined
  })
  const pending = () => {
    const state = props.source.state.get()
    return state.status === "pending" ? state : undefined
  }
  // The photo, or the video's poster, as the chat shows it now, drawn at the final size until there is more to see.
  const placeholder = untrack(() => shownPhotoUrl((props.item.kind === "photo" ? props.item.photo : props.item.video?.thumbnail)?.id))
  const reveal = createDerivedModel(() => {
    const next = url()
    return untrack(() => new RevealController({ url: props.item.kind === "photo" ? next : undefined }))
  })
  const failed = () => props.source.state.get().status === "failed" || reveal().status.get() === "failed"
  const isPhoto = () => props.item.kind === "photo"
  const view = () => props.zoom.view.get()
  const zoomed = () => isPhoto() && view().scale > 1
  const playback = createDerivedModel(() => {
    const { source } = props
    return untrack(() => new VideoPlayback(source))
  })
  const retry = () => {
    props.source.retry()
    reveal().retry()
  }
  return (
    <div {...stylex.attrs(styles.media)}>
      <Show
        when={!failed()}
        fallback={
          <div data-viewer-content="" {...stylex.attrs(styles.failed)}>
            <p {...stylex.attrs(styles.failedText)}>{`This ${label().toLowerCase()} couldn't be loaded.`}</p>
            <button type="button" onClick={retry} {...stylex.attrs(styles.retry)}>
              Try Again
            </button>
          </div>
        }
      >
        <div
          ref={attach<HTMLDivElement>(untrack(isPhoto) ? props.zoom.part : null)}
          data-viewer-content=""
          {...sx(
            styles.box,
            props.item.width > 0 && props.item.height > 0 && dynamic.box(props.item.width, props.item.height),
            isPhoto() && styles.zoomable,
            isPhoto() && view().glides && styles.glides,
            zoomed() && styles.zoomed,
            zoomed() && dynamic.zoom(view().x, view().y, view().scale),
          )}
        >
          <Show when={placeholder !== undefined && !(isPhoto() ? reveal().status.get() === "loaded" : playback().started.get())}>
            <img src={placeholder} alt="" aria-hidden="true" decoding="sync" {...stylex.attrs(styles.layer)} />
          </Show>
          <Show when={reveal().url !== undefined ? reveal() : undefined} keyed>
            {(reveal) => (
              <img
                ref={attach<HTMLImageElement>(reveal.part)}
                alt={label()}
                // Shown only once decoded, and then in the same frame the placeholder goes.
                decoding="sync"
                {...sx(styles.layer, reveal.status.get() !== "loaded" && styles.waiting)}
              />
            )}
          </Show>
          <Show when={props.item.kind === "video" && !playback().unplayable.get() ? url() : undefined}>
            {(url) => (
              <video
                ref={attachCurrent<HTMLVideoElement>(() => playback().part)}
                src={url()}
                controls
                autoplay
                playsinline
                aria-label={label()}
                {...stylex.attrs(styles.layer)}
              />
            )}
          </Show>
          <Show when={playback().unplayable.get() ? url() : undefined}>
            {(url) => (
              <div role="status" {...stylex.attrs(styles.layer, styles.failed)}>
                <p {...stylex.attrs(styles.failedText)}>This browser can't play this video.</p>
                {/* A link of the server's cannot be saved from here: the message's Save fetches it. */}
                <Show
                  when={props.save()}
                  fallback={
                    <a href={url()} download="video.mp4" {...stylex.attrs(styles.retry, styles.download)}>
                      Download
                    </a>
                  }
                >
                  {(save) => (
                    <button type="button" onClick={() => save()()} {...stylex.attrs(styles.retry)}>
                      Download
                    </button>
                  )}
                </Show>
              </div>
            )}
          </Show>
          <Show when={pending()}>
            {(current) => (
              <span {...stylex.attrs(styles.progress, placeholder !== undefined && styles.progressLate)}>
                <Progress
                  variant="spinner"
                  label={`Loading ${label().toLowerCase()}`}
                  {...(current().progress !== undefined ? { value: current().progress } : {})}
                />
              </span>
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}

const TOUCH = "@media (pointer: coarse)"
/** Pulled down this far, the chat behind shows as it is. */
const FADES_OVER = 500

const appear = stylex.keyframes({ from: { opacity: 0 }, to: { opacity: 1 } })

const styles = stylex.create({
  dialog: {
    inlineSize: "100vw",
    blockSize: "100dvh",
    maxInlineSize: "100vw",
    maxBlockSize: "100dvh",
    margin: 0,
    padding: 0,
    borderWidth: 0,
    // Focus rests on the viewer itself when its menu closes: a ring round the whole window says nothing.
    outlineStyle: "none",
    backgroundColor: "transparent",
    // Dark in both appearances (the Mac's Quick Look): the kit's tokens resolve to their dark values here.
    colorScheme: "dark",
    color: color.label,
    // The one raw value: a viewer's backdrop is darker than any dialog's (`color.backdrop`).
    "::backdrop": {
      // For a finger the frame is the backdrop, all black: it fades as the photo is pulled away.
      backgroundColor: { default: "rgb(0 0 0 / 0.88)", [TOUCH]: "transparent" },
    },
  },
  frame: {
    outlineStyle: "none",
    display: "flex",
    flexDirection: "column",
    boxSizing: "border-box",
    blockSize: "100%",
    backgroundColor: { default: "transparent", [TOUCH]: "rgb(0 0 0)" },
    // Sides of the screen, not of the text.
    paddingTop: covered.top,
    paddingRight: covered.right,
    paddingBottom: covered.bottom,
    paddingLeft: covered.left,
    fontFamily: font.familySystem,
  },
  settles: { transitionProperty: "background-color", transitionDuration: motion.durationNormal },
  bar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.md,
    flexShrink: 0,
    paddingBlock: space.sm,
    paddingInline: space.md,
  },
  barButtons: { display: "flex", gap: space.xs },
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
    paddingInline: { default: space.sm, [TOUCH]: 0 },
    paddingBlockEnd: { default: space.lg, [TOUCH]: 0 },
    // Its own swipes and pinches, not the page's.
    touchAction: "none",
  },
  track: { position: "relative", display: "flex", flexGrow: 1, minInlineSize: 0, blockSize: "100%" },
  beside: { position: "absolute", insetBlock: 0, inlineSize: "100%" },
  stepSpace: {
    display: { default: "block", [TOUCH]: "none" },
    inlineSize: 28,
    flexShrink: 0,
  },
  button: {
    color: color.label,
    flexShrink: 0,
  },
  // A finger swipes. They stay for a screen reader, whose swipes are its own.
  step: {
    position: { default: null, [TOUCH]: "absolute" },
    clipPath: { default: null, [TOUCH]: "inset(50%)" },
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
    containerType: "size",
    // A photo that is zoomed in stays between the bar and the buttons.
    overflow: "hidden",
  },
  // Sized from the item (`dynamic.box`), so nothing moves when the media arrives.
  box: { position: "relative", flexShrink: 0, inlineSize: "100%", blockSize: "100%" },
  // Its own pinch and pan, not the page's.
  zoomable: { cursor: "zoom-in", touchAction: "none" },
  zoomed: { cursor: { default: "grab", ":active": "grabbing" } },
  glides: { transitionProperty: "transform", transitionDuration: motion.durationNormal, transitionTimingFunction: motion.easeOut },
  layer: { position: "absolute", inset: 0, inlineSize: "100%", blockSize: "100%", objectFit: "contain" },
  waiting: { opacity: 0 },
  progress: { position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" },
  // Over a photo already on screen only a slow load says so; a quick one would flash it.
  progressLate: { animationName: appear, animationDuration: "1ms", animationDelay: "500ms", animationFillMode: "backwards" },
  failed: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
  },
  download: { textDecoration: "none" },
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

const dynamic = stylex.create({
  /** The media's own size, or the largest that fits the stage at its ratio. */
  box: (width: number, height: number) => ({
    inlineSize: `min(${width}px, 100cqw, calc(100cqh * ${width / height}))`,
    blockSize: "auto",
    aspectRatio: `${width} / ${height}`,
  }),
  moved: (x: number, y: number) => ({ transform: `translate(${x}px, ${y}px)` }),
  after: (gap: number) => ({ insetInlineStart: `calc(100% + ${gap}px)` }),
  before: (gap: number) => ({ insetInlineEnd: `calc(100% + ${gap}px)` }),
  fade: (left: number) => ({ backgroundColor: { default: null, [TOUCH]: `rgb(0 0 0 / ${Math.max(0, left)})` } }),
  zoom: (x: number, y: number, scale: number) => ({ transform: `translate(${x}px, ${y}px) scale(${scale})` }),
})
