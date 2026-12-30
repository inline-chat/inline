/**
 * The media viewer's model: the photos and videos of the loaded window, the
 * one shown, stepping between them, and the dialog that holds the viewer in
 * the top layer (the kit's `DialogController`: modal, Escape and a backdrop
 * press close it, focus returns where it was). Framework-free; part of the
 * viewer's chunk (`media-viewer-chunk.ts`).
 *
 * What it shows comes from the media layer: the photo at its largest stored
 * size, asked with priority `opened` (`sources.open`) and held while shown
 * (`sources.hold`), so it is not dropped for being off the timeline. The
 * photos on either side are held too, so a step shows them at once. A photo
 * can be zoomed (`viewer-zoom.ts`) and a finger goes on or closes
 * (`viewer-swipe.ts`); a video plays with the browser's controls, while the
 * rest of it is on its way (`media/video-stream.ts`).
 *
 * Its menu (the More button and a secondary click beside or on the media) is what the
 * Mac offers for a photo or video outside its message: Show in Chat and
 * Forward…, then Copy Image and Save. All but the first are the message's own
 * actions, for the item shown.
 */

import type { MessageRow, MessageRowId, PhotoInfo, VideoInfo } from "@inline/core-protocol"
import { computed, effect, signal, type Dispose, type ReadSignal } from "@inline/reactive"
import { ContextMenuController, DialogController, type Part } from "@inline/ui"
import type { OpenMediaInput } from "../content/env"
import type { MediaOwner, MediaSource, MediaSources } from "../content/sources"
import { pauseVoice } from "../content/voice-playback"
import { VideoStream } from "../media/video-stream"
import { menuEntries, type MessageAction } from "../message/actions"
import { ViewerSwipe } from "./viewer-swipe"
import { ViewerZoom } from "./viewer-zoom"

export type ViewerItem = {
  readonly key: string
  readonly rowId: MessageRowId
  readonly kind: "photo" | "video"
  readonly photo?: PhotoInfo
  readonly video?: VideoInfo
  readonly owner?: MediaOwner
  /** The media's own size in pixels (its largest stored size for a photo). */
  readonly width: number
  readonly height: number
}

/** The media layer as the viewer uses it: `CoreMediaSources` fits; `open` and `hold` are optional. */
export type ViewerSources = MediaSources & {
  open?(source: MediaSource): void
  hold?(source: MediaSource): Dispose
  stream?(video: VideoInfo, owner: MediaOwner | undefined): VideoStream | undefined
}

const largest = (photo: PhotoInfo): { width: number; height: number } | undefined => {
  let best: { width: number; height: number } | undefined
  for (const size of photo.sizes) if (!best || size.width * size.height > best.width * best.height) best = size
  return best ? { width: best.width, height: best.height } : undefined
}

const ownerOf = (row: MessageRow): MediaOwner => ({
  chatId: row.chatId,
  messageId: row.messageId,
  attachmentId: row.upload?.attachmentId,
  clientKey: row.clientKey,
  state: row.state,
})

const itemOfRow = (row: MessageRow): ViewerItem | undefined => {
  const media = row.media
  if (!media || ("sticker" in media && media.sticker)) return undefined
  if (media.kind === "photo") {
    const size = largest(media.photo)
    if (!size) return undefined
    return { key: `${row.id}:photo`, rowId: row.id, kind: "photo", photo: media.photo, owner: ownerOf(row), ...size }
  }
  if (media.kind === "video") {
    const { width, height } = media.video
    return { key: `${row.id}:video`, rowId: row.id, kind: "video", video: media.video, owner: ownerOf(row), width, height }
  }
  return undefined
}

const itemOfInput = (input: OpenMediaInput, row: MessageRow | undefined): ViewerItem | undefined => {
  if (input.video) {
    const { width, height } = input.video
    return { key: `${input.rowId}:${input.key}`, rowId: input.rowId, kind: "video", video: input.video, width, height }
  }
  if (input.photo) {
    const size = largest(input.photo)
    if (!size) return undefined
    return {
      key: `${input.rowId}:${input.key}`,
      rowId: input.rowId,
      kind: "photo",
      photo: input.photo,
      ...(row ? { owner: { ...ownerOf(row), embedded: true } } : {}),
      ...size,
    }
  }
  return undefined
}

/**
 * The photos and videos of the loaded window, oldest first, and the one the
 * user opened. Media that is not a message's own (a block image, a link
 * preview) is shown alone.
 */
export const viewerItems = (
  rows: readonly MessageRow[],
  input: OpenMediaInput,
): { readonly items: readonly ViewerItem[]; readonly index: number } => {
  const items: ViewerItem[] = []
  for (const row of rows) {
    const item = itemOfRow(row)
    if (item) items.push(item)
  }
  const ownMedia = input.kind === "photo" || input.kind === "video" || input.kind === "gif"
  const index = ownMedia ? items.findIndex((item) => item.rowId === input.rowId) : -1
  if (index >= 0) return { items, index }
  const single = itemOfInput(input, ownMedia ? undefined : rows.find((row) => row.id === input.rowId))
  return { items: single ? [single] : [], index: 0 }
}

/** What the viewer's menu can do with a message. */
export type ViewerActions = {
  /** The message's own actions (`messageRowActions`; tracked). */
  readonly actionsFor: (rowId: MessageRowId) => readonly MessageAction[]
  /** Go to the message, or undefined where it has no place yet. */
  readonly showInChat: (rowId: MessageRowId) => (() => void) | undefined
  /** Forward this one message: the row's own action is for the whole album. */
  readonly forward?: (rowId: MessageRowId) => void
}

export type MediaViewerOptions = {
  readonly items: readonly ViewerItem[]
  readonly index: number
  readonly sources: ViewerSources
  /** A message's row now (tracked): a photo opened while it was sending goes on as the sent message's. */
  readonly row?: (rowId: MessageRowId) => MessageRow | undefined
  /** Without it the viewer has no menu. */
  readonly actions?: ViewerActions
  /** The dialog closed (Escape, the backdrop, the close button). */
  readonly onClosed?: () => void
  /** The dialog; tests without a DOM pass a stand-in. Default the kit's. */
  readonly dialog?: (onOpenChange: (open: boolean) => void) => Pick<DialogController, "open" | "close" | "isOpen">
}

/**
 * Whether the browser can play a video, from its element: an error in its
 * format or its decoding, or sound with no picture (a codec it lacks).
 */
export class VideoPlayback {
  /** It has a picture to show. */
  readonly started: ReadSignal<boolean>
  readonly #started = signal(false)
  readonly #unplayable = signal(false)
  readonly unplayable: ReadSignal<boolean> = this.#unplayable
  /** For the `<video>`'s ref. */
  readonly part = {
    attach: (video: HTMLVideoElement): Dispose => {
      const stream = this.source instanceof VideoStream ? this.source : undefined
      this.#started.set(false)
      const unfollow = stream?.follow(video)
      const onError = () => {
        if (stream?.failed(video)) return
        // 3 is a decoding error, 4 a format it does not take; the others are not about the file.
        if ((video.error?.code ?? 0) >= 3) this.#unplayable.set(true)
      }
      const onMetadata = () => {
        if (video.videoWidth === 0) this.#unplayable.set(true)
      }
      const onData = () => this.#started.set(true)
      video.addEventListener("loadeddata", onData)
      video.addEventListener("play", pauseVoice)
      video.addEventListener("error", onError)
      video.addEventListener("loadedmetadata", onMetadata)
      if (video.error) onError()
      return () => {
        unfollow?.()
        video.removeEventListener("loadeddata", onData)
        video.removeEventListener("play", pauseVoice)
        video.removeEventListener("error", onError)
        video.removeEventListener("loadedmetadata", onMetadata)
      }
    },
  }

  constructor(private readonly source: MediaSource) {
    this.started = this.#started
  }
}

export class MediaViewerModel {
  readonly items: readonly ViewerItem[]
  readonly index: ReadSignal<number>
  readonly current: ReadSignal<ViewerItem | undefined>
  /** What the current item shows: its source in the media layer. */
  readonly source: ReadSignal<MediaSource | undefined>
  readonly canPrevious: ReadSignal<boolean>
  readonly canNext: ReadSignal<boolean>
  /** "3 of 12", or undefined for one item. */
  readonly position: ReadSignal<string | undefined>
  /** Zoom of the photo shown; each one starts as a whole. */
  readonly zoom = new ViewerZoom(() => this.current.peek()?.width ?? 0)
  /** A finger's way to the next one, and out. */
  readonly swipe: ViewerSwipe = new ViewerSwipe({
    zoomed: () => this.zoom.view.peek().scale > 1,
    menuOpen: () => this.menu.menu.isOpen.peek(),
    has: (by) => (by === 1 ? this.canNext : this.canPrevious).peek(),
    step: (by) => (by === 1 ? this.next() : this.previous()),
    close: () => this.close(),
  })
  /** The one a finger brings into view beside the current one: its picture, until it is there. */
  readonly beside: ReadSignal<{ readonly item: ViewerItem; readonly source?: MediaSource; readonly by: 1 | -1 } | undefined>
  readonly dialog: Pick<DialogController, "open" | "close" | "isOpen"> & Partial<Pick<DialogController, "content" | "surface">>
  /** The actions for the item shown, in menu order; none where it has none. */
  readonly actions: ReadSignal<readonly MessageAction[]>
  readonly menu: ContextMenuController
  /** Takes focus when the viewer opens. */
  readonly frame: Part = {
    attach: (element) => {
      this.#frame = element
      const detach = this.dialog.surface?.attach(element)
      return () => {
        this.#frame = null
        detach?.()
      }
    },
  }
  #frame: HTMLElement | null = null
  readonly #index: ReturnType<typeof signal<number>>
  readonly #stop: Dispose
  readonly #stopBeside: Dispose
  #disposed = false

  constructor(options: MediaViewerOptions) {
    this.items = options.items
    this.#index = signal(Math.max(0, Math.min(options.index, options.items.length - 1)))
    this.index = { get: () => this.#index.get(), peek: () => this.#index.peek() }
    const { sources } = options
    this.current = computed(() => {
      const item = this.items[this.#index.get()]
      const row = item?.owner && !item.owner.embedded ? options.row?.(item.rowId) : undefined
      return (row && itemOfRow(row)) ?? item
    })
    this.source = computed(() => {
      const item = this.current.get()
      if (!item) return undefined
      if (item.kind === "video" && item.video) return sources.stream?.(item.video, item.owner) ?? sources.video(item.video, item.owner)
      if (item.photo) return sources.photo(item.photo, { width: item.width, height: item.height }, item.owner)
      return undefined
    })
    this.beside = computed(() => {
      const { beside: by } = this.swipe.view.get()
      const item = by && this.items[this.#index.get() + by]
      if (!item) return undefined
      return { item, by, ...(item.photo ? { source: sources.photo(item.photo, { width: item.width, height: item.height }, item.owner) } : {}) }
    }, { equals: (a, b) => a?.item === b?.item })
    this.actions = computed(() => {
      const item = this.current.get()
      return item && options.actions ? this.#actionsOf(item, options.actions) : []
    })
    this.menu = new ContextMenuController({
      label: "Media actions",
      items: () => menuEntries(this.actions.get(), this.current.get()?.rowId ?? ("" as MessageRowId)),
      shouldOpen: () => this.actions.peek().length > 0,
    })
    this.canPrevious = computed(() => this.#index.get() > 0)
    this.canNext = computed(() => this.#index.get() < this.items.length - 1)
    this.position = computed(() => (this.items.length > 1 ? `${this.#index.get() + 1} of ${this.items.length}` : undefined))
    const onOpenChange = (open: boolean) => {
      if (!open) options.onClosed?.()
    }
    this.dialog = options.dialog
      ? options.dialog(onOpenChange)
      : new DialogController({
          label: "Media",
          closeOnBackdropPress: true,
          onOpenChange,
          // Not the first button: Space is for the video.
          initialFocus: () => this.#frame,
        })
    // Hold what is shown and ask for it first; let go when it changes.
    this.#stop = effect(() => {
      const source = this.source.get()
      if (!source) return
      if (source instanceof VideoStream) return source.hold()
      sources.open?.(source)
      return sources.hold?.(source)
    })
    this.#stopBeside = effect(() => {
      const at = this.#index.get()
      const releases = [at + 1, at - 1].flatMap((index) => {
        const item = this.items[index]
        if (item?.kind !== "photo" || !item.photo) return []
        const release = sources.hold?.(sources.photo(item.photo, { width: item.width, height: item.height }, item.owner))
        return release ? [release] : []
      })
      return () => {
        for (const release of releases) release()
      }
    })
  }

  #actionsOf(item: ViewerItem, from: ViewerActions): readonly MessageAction[] {
    const show = from.showInChat(item.rowId)
    const own = from.actionsFor(item.rowId)
    const pick = (id: string, group: string, leaves = false): MessageAction[] =>
      own
        .filter((action) => action.id === id)
        .map((action) => ({
          ...action,
          group,
          // The chat's shortcuts don't work under the viewer, so its menu shows none.
          shortcut: undefined,
          // What goes on in the chat closes the viewer first, so focus is back there.
          run: (invocation) => {
            if (leaves) this.close()
            if (id === "forward" && from.forward) from.forward(item.rowId)
            else action.run(invocation)
          },
        }))
    return [
      ...(show
        ? [{ id: "showInChat", label: "Show in Chat", group: "message", enabled: true, run: () => (this.close(), show()) } satisfies MessageAction]
        : []),
      ...pick("reply", "message", true),
      ...pick("forward", "message", true),
      // Of the message's own media: a picture inside its text or a link preview is not what they would copy.
      ...(item.owner && !item.owner.embedded ? [...pick("copyImage", "media"), ...pick("saveMedia", "media")] : []),
    ]
  }

  /** Save the file of the item shown; undefined where its message cannot be saved from. Tracked. */
  readonly save = (): (() => void) | undefined => {
    const item = this.current.get()
    const action = this.actions.get().find((candidate) => candidate.id === "saveMedia" && candidate.enabled)
    return item && action ? () => action.run({ rowId: item.rowId, via: "menu" }) : undefined
  }

  open(): void {
    if (!this.#disposed) this.dialog.open()
  }

  close(): void {
    this.dialog.close("button")
  }

  previous(): void {
    if (this.canPrevious.peek()) this.#show(this.#index.peek() - 1)
  }

  next(): void {
    if (this.canNext.peek()) this.#show(this.#index.peek() + 1)
  }

  #show(index: number): void {
    this.zoom.reset()
    this.#index.set(index)
  }

  /** Left and right step (mirrored in right to left), or move a photo that is zoomed in; returns whether the key was taken. */
  key(key: string, dir: "ltr" | "rtl" = "ltr"): boolean {
    if (this.zoom.key(key)) return true
    const forward = dir === "rtl" ? "ArrowLeft" : "ArrowRight"
    const back = dir === "rtl" ? "ArrowRight" : "ArrowLeft"
    if (key === forward) {
      this.next()
      return true
    }
    if (key === back) {
      this.previous()
      return true
    }
    return false
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#stop()
    this.#stopBeside()
    this.menu.dispose()
    this.dialog.close("action")
  }
}
