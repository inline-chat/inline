/**
 * Photos, videos, GIFs, stickers, block images, albums and documents (voice
 * notes: `VoiceRow.tsx`). Every box has its final size from the model before a byte loads:
 * width from the model, height from its aspect ratio (so a narrow column
 * scales it down without reflow later). The blurred preview paints from the
 * row's bytes at once; the image fades in after it decodes, inside the same
 * box. Loading and failing never change the box.
 *
 * A message's photo, video or GIF fills the place the row gives it at the
 * bubble's edges, with the row's corners. It asks for its own width; words
 * can make the bubble wider, and the picture then stands whole in the middle
 * of its blurred preview.
 *
 * Elements are handed to their controllers with `attach`. A media box keeps
 * its element when its source changes (`attachCurrent`: the old source lets
 * go, the new one takes the same box), so nothing inside it is rebuilt. An
 * image for a new URL and a new voice player get a fresh element instead
 * (`<Show keyed>`): a new URL is a new image. Sources and reveals are
 * identity-stable, so either happens only when they really change.
 */

import * as stylex from "@stylexjs/stylex"
import {
  type AlbumLayout,
  type Box,
  type DocumentRowModel,
  type ImageNode,
  type VisualMediaModel,
} from "@inline/chat-ui"
import type { MediaContent, PhotoInfo } from "@inline/core-protocol"
import { attach, attachCurrent, createDerivedModel } from "@inline/reactive/solid"
import { sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import { type Accessor, createMemo, For, Show, untrack } from "solid-js"
import { audioFileType } from "./audio-file"
import { AudioFileButton, AudioFileTime, AudioFileTimeline, createAudioFile } from "./AudioFile"
import { displayFileName, splitFileName } from "./file-name"
import type { GifPlaybackController } from "./gif-playback"
import { FileKindIcon, ImageOffIcon, PlayIcon, RetryIcon } from "./icons"
import { RevealController, type RevealStatus } from "./reveal"
import { minimal } from "../message/minimal.stylex"
import { quietTone } from "./RichText"
import type { RowContent } from "./row-content"
import { listShownPhoto } from "./shown-photos"
import {
  constantSource,
  type ElementPart,
  type MediaOwner,
  type MediaSource,
  type MediaSourceState,
  type UploadSource,
} from "./sources"
import { downloadSizeText, showsUpload } from "./transfer"
import { DownloadButton, DownloadOverlay, UploadOverlay } from "./TransferViews"

const MEDIA_RADIUS = "14px" // mediaMetrics.cornerRadius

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
  photo: PhotoInfo | undefined
  box: Box
  /** The message the photo belongs to, when it is the message's own media; else it is one of the row's embedded photos. */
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
    return photo ? ctx.env.sources.photo(photo, box, owner ?? ctx.embeddedOwner(), thumbnail) : pendingSource
  })
  const url = createMemo(() => readyUrl(source().state.get()))
  const reveal = createDerivedModel(() => {
    const next = url()
    // Built from the URL alone; the rest is read once per URL.
    return untrack(() => {
      const { ctx, photo, box } = input()
      return new RevealController({
        url: next,
        loaded: ctx.env.loaded,
        ...(photo ? { key: `photo:${photo.id}`, onShown: (shown: string) => listShownPhoto(photo.id, shown, box.width) } : {}),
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
  /** `whole`: all of the image, in the middle, in the shape of a `styles.framed` box. */
  fit: "cover" | "contain" | "whole"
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
            // A photo already loaded is in the first frame; decoding it aside would leave its box empty for one or more.
            decoding={reveal.instant ? "sync" : "async"}
            {...stylex.attrs(
              styles.layer,
              props.fit === "contain" ? styles.contain : styles.cover,
              props.fit === "whole" && styles.whole,
              styles.image,
              props.status === "loaded" && styles.shown,
              reveal.unfaded && styles.instant,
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
  /** `fill`: as wide as its place, with the box's ratio and at most 300px high. `fixed`: the box itself. */
  sizing: "fill" | "fixed"
  radius: "control" | "small" | "round" | "none"
  /** The message whose own media this is; without it, it is one of the row's embedded photos. */
  owner?: MediaOwner | undefined
  /** The photo is a video's thumbnail. */
  thumbnail?: boolean
  children?: JSX.Element
}) {
  const image = createRevealedImage(() => ({
    ctx: props.ctx,
    photo: props.photo,
    box: props.box,
    owner: props.owner,
    thumbnail: props.thumbnail === true,
  }))
  return (
    <span
      ref={attachCurrent<HTMLSpanElement>(() => holdPart(image.source()))}
      data-media-box={props.mediaKey}
      {...sx(
        styles.box,
        props.sizing === "fixed" ? dynamic.fixed(props.box.width, props.box.height) : dynamic.fill(props.box.width, props.box.height),
        props.radius === "none" ? null : boxRadii[props.radius],
        styles.surface,
      )}
    >
      <ImageLayers ctx={props.ctx} preview={props.preview} reveal={image.reveal()} status={image.status()} fit="cover" />
      {props.children}
    </span>
  )
}

/** The play glyph over a video's picture: in a circle on a link's large card, over the whole thumbnail of a small one. */
export function PlayBadge(props: { place: "card" | "thumbnail" }) {
  return (
    <span aria-hidden="true" {...sx(styles.play, props.place === "card" ? styles.playOnCard : styles.playOnThumbnail)}>
      <PlayIcon size={14} />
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
  /** In a bubble it fills the place the row gives it. */
  const framed = () => !props.fill && !props.media.noBubble && !props.media.sticker && !props.ctx.env.layout.minimal
  const label = () =>
    props.media.sticker ? "Sticker" : props.media.kind === "photo" ? "Photo" : props.media.kind === "gif" ? "GIF" : "Video"
  const noun = () => label().toLowerCase()
  const image = createRevealedImage(() => ({
    ctx: props.ctx,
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
  /** Being saved (Save in the message's menu). */
  const download = () => props.ctx.env.downloads?.progress(props.ctx.rowId)
  const open = () => {
    const onOpenMedia = props.ctx.env.handlers.onOpenMedia
    const media = props.media
    onOpenMedia?.({ rowId: props.ctx.rowId, key: media.key, kind: media.kind, photo: media.photo, video: media.video })
  }
  return (
    <div
      ref={attachCurrent<HTMLDivElement>(() => holdPart(image.source(), gifSource()))}
      data-media-box={props.media.key}
      data-media-kind={props.media.kind}
      {...sx(
        styles.box,
        props.fill ? styles.fill : framed() ? dynamic.framed(props.media.box.width, props.media.box.height) : boxStyle(props.media.box),
        framed() ? styles.framed : !props.media.sticker && !props.fill && (props.ctx.env.layout.minimal ? styles.roundedMinimal : styles.rounded),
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
          fit={props.media.sticker ? "contain" : framed() ? "whole" : "cover"}
        />
        <Show when={gifSource()}>{(source) => <GifLayer ctx={props.ctx} source={source()} whole={framed()} />}</Show>
        {props.media.kind === "video" && !upload() && !download() && (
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
      <Show
        when={upload()}
        fallback={
          <Show when={download()} fallback={image.status() === "failed" && <RetryOverlay onRetry={image.retry} />}>
            {(progress) => (
              <DownloadOverlay progress={progress()} noun={noun()} onCancel={() => props.ctx.env.downloads?.cancel(props.ctx.rowId)} />
            )}
          </Show>
        }
      >
        {(upload) => <UploadOverlay upload={upload().source} state={upload().state} variant="media" noun={noun()} />}
      </Show>
    </div>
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
function GifLayer(props: { ctx: RowContent; source: MediaSource; whole: boolean }) {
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
            props.whole && styles.whole,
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
    <div
      ref={attachCurrent<HTMLDivElement>(() => holdPart(revealed.source()))}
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
        <span role="img" aria-label={props.image.alt ?? "Image unavailable"} {...sx(styles.cover, styles.unavailable, quietTone(props.ctx))}>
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
    photo: thumbnail(),
    box: thumbnailBox,
    owner: props.owner,
    thumbnail: true,
  }))
  const upload = createUpload(
    () => props.ctx,
    () => props.owner,
  )
  // While it is being sent, the slot is the upload's.
  const sound = createMemo(() => {
    const type = props.raw.kind === "document" && !upload() ? audioFileType(props.raw.document) : undefined
    return type !== undefined && !props.ctx.env.playback.cannotPlay(props.ctx.rowId, type)
  })
  const audio = createAudioFile(props, sound)
  const saving = () => props.ctx.env.downloads?.progress(props.ctx.rowId)
  return (
    <div
      ref={[attachCurrent<HTMLDivElement>(() => holdPart(revealed.source())), attachCurrent<HTMLDivElement>(() => audio.row())]}
      data-media-box={props.model.key}
      data-media-kind="document"
      {...sx(styles.documentRow, dynamic.documentRow(props.model.height, props.model.minWidth))}
    >
      <Show
        when={thumbnail()}
        fallback={
          <Show
            when={upload()}
            fallback={
              <Show
                when={sound()}
                fallback={
                  <span aria-hidden="true" {...sx(styles.fileIcon, outgoing() && styles.fileIconOutgoing)}>
                    <FileKindIcon icon={props.model.icon} />
                  </span>
                }
              >
                <AudioFileButton audio={audio} name={displayName()} style={outgoing() ? styles.fileIconOutgoing : undefined} />
              </Show>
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
          <Show when={sound()}>
            <AudioFileButton audio={audio} name={displayName()} style={styles.onThumbnail} />
          </Show>
        </span>
      </Show>
      <span {...stylex.attrs(styles.documentText)}>
        <span title={displayName()} dir="auto" {...stylex.attrs(styles.fileName)}>
          <span {...stylex.attrs(styles.fileHead)}>{name().head}</span>
          {name().tail && <span {...stylex.attrs(styles.fileTail)}>{name().tail}</span>}
        </span>
        <span {...sx(styles.fileMeta, outgoing() ? styles.onAccentSecondary : styles.secondary)}>
          <Show
            when={sound() && audio.active()}
            fallback={
              audio.refused() && !saving() ? "Can’t play here" : downloadSizeText(props.model.sizeText, saving(), props.ctx.env.layout.locale)
            }
          >
            <AudioFileTime audio={audio} />
          </Show>
        </span>
        <Show when={sound() && audio.active()}>
          <AudioFileTimeline audio={audio} />
        </Show>
      </span>
      <DownloadButton
        // Not one that is still being sent: the server has nothing to give yet.
        downloads={props.owner && showsUpload(props.owner.state) ? undefined : props.ctx.env.downloads}
        rowId={props.ctx.rowId}
        media={props.raw}
        name={displayName()}
        style={outgoing() ? styles.onAccentControl : undefined}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------

const styles = stylex.create({
  fill: { inlineSize: "100%", blockSize: "100%", maxInlineSize: "none" },
  // All of the width there is, as tall as that makes it, up to the tallest picture (mediaMetrics.maxSide).
  framed: { display: "grid", inlineSize: "100%", maxBlockSize: "320px", borderRadius: "inherit" },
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
  roundedMinimal: { borderRadius: minimal.pictureRadius },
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
  // As tall as its box and in the picture's own shape: the whole of a box in that shape, else the middle of it.
  whole: { inlineSize: "auto", maxInlineSize: "100%", marginInline: "auto", aspectRatio: "inherit" },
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
    // For the image in it.
    aspectRatio: "inherit",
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
  playOnCard: { inlineSize: "34px", blockSize: "34px" },
  playOnThumbnail: { inlineSize: "100%", blockSize: "100%", borderRadius: 0 },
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
    lineHeight: "calc(14em / 10)",
    fontVariantNumeric: "tabular-nums",
    pointerEvents: "none",
  },
  unavailable: { display: "flex", alignItems: "center", justifyContent: "center" },
  albumScroller: {
    maxInlineSize: "100%",
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "thin",
    overscrollBehaviorX: "contain",
  },
  albumStrip: { display: "flex", gap: "6px" },
  // Asks for the model's width, or more for a longer name, without holding it: a narrower bubble shortens the name.
  documentRow: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr) auto",
    gridTemplateRows: "0 1fr",
    alignItems: "center",
    columnGap: space.md,
    "::before": { content: "''", gridColumn: "1 / -1", maxInlineSize: "100%" },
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
  onThumbnail: { position: "absolute", inset: 0, margin: "auto" },
  documentText: { position: "relative", display: "flex", flexDirection: "column", minInlineSize: 0, gap: "1px" },
  fileName: {
    display: "flex",
    minInlineSize: 0,
    fontSize: font.sizeBody,
    fontWeight: font.weightMedium,
    lineHeight: "calc(16em / 13)",
    whiteSpace: "nowrap",
  },
  fileHead: { overflow: "hidden", textOverflow: "ellipsis", minInlineSize: 0 },
  fileTail: { flexShrink: 0 },
  fileMeta: { fontSize: font.sizeCallout, lineHeight: "calc(15em / 12)", fontVariantNumeric: "tabular-nums" },
  secondary: { color: color.secondaryLabel },
  onAccentSecondary: { color: `color-mix(in srgb, ${color.onAccent} 75%, transparent)` },
  onAccentControl: { color: color.onAccent },
})

const boxRadii = stylex.create({
  control: { borderRadius: radius.control },
  small: { borderRadius: radius.small },
  round: { borderRadius: radius.pill },
})

const dynamic = stylex.create({
  /** Width from the model; height follows the aspect ratio, so a narrower column scales the box. */
  box: (width: number, height: number) => ({ inlineSize: `${width}px`, aspectRatio: `${width} / ${height}` }),
  /** Asks for the model's width (a track counts for a bubble's width, `inline-size: 100%` does not) without holding it. */
  framed: (width: number, height: number) => ({
    gridTemplateColumns: `minmax(0, ${width}px)`,
    aspectRatio: `${width} / ${height}`,
  }),
  fixed: (width: number, height: number) => ({ inlineSize: `${width}px`, blockSize: `${height}px` }),
  // URLPreviewAttachmentLayout.largeMediaMaxHeight.
  fill: (width: number, height: number) => ({ inlineSize: "100%", aspectRatio: `${width} / ${height}`, maxBlockSize: "300px" }),
  documentRow: (height: number, width: number) => ({ blockSize: `${height}px`, "::before": { inlineSize: `${width}px` } }),
})
