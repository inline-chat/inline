/**
 * A video that plays before all of it is here. Where it plays from is
 * decided once, when the viewer opens it, and does not change under it:
 *
 * - the file, when it is on the device (a `stream` answer that is `ready`);
 * - else the message's signed link, which `<video>` reads in ranges;
 * - else, and when neither the link nor a new one works, the whole file, as
 *   it comes (the spinner with how much is here).
 *
 * What was watched from the link is stored for the next time by a normal
 * download, once the browser has all of it or it played to its end: before
 * that the download would take the network from what is playing, and most of
 * a long video is never seen. It goes on when the viewer closes.
 */

import type { MediaRef, MediaResource } from "@inline/core-protocol"
import { batch, computed, type Dispose, effect, type ReadSignal, signal, untracked } from "@inline/reactive"
import { mediaUrl, type MediaSource, type MediaSourceState } from "../content/sources"
import type { MediaClient } from "./sources"

export type VideoStreamOptions = {
  readonly client: Pick<MediaClient, "subscribe">
  readonly ref: MediaRef
  /** The whole file, as the media layer has it. */
  readonly file: MediaSource
  /** Ask for the whole file now, whatever its size, and hold it. */
  readonly take: () => Dispose
  /** Nobody holds this any more. */
  readonly onIdle: () => void
}

type Place = { readonly from: "link"; readonly url: string } | { readonly from: "file" } | undefined

const PENDING: MediaSourceState = { status: "pending" }
/** `MediaError`: 2 is the network, 4 also a link that was refused. 3 is what the bytes are. */
const MAY_BE_THE_LINK = new Set([2, 4])

export class VideoStream implements MediaSource {
  readonly state: ReadSignal<MediaSourceState>
  readonly #options: VideoStreamOptions
  readonly #place = signal<Place>(undefined)
  #holders = 0
  #renewed = false
  #look: Dispose | undefined
  #file: Dispose | undefined
  #storing = false
  /** Where the video was when its link stopped working. */
  #resume: { readonly at: number; readonly paused: boolean } | undefined

  constructor(options: VideoStreamOptions) {
    this.#options = options
    this.state = computed(() => {
      const place = this.#place.get()
      if (!place) return PENDING
      return place.from === "link" ? { status: "ready", url: place.url } : options.file.state.get()
    })
  }

  retry(): void {
    if (this.#place.peek()?.from === "file") this.#options.file.retry()
  }

  /** It is shown: find out where to play it from. */
  hold(): Dispose {
    this.#holders += 1
    if (this.#holders === 1) this.#ask()
    let held = true
    return () => {
      if (!held) return
      held = false
      this.#holders -= 1
      if (this.#holders === 0) this.#end()
    }
  }

  /** For the element that plays it. */
  follow(video: HTMLVideoElement): Dispose {
    const onMetadata = () => {
      const resume = this.#resume
      this.#resume = undefined
      if (!resume || resume.at <= 0) return
      video.currentTime = resume.at
      if (resume.paused) video.pause()
    }
    const onProgress = () => {
      const { buffered, duration } = video
      if (buffered.length === 1 && buffered.start(0) <= 0.1 && buffered.end(0) >= duration - 0.1) this.#store()
    }
    const onEnded = () => this.#store()
    video.addEventListener("loadedmetadata", onMetadata)
    video.addEventListener("progress", onProgress)
    video.addEventListener("ended", onEnded)
    return () => {
      video.removeEventListener("loadedmetadata", onMetadata)
      video.removeEventListener("progress", onProgress)
      video.removeEventListener("ended", onEnded)
    }
  }

  /** The element could not play it. True: it goes on another way. */
  failed(video: HTMLVideoElement): boolean {
    const place = this.#place.peek()
    if (place?.from !== "link" || !MAY_BE_THE_LINK.has(video.error?.code ?? 0)) return false
    // Still there: this link gave nothing, and the element stood at its start.
    this.#resume ??= { at: video.currentTime, paused: video.paused }
    if (this.#renewed) this.#useFile()
    else {
      this.#renewed = true
      this.#place.set(undefined)
      this.#ask(place.url)
    }
    return true
  }

  #ask(refused?: string): void {
    this.#look?.()
    const handle = this.#options.client.subscribe({
      kind: "media",
      media: this.#options.ref,
      priority: "stream",
      ...(refused !== undefined ? { refused } : {}),
    })
    const stop = effect(() => {
      const value = handle.resource.get() as MediaResource | undefined
      if (value?.kind !== "media" || value.state === "queued") return
      untracked(() => {
        // Once: what plays goes on from where it plays.
        if (this.#place.peek()) return
        const url = value.state === "ready" ? undefined : mediaUrl(value.url)
        if (url !== undefined) this.#place.set({ from: "link", url })
        else this.#useFile()
      })
    })
    this.#look = () => {
      stop()
      handle.unsubscribe()
    }
  }

  #useFile(): void {
    batch(() => {
      this.#file ??= this.#options.take()
      this.#place.set({ from: "file" })
    })
  }

  #store(): void {
    if (this.#storing || this.#place.peek()?.from !== "link") return
    this.#storing = true
    const release = this.#options.take()
    const stop = effect(() => {
      if (this.#options.file.state.get().status === "pending") return
      queueMicrotask(() => {
        stop()
        release()
      })
    })
  }

  #end(): void {
    this.#look?.()
    this.#look = undefined
    this.#file?.()
    this.#file = undefined
    this.#renewed = false
    this.#storing = false
    this.#resume = undefined
    this.#place.set(undefined)
    this.#options.onIdle()
  }
}
