/**
 * Photos, videos, GIFs, stickers, block images, albums, documents and voice
 * notes. Every box has its final size from the model before a byte loads:
 * width from the model, height from its aspect ratio (so a narrow column
 * scales it down without reflow later). The blurred preview paints from the
 * row's bytes at once; the image fades in after it decodes, inside the same
 * box. Loading and failing never change the box.
 *
 * Elements are handed to their controllers with `attach`, once. Where the
 * controller can change while the view stays (a new source for the box, a
 * new reveal for a new URL, a new player), the element is keyed on it
 * (`<Show keyed>`), so the old one lets go and the new one takes a fresh
 * element. Sources and reveals are identity-stable, so this happens only
 * when they really change.
 */

import * as stylex from "@stylexjs/stylex"
import {
  type AlbumLayout,
  type Box,
  type DocumentRowModel,
  type ImageNode,
  type VisualMediaModel,
  type VoiceRowModel,
  formatDuration,
} from "@inline/chat-ui"
import type { MediaContent, PhotoInfo } from "@inline/core-protocol"
import { attach, createDerivedModel } from "@inline/reactive/solid"
import { IconButton, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import { type Accessor, createMemo, For, Show, untrack } from "solid-js"
import { displayFileName, splitFileName } from "./file-name"
import type { GifPlaybackController } from "./gif-playback"
import { DownloadIcon, FileKindIcon, ImageOffIcon, PauseIcon, PlayIcon, RetryIcon } from "./icons"
import { RevealController, type RevealStatus } from "./reveal"
import type { RowContent } from "./row-content"
import {
  constantSource,
  type ElementPart,
  type MediaOwner,
  type MediaSource,
  type MediaSourceState,
  type UploadSource,
} from "./sources"
import { showsUpload } from "./upload"
import { UploadOverlay } from "./UploadOverlay"
import { VoicePlayerController } from "./voice-player"

const MEDIA_RADIUS = "13px" // mediaMetrics.cornerRadius

// ---------------------------------------------------------------------------
// The layered box: preview, image, overlays

const pendingSource: MediaSource = constantSource({ status: "pending" })

const noPart: ElementPart = { attach: () => () => {} }
const holdParts = new WeakMap<ElementPart, WeakMap<ElementPart, ElementPart>>()

/**
 * One part that hands the media box to every source shown in it (a GIF's
 * thumbnail and its video), so the media layer holds them while the box is
 * on the page. Cached per pair, so the box is keyed on a stable object.
 */
const holdPart = (first: MediaSource | undefined, second?: MediaSource): ElementPart => {
  const a = first?.part
  const b = second?.part
  if (!a || !b) return a ?? b ?? noPart
  let byFirst = holdParts.get(a)
  if (!byFirst) {
    byFirst = new WeakMap()
    holdParts.set(a, byFirst)
  }
  let part = byFirst.get(b)
  if (!part) {
    part = {
      attach: (element) => {
        const releaseA = a.attach(element)
        const releaseB = b.attach(element)
        return () => {
          releaseB()
          releaseA()
        }
      },
    }
    byFirst.set(b, part)
  }
  return part
}

const readyUrl = (state: MediaSourceState): string | undefined => (state.status === "ready" ? state.url : undefined)

type RevealInput = {
  ctx: RowContent
  /** Model key, for debug hooks. */
  mediaKey: string
  photo: PhotoInfo | undefined
  box: Box
  /** The message the photo belongs to, when it is the message's own media. */
  owner?: MediaOwner | undefined
  thumbnail?: boolean
}

type RevealedImage = {
  /** The media layer's source: hand the box to its `part`. */
  readonly source: Accessor<MediaSource>
  /** A new controller for each URL. */
  readonly reveal: Accessor<RevealController>
  /** The media layer's status and the element's, combined. */
  readonly status: Accessor<RevealStatus>
  retry(): void
}

/** A photo's source and its reveal: the status combines the media layer's and the element's. */
function createRevealedImage(input: () => RevealInput): RevealedImage {
  // The media layer returns the same source for the same input, so this stops here when nothing it uses changed.
  const source = createMemo(() => {
    const { ctx, photo, box, owner, thumbnail } = input()
    return photo ? ctx.env.sources.photo(photo, box, owner, thumbnail) : pendingSource
  })
  const url = createMemo(() => readyUrl(source().state.get()))
  const reveal = createDerivedModel(() => {
    const next = url()
    // Built from the URL alone; the rest is read once per URL.
    return untrack(() => {
      const { ctx, mediaKey } = input()
      const debug = ctx.env.debug?.onMediaStatus
      return new RevealController({
        url: next,
        loaded: ctx.env.loaded,
        ...(debug ? { onStatus: (status: RevealStatus) => debug(ctx.rowId, mediaKey, status) } : {}),
      })
    })
  })
  return {
    source,
    reveal,
    status: () => (source().state.get().status === "failed" ? "failed" : reveal().status.get()),
    retry: () => {
      source().retry()
      reveal().retry()
    },
  }
}

/** The upload of a send from this device, while the row is sending or failed, with the row's state. */
function createUpload(ctx: () => RowContent, owner: () => MediaOwner | undefined) {
  return createMemo((): { source: UploadSource; state: MediaOwner["state"] } | undefined => {
    const current = owner()
    if (!current || !showsUpload(current.state)) return undefined
    const source = ctx().env.sources.upload?.(current)
    return source ? { source, state: current.state } : undefined
  })
}

/** The preview and image layers, absolutely filling their box. */
function ImageLayers(props: {
  ctx: RowContent
  preview: Uint8Array | undefined
  reveal: RevealController
  status: RevealStatus
  fit: "cover" | "contain"
  label?: string | undefined
}) {
  return (
    <>
      <Show when={props.ctx.env.previews.part(props.preview)} keyed>
        {(part) => <span ref={attach<HTMLSpanElement>(part)} aria-hidden="true" {...stylex.attrs(styles.layer, styles.preview)} />}
      </Show>
      <Show when={props.reveal.url !== undefined ? props.reveal : undefined} keyed>
        {(reveal) => (
          <img
            ref={attach<HTMLImageElement>(reveal.part)}
            alt={props.label ?? ""}
            draggable="false"
            decoding="async"
            {...stylex.attrs(
              styles.layer,
              props.fit === "contain" ? styles.contain : styles.cover,
              styles.image,
              props.status === "loaded" && styles.shown,
              reveal.instant && styles.instant,
            )}
          />
        )}
      </Show>
    </>
  )
}

function RetryOverlay(props: { onRetry: () => void }) {
  return (
    <button
      type="button"
      aria-label="Couldn’t load. Try again"
      title="Couldn’t load. Try again"
      onClick={(event) => {
        event.stopPropagation()
        props.onRetry()
      }}
      {...stylex.attrs(styles.retry)}
    >
      <RetryIcon />
    </button>
  )
}

const boxStyle = (box: Box) => dynamic.box(box.width, box.height)

/**
 * A photo in a box of known size with no interaction of its own, for use
 * inside links and cards (link previews, document thumbnails). A failed load
 * leaves the preview; the retry affordance belongs to standalone media.
 */
export function PhotoBox(props: {
  ctx: RowContent
  mediaKey: string
  photo: PhotoInfo | undefined
  preview: Uint8Array | undefined
  box: Box
  /** `aspect`: the width, and the height from the ratio (scales in a narrow column). `fixed`: both. */
  sizing: "aspect" | "fixed"
  radius?: "media" | "small" | "none"
  children?: JSX.Element
}) {
  const image = createRevealedImage(() => ({ ctx: props.ctx, mediaKey: props.mediaKey, photo: props.photo, box: props.box }))
  return (
    <Show when={holdPart(image.source())} keyed>
      {(part) => (
        <span
          ref={attach<HTMLSpanElement>(part)}
          data-media-box={props.mediaKey}
          {...sx(
            styles.box,
            props.sizing === "fixed" ? dynamic.fixed(props.box.width, props.box.height) : boxStyle(props.box),
            props.radius === "small" ? styles.roundedSmall : props.radius === "none" ? null : styles.rounded,
            styles.surface,
          )}
        >
          <ImageLayers ctx={props.ctx} preview={props.preview} reveal={image.reveal()} status={image.status()} fit="cover" />
          {props.children}
        </span>
      )}
    </Show>
  )
}

/** The play glyph over a video thumbnail. */
export function PlayBadge() {
  return (
    <span aria-hidden="true" {...stylex.attrs(styles.play)}>
      <PlayIcon size={18} />
    </span>
  )
}

// ---------------------------------------------------------------------------
// Photo, video, GIF, sticker

export function VisualMedia(props: {
  media: VisualMediaModel
  ctx: RowContent
  /** The message this media belongs to (`RowContent.mediaOwner`); without it the layer cannot ask the core. */
  owner?: MediaOwner | undefined
  /** An album tile: fill the tile the grid places, with no corners of its own (the grid rounds its outer ones). */
  fill?: boolean
}) {
  const label = () =>
    props.media.sticker ? "Sticker" : props.media.kind === "photo" ? "Photo" : props.media.kind === "gif" ? "GIF" : "Video"
  const image = createRevealedImage(() => ({
    ctx: props.ctx,
    mediaKey: props.media.key,
    photo: props.media.photo,
    box: props.media.box,
    owner: props.owner,
    thumbnail: props.media.kind !== "photo",
  }))
  const gifSource = createMemo(() =>
    props.media.kind === "gif" && props.media.video ? props.ctx.env.sources.video(props.media.video, props.owner) : undefined,
  )
  const upload = createUpload(
    () => props.ctx,
    () => props.owner,
  )
  const open = () => {
    const onOpenMedia = props.ctx.env.handlers.onOpenMedia
    const media = props.media
    onOpenMedia?.({ rowId: props.ctx.rowId, key: media.key, kind: media.kind, photo: media.photo, video: media.video })
  }
  return (
    <Show when={holdPart(image.source(), gifSource())} keyed>
      {(part) => (
        <div
          ref={attach<HTMLDivElement>(part)}
          data-media-box={props.media.key}
          data-media-kind={props.media.kind}
          {...sx(
            styles.box,
            props.fill ? styles.fill : boxStyle(props.media.box),
            !props.media.sticker && !props.fill && styles.rounded,
            !props.media.noBubble && styles.surface,
          )}
        >
          <button
            type="button"
            aria-label={props.media.durationText ? `${label()}, ${props.media.durationText}` : label()}
            disabled={!props.ctx.env.handlers.onOpenMedia}
            onClick={open}
            {...stylex.attrs(styles.cover, styles.hit)}
          >
            <ImageLayers
              ctx={props.ctx}
              preview={props.media.preview}
              reveal={image.reveal()}
              status={image.status()}
              fit={props.media.sticker ? "contain" : "cover"}
            />
            <Show when={gifSource()}>{(source) => <GifLayer ctx={props.ctx} source={source()} />}</Show>
            {props.media.kind === "video" && !upload() && (
              <span aria-hidden="true" {...stylex.attrs(styles.play)}>
                <PlayIcon size={18} />
              </span>
            )}
            {props.media.durationText && (
              <span aria-hidden="true" {...stylex.attrs(styles.badge)}>
                {props.media.durationText}
              </span>
            )}
            {props.media.kind === "gif" && (
              <span aria-hidden="true" {...stylex.attrs(styles.badge)}>
                GIF
              </span>
            )}
          </button>
          <Show when={upload()} fallback={image.status() === "failed" && <RetryOverlay onRetry={image.retry} />}>
            {(upload) => (
              <UploadOverlay upload={upload().source} state={upload().state} variant="media" noun={label().toLowerCase()} />
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}

/** Hands a GIF's video to its reveal and to GIF playback. */
const gifPart =
  (reveal: RevealController, gif: GifPlaybackController) =>
  (element: HTMLVideoElement): (() => void) => {
    const stopReveal = reveal.part.attach(element)
    const stopPlayback = gif.part.attach(element)
    return () => {
      stopPlayback()
      stopReveal()
    }
  }

/** A GIF's muted, looping video over its thumbnail. Not mounted under reduced motion. */
function GifLayer(props: { ctx: RowContent; source: MediaSource }) {
  const url = createMemo(() => readyUrl(props.source.state.get()))
  const reveal = createDerivedModel(() => {
    const next = url()
    return untrack(() => new RevealController({ url: next, kind: "video", loaded: props.ctx.env.loaded }))
  })
  return (
    <Show when={reveal().url !== undefined && props.ctx.env.gif.animate ? reveal() : undefined} keyed>
      {(reveal) => (
        <video
          ref={attach(gifPart(reveal, props.ctx.env.gif))}
          muted
          loop
          playsinline
          preload="metadata"
          aria-hidden="true"
          tabindex={-1}
          {...sx(
            styles.layer,
            styles.cover,
            styles.image,
            reveal.status.get() === "loaded" && styles.shown,
            reveal.instant && styles.instant,
          )}
        />
      )}
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Block images and albums

export function BlockImage(props: { image: ImageNode; ctx: RowContent; fixed?: boolean; index?: number }) {
  const canOpen = () => props.ctx.env.handlers.onOpenMedia !== undefined && props.image.state === "ready"
  const revealed = createRevealedImage(() => ({
    ctx: props.ctx,
    mediaKey: props.image.key,
    photo: props.image.state === "ready" ? props.image.photo : undefined,
    box: props.image.box,
  }))
  const open = () => {
    const onOpenMedia = props.ctx.env.handlers.onOpenMedia
    const image = props.image
    if (!onOpenMedia || image.state !== "ready") return
    onOpenMedia({
      rowId: props.ctx.rowId,
      key: image.key,
      kind: "image",
      photo: image.photo,
      video: undefined,
      ...(props.index !== undefined ? { index: props.index } : {}),
    })
  }
  return (
    <Show when={holdPart(revealed.source())} keyed>
      {(part) => (
        <div
          ref={attach<HTMLDivElement>(part)}
          data-media-box={props.image.key}
          data-media-kind="image"
          {...sx(
            styles.box,
            props.fixed ? dynamic.fixed(props.image.box.width, props.image.box.height) : boxStyle(props.image.box),
            styles.rounded,
            styles.surface,
          )}
        >
          {props.image.state === "unavailable" ? (
            <span role="img" aria-label={props.image.alt ?? "Image unavailable"} {...stylex.attrs(styles.cover, styles.unavailable)}>
              <ImageOffIcon />
            </span>
          ) : (
            <button type="button" aria-label={props.image.alt ?? "Image"} disabled={!canOpen()} onClick={open} {...stylex.attrs(styles.cover, styles.hit)}>
              <ImageLayers
                ctx={props.ctx}
                preview={props.image.preview}
                reveal={revealed.reveal()}
                status={revealed.status()}
                fit="cover"
                label={props.image.alt || undefined}
              />
            </button>
          )}
          {revealed.status() === "failed" && <RetryOverlay onRetry={revealed.retry} />}
        </div>
      )}
    </Show>
  )
}

export function Album(props: { images: readonly ImageNode[]; layout: AlbumLayout; ctx: RowContent }) {
  return (
    <div role="group" aria-label={`Album, ${props.images.length} images`} {...stylex.attrs(styles.albumScroller)}>
      <div {...sx(styles.albumStrip, dynamic.fixed(props.layout.width, props.layout.height))}>
        <For each={props.images} keyed={(image) => image.key}>
          {(image, index) => (
            <Show when={props.layout.items[index()]}>
              {(item) => (
                <BlockImage
                  image={{ ...image(), box: { width: item().width, height: item().height } }}
                  ctx={props.ctx}
                  fixed
                  index={index()}
                />
              )}
            </Show>
          )}
        </For>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Document row

const thumbnailBox: Box = { width: 70, height: 70 }

export function DocumentRow(props: {
  model: DocumentRowModel & { readonly key: string }
  raw: MediaContent
  ctx: RowContent
  owner?: MediaOwner | undefined
}) {
  const displayName = () => displayFileName(props.model.name)
  const name = createMemo(() => splitFileName(props.model.name))
  const thumbnail = () =>
    props.raw.kind === "document" && props.model.hasThumbnail ? props.raw.document.thumbnail : undefined
  const outgoing = () => props.ctx.tone === "outgoing"
  const revealed = createRevealedImage(() => ({
    ctx: props.ctx,
    mediaKey: `${props.model.key}:thumbnail`,
    photo: thumbnail(),
    box: thumbnailBox,
    owner: props.owner,
    thumbnail: true,
  }))
  const upload = createUpload(
    () => props.ctx,
    () => props.owner,
  )
  return (
    <Show when={holdPart(revealed.source())} keyed>
      {(part) => (
        <div
          ref={attach<HTMLDivElement>(part)}
          data-media-box={props.model.key}
          data-media-kind="document"
          {...sx(styles.documentRow, dynamic.documentHeight(props.model.height, props.model.minWidth))}
        >
          <Show
            when={thumbnail()}
            fallback={
              <Show
                when={upload()}
                fallback={
                  <span aria-hidden="true" {...sx(styles.fileIcon, outgoing() && styles.fileIconOutgoing)}>
                    <FileKindIcon icon={props.model.icon} />
                  </span>
                }
              >
                {(upload) => <UploadOverlay upload={upload().source} state={upload().state} variant="file" noun="file" />}
              </Show>
            }
          >
            <span {...stylex.attrs(styles.box, styles.documentThumbnail)}>
              <ImageLayers ctx={props.ctx} preview={undefined} reveal={revealed.reveal()} status={revealed.status()} fit="cover" />
              <Show when={upload()} fallback={revealed.status() === "failed" && <RetryOverlay onRetry={revealed.retry} />}>
                {(upload) => <UploadOverlay upload={upload().source} state={upload().state} variant="media" noun="file" />}
              </Show>
            </span>
          </Show>
          <span {...stylex.attrs(styles.documentText)}>
            <span title={displayName()} dir="auto" {...stylex.attrs(styles.fileName)}>
              <span {...stylex.attrs(styles.fileHead)}>{name().head}</span>
              {name().tail && <span {...stylex.attrs(styles.fileTail)}>{name().tail}</span>}
            </span>
            <span {...sx(styles.fileMeta, outgoing() ? styles.onAccentSecondary : styles.secondary)}>
              {props.model.sizeText}
            </span>
          </span>
          <IconButton
            label={`Download ${displayName()}`}
            icon={<DownloadIcon />}
            size="small"
            disabled={!props.ctx.env.handlers.onDownload}
            onClick={() => props.ctx.env.handlers.onDownload?.({ rowId: props.ctx.rowId, media: props.raw })}
            style={outgoing() ? styles.onAccentControl : undefined}
          />
        </div>
      )}
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Voice note

export function VoiceRow(props: {
  model: VoiceRowModel & { readonly key: string }
  raw: MediaContent
  ctx: RowContent
  owner?: MediaOwner | undefined
}) {
  const source = createMemo(() => {
    const voice = props.raw.kind === "voice" ? props.raw.voice : undefined
    return voice ? props.ctx.env.sources.voice(voice, props.owner) : pendingSource
  })
  const sourceState = () => source().state.get()
  const url = createMemo(() => readyUrl(sourceState()))
  const player = createDerivedModel(() => {
    const next = url()
    // A new player for each URL; the duration and group are read once per URL.
    return untrack(() => new VoicePlayerController({ url: next, duration: props.model.duration, group: props.ctx.env.playback }))
  })
  const status = () => player().status.get()
  const position = () => player().position.get()
  const duration = () => player().duration.get()
  const playing = () => status() === "playing" || status() === "loading"
  const progress = () => (duration() > 0 ? Math.min(1, position() / duration()) : 0)
  const outgoing = () => props.ctx.tone === "outgoing"
  const failed = () => status() === "failed" || sourceState().status === "failed"
  const time = () => (playing() || position() > 0 ? formatDuration(position()) : props.model.durationText)

  const seekFromPointer: JSX.EventHandler<HTMLSpanElement, PointerEvent> = (event) => {
    if (!player().canPlay) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    const fraction = rtl ? (rect.right - event.clientX) / rect.width : (event.clientX - rect.left) / rect.width
    player().seek(fraction)
  }
  const seekFromKey: JSX.EventHandler<HTMLSpanElement, KeyboardEvent> = (event) => {
    if (!player().canPlay) return
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    const step = event.key === "ArrowRight" ? (rtl ? -0.05 : 0.05) : event.key === "ArrowLeft" ? (rtl ? 0.05 : -0.05) : 0
    if (event.key === "Home") player().seek(0)
    else if (event.key === "End") player().seek(1)
    else if (step !== 0) player().seek(progress() + step)
    else return
    event.preventDefault()
  }

  return (
    <Show when={holdPart(source())} keyed>
      {(part) => (
        <div
          ref={attach<HTMLDivElement>(part)}
          data-media-box={props.model.key}
          data-media-kind="voice"
          {...sx(styles.voiceRow, dynamic.fixed(props.model.width, props.model.height))}
        >
          <button
            type="button"
            aria-label={failed() ? "Couldn’t play. Try again" : playing() ? "Pause voice message" : "Play voice message"}
            disabled={!player().canPlay && !failed()}
            onClick={() => {
              if (failed()) {
                source().retry()
                player().play()
              } else {
                player().toggle()
              }
            }}
            {...sx(styles.voiceButton, outgoing() && styles.voiceButtonOutgoing)}
          >
            {failed() ? <RetryIcon /> : playing() ? <PauseIcon size={14} /> : <PlayIcon size={14} />}
          </button>
          <span
            role="slider"
            tabindex={player().canPlay ? 0 : -1}
            aria-label="Playback position"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration())}
            aria-valuenow={Math.round(position())}
            aria-valuetext={`${formatDuration(position())} of ${formatDuration(duration())}`}
            onPointerDown={seekFromPointer}
            onKeyDown={seekFromKey}
            {...stylex.attrs(styles.waveform)}
          >
            <Waveform bars={props.model.bars} progress={progress()} outgoing={outgoing()} />
          </span>
          <span {...sx(styles.voiceTime, outgoing() ? styles.onAccentSecondary : styles.secondary)}>{time()}</span>
          {/* Keyed on the player: each player takes its own element. */}
          <Show when={player()} keyed>
            {(player) => <audio ref={attach<HTMLAudioElement>(player.part)} preload="none" />}
          </Show>
        </div>
      )}
    </Show>
  )
}

/** 48 bars as SVG rectangles: no per-bar styles, the played part in the accent. */
function Waveform(props: { bars: readonly number[]; progress: number; outgoing: boolean }) {
  const played = () => Math.round(props.progress * props.bars.length)
  return (
    <svg
      viewBox={`0 0 ${props.bars.length * 3} 24`}
      preserveAspectRatio="none"
      aria-hidden="true"
      {...stylex.attrs(styles.waveSvg)}
    >
      {/* Bars are positional. */}
      <For each={props.bars} keyed={false}>
        {(bar, index) => {
          const height = () => Math.max(2, bar() * 24)
          return (
            <rect
              x={index * 3}
              y={(24 - height()) / 2}
              width={2}
              height={height()}
              rx={1}
              {...sx(
                props.outgoing
                  ? index < played()
                    ? styles.barOutgoingPlayed
                    : styles.barOutgoing
                  : index < played()
                    ? styles.barPlayed
                    : styles.bar,
              )}
            />
          )
        }}
      </For>
    </svg>
  )
}

// ---------------------------------------------------------------------------

/** Wraps media so the row's content slot keeps a consistent gap. */
export function MediaFrame(props: { children: JSX.Element }) {
  return <div {...stylex.attrs(styles.frame)}>{props.children}</div>
}

const styles = stylex.create({
  fill: { inlineSize: "100%", blockSize: "100%", maxInlineSize: "none" },
  frame: { display: "flex", flexDirection: "column", gap: space.xs, minInlineSize: 0 },
  box: {
    position: "relative",
    display: "block",
    flexShrink: 0,
    maxInlineSize: "100%",
    overflow: "hidden",
    boxSizing: "border-box",
    isolation: "isolate",
  },
  rounded: { borderRadius: MEDIA_RADIUS },
  roundedSmall: { borderRadius: radius.small },
  surface: { backgroundColor: `color-mix(in srgb, ${color.label} 8%, transparent)` },
  layer: { position: "absolute", inset: 0, inlineSize: "100%", blockSize: "100%" },
  preview: {
    backgroundSize: "cover",
    backgroundPosition: "center",
    filter: "blur(12px)",
    transform: "scale(1.12)",
  },
  cover: { position: "absolute", inset: 0, inlineSize: "100%", blockSize: "100%", objectFit: "cover" },
  contain: { objectFit: "contain" },
  image: {
    opacity: 0,
    transitionProperty: "opacity",
    transitionDuration: motion.durationSlow,
    transitionTimingFunction: motion.easeOut,
  },
  shown: { opacity: 1 },
  instant: { transitionDuration: "0ms" },
  hit: {
    display: "block",
    margin: 0,
    padding: 0,
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    cursor: { default: "zoom-in", ":disabled": "default" },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
    borderRadius: "inherit",
  },
  retry: {
    position: "absolute",
    insetBlockStart: "50%",
    insetInlineStart: "50%",
    transform: "translate(-50%, -50%)",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: "32px",
    blockSize: "32px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: `color-mix(in srgb, ${color.windowBackground} 80%, transparent)`,
    color: color.label,
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  play: {
    position: "absolute",
    insetBlockStart: "50%",
    insetInlineStart: "50%",
    transform: "translate(-50%, -50%)",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: "40px",
    blockSize: "40px",
    paddingInlineStart: "2px",
    boxSizing: "border-box",
    borderRadius: radius.pill,
    backgroundColor: "rgb(0 0 0 / 0.45)",
    color: color.onAccent,
    pointerEvents: "none",
  },
  badge: {
    position: "absolute",
    insetBlockStart: space.sm,
    insetInlineStart: space.sm,
    paddingInline: space.sm,
    paddingBlock: "1px",
    borderRadius: radius.pill,
    backgroundColor: "rgb(0 0 0 / 0.5)",
    color: color.onAccent,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightMedium,
    lineHeight: "14px",
    fontVariantNumeric: "tabular-nums",
    pointerEvents: "none",
  },
  unavailable: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    color: color.secondaryLabel,
  },
  albumScroller: {
    maxInlineSize: "100%",
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "thin",
    overscrollBehaviorX: "contain",
  },
  albumStrip: { display: "flex", gap: "6px" },
  documentRow: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    maxInlineSize: "100%",
    boxSizing: "border-box",
  },
  documentThumbnail: { inlineSize: "70px", blockSize: "70px", borderRadius: "8px" },
  fileIcon: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "36px",
    blockSize: "36px",
    borderRadius: radius.pill,
    backgroundColor: color.accent,
    color: color.onAccent,
  },
  fileIconOutgoing: { backgroundColor: color.onAccent, color: color.accent },
  documentText: { display: "flex", flexDirection: "column", flexGrow: 1, minInlineSize: 0, gap: "1px" },
  fileName: {
    display: "flex",
    minInlineSize: 0,
    fontSize: font.sizeBody,
    fontWeight: font.weightMedium,
    lineHeight: "16px",
    whiteSpace: "nowrap",
  },
  fileHead: { overflow: "hidden", textOverflow: "ellipsis", minInlineSize: 0 },
  fileTail: { flexShrink: 0 },
  fileMeta: { fontSize: font.sizeCallout, lineHeight: "15px", fontVariantNumeric: "tabular-nums" },
  secondary: { color: color.secondaryLabel },
  onAccentSecondary: { color: `color-mix(in srgb, ${color.onAccent} 75%, transparent)` },
  onAccentControl: { color: color.onAccent },
  voiceRow: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    maxInlineSize: "100%",
    boxSizing: "border-box",
  },
  voiceButton: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "32px",
    blockSize: "32px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: color.accent,
    color: color.onAccent,
    cursor: { default: "pointer", ":disabled": "default" },
    opacity: { default: 1, ":disabled": 0.5 },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "2px",
  },
  voiceButtonOutgoing: { backgroundColor: color.onAccent, color: color.accent },
  waveform: {
    display: "block",
    flexGrow: 1,
    minInlineSize: 0,
    blockSize: "24px",
    cursor: "pointer",
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    touchAction: "none",
  },
  waveSvg: { display: "block", inlineSize: "100%", blockSize: "100%", transform: { default: null, ":dir(rtl)": "scaleX(-1)" } },
  bar: { fill: `color-mix(in srgb, ${color.label} 30%, transparent)` },
  barPlayed: { fill: color.accent },
  barOutgoing: { fill: `color-mix(in srgb, ${color.onAccent} 45%, transparent)` },
  barOutgoingPlayed: { fill: color.onAccent },
  voiceTime: { flexShrink: 0, fontSize: font.sizeCallout, fontVariantNumeric: "tabular-nums", minInlineSize: "32px" },
})

const dynamic = stylex.create({
  /** Width from the model; height follows the aspect ratio, so a narrower column scales the box. */
  box: (width: number, height: number) => ({ inlineSize: `${width}px`, aspectRatio: `${width} / ${height}` }),
  fixed: (width: number, height: number) => ({ inlineSize: `${width}px`, blockSize: `${height}px` }),
  documentHeight: (height: number, minWidth: number) => ({ blockSize: `${height}px`, minInlineSize: `${minWidth}px` }),
})
