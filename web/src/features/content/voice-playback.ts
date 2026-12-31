/**
 * Voice notes, and sound sent as files. One plays at a time in the app, apart from its row: rows go
 * when they are scrolled off or another chat opens, and the note goes on. A
 * row only shows where its note is, and says play, pause and seek; while it
 * is not on screen the small player does (`features/now-playing/`).
 *
 * - One `VoicePlayback` per signed-in session, shared by every pane.
 * - A note left part-way goes on from there the next time.
 * - Playing asks for a file that is not on the device (one outside the
 *   account's auto-download limits, one that failed) and starts once it is.
 */

import { batch, computed, type Dispose, effect, type ReadSignal, signal, untracked } from "@inline/reactive"
import type { ElementPart, MediaSource, MediaSourceState } from "./sources"

export type VoiceStatus = "idle" | "loading" | "playing" | "paused" | "failed"

export type VoiceNote = {
  /** Its row's ID, which stays the same when a send from this device completes. */
  readonly key: string
  readonly source: MediaSource
  /** Seconds, from the message (0: it does not say); the file's own length wins once it is known. */
  readonly duration: number
  /** A send that is not on the server yet: its source is the local copy, which goes when the send completes. */
  readonly sending?: boolean
}

export type VoicePlaybackOptions = {
  /** Default: a new `<audio>`, which plays without being in the document. */
  readonly createAudio?: () => HTMLAudioElement
  /** Default: what an `<audio>` says. */
  readonly canPlayType?: (type: string) => string
  /** Where the speed is kept. Without it, it lasts as long as the page. */
  readonly storage?: Pick<Storage, "getItem" | "setItem"> | undefined
}

/** Mac `AudioNowPlayingPill.playbackRates`. */
export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const
/** Device-wide, as on the Mac. */
const RATE_STORAGE_KEY = "inline.playback-rate"

type Track = {
  readonly note: VoiceNote
  readonly audio: HTMLAudioElement
  /** What the element was given to play. */
  url: string | undefined
  /** The user wants it playing: it starts when its file comes. */
  wanted: boolean
  close: Dispose
}

/** The one that plays now. */
const audible: { player?: VoicePlayback | undefined } = {}

/** Pause the voice message that plays, wherever it was started: a video starts, or the microphone would hear it. */
export const pauseVoice = (): void => audible.player?.pause()

export class VoicePlayback {
  readonly #createAudio: () => HTMLAudioElement
  readonly #canPlayType: (type: string) => string
  readonly #playable = new Map<string, boolean>()
  /** Whose bytes this browser would not take. */
  readonly #refused = signal<ReadonlySet<string>>(new Set())
  readonly #track = signal<Track | undefined>(undefined)
  readonly #status = signal<VoiceStatus>("idle")
  readonly #position = signal(0)
  readonly #duration = signal(0)
  /** Seconds, for notes left part-way. */
  readonly #places = signal<ReadonlyMap<string, number>>(new Map())
  /** The boxes of rows on screen now, and which note each plays. */
  readonly #onScreen = signal<ReadonlyMap<Element, string>>(new Map())
  readonly #rows = new Map<Element, string>()
  #observer: IntersectionObserver | undefined
  readonly #storage: VoicePlaybackOptions["storage"]
  readonly #rate = signal(1)
  /** How fast everything plays. */
  readonly rate: ReadSignal<number> = this.#rate
  #disposed = false

  /** The note that plays, or is paused or failed; undefined once it ended or was stopped. */
  readonly current: ReadSignal<VoiceNote | undefined> = computed(() => this.#track.get()?.note)

  constructor(options: VoicePlaybackOptions = {}) {
    this.#createAudio = options.createAudio ?? (() => document.createElement("audio"))
    this.#canPlayType = options.canPlayType ?? ((type) => document.createElement("audio").canPlayType(type))
    this.#storage = options.storage
    this.#readRate()
  }

  /** Whether this browser may play sound of this type; it may turn out not to. */
  canPlay(type: string): boolean {
    let playable = this.#playable.get(type)
    if (playable === undefined) this.#playable.set(type, (playable = this.#canPlayType(type) !== ""))
    return playable
  }

  /** Playing it again cannot work: this browser does not take its type, or its bytes. Tracked. */
  cannotPlay(key: string, type: string | undefined): boolean {
    return this.#refused.get().has(key) || (type !== undefined && !this.canPlay(type))
  }

  setRate(rate: number): void {
    this.#rate.set(rate)
    const audio = this.#track.peek()?.audio
    if (audio) this.#applyRate(audio)
    try {
      this.#storage?.setItem(RATE_STORAGE_KEY, String(rate))
    } catch {
      // A full or blocked store: the choice lasts as long as the page.
    }
  }

  #readRate(): void {
    try {
      const stored = Number(this.#storage?.getItem(RATE_STORAGE_KEY))
      if (PLAYBACK_RATES.some((rate) => rate === stored)) this.#rate.set(stored)
    } catch {
      // Blocked: what this page has.
    }
  }

  #applyRate(audio: HTMLAudioElement): void {
    // Giving an element a new file sets its rate back to the default one.
    audio.defaultPlaybackRate = this.#rate.peek()
    audio.playbackRate = this.#rate.peek()
    audio.preservesPitch = true
  }

  /** For a row's own box: whether the note can be seen, and paused, where it is. */
  row(key: string): ElementPart {
    return {
      attach: (element) => {
        if (typeof IntersectionObserver === "undefined") return () => {}
        this.#observer ??= new IntersectionObserver((entries) => this.#see(entries.map((entry) => [entry.target, entry.isIntersecting] as const)))
        this.#rows.set(element, key)
        this.#observer.observe(element)
        return () => {
          this.#observer?.unobserve(element)
          this.#rows.delete(element)
          this.#see([[element, false]])
        }
      },
    }
  }

  isOnScreen(key: string): boolean {
    return [...this.#onScreen.get().values()].includes(key)
  }

  #see(changes: Iterable<readonly [Element, boolean]>): void {
    const next = new Map(this.#onScreen.peek())
    for (const [element, seen] of changes) {
      const key = this.#rows.get(element)
      if (seen && key !== undefined) next.set(element, key)
      else next.delete(element)
    }
    this.#onScreen.set(next)
  }

  // What a row shows. Signals underneath: read them in a view.

  statusOf(key: string): VoiceStatus {
    return this.#track.get()?.note.key === key ? this.#status.get() : "idle"
  }

  /** Seconds played. */
  positionOf(key: string): number {
    return this.#track.get()?.note.key === key ? this.#position.get() : (this.#places.get().get(key) ?? 0)
  }

  /** Seconds in total. */
  durationOf(note: Pick<VoiceNote, "key" | "duration">): number {
    return this.#track.get()?.note.key === note.key ? this.#duration.get() : note.duration
  }

  toggle(note: VoiceNote): void {
    const status = untracked(() => this.statusOf(note.key))
    if (status === "playing" || status === "loading") this.pause()
    else this.play(note)
  }

  play(note: VoiceNote): void {
    if (this.#disposed) return
    const current = this.#track.peek()
    // Not the file it was paused with, once its send is through: that local copy is gone, and the server's is here.
    const same = current?.note.key === note.key && current.note.source === note.source
    const track = same ? current : this.#open(note)
    if (audible.player !== this) audible.player?.pause()
    audible.player = this
    track.wanted = true
    const refused = this.#status.peek() === "failed" && track.url !== undefined
    // Not on the device, or its bytes would not play: ask for it, whatever its size.
    if (refused || track.note.source.state.peek().status !== "ready") {
      track.url = undefined
      track.note.source.retry()
    }
    this.#start(track)
  }

  pause(): void {
    const track = this.#track.peek()
    if (!track) return
    track.wanted = false
    track.audio.pause()
    const status = this.#status.peek()
    if (status === "loading" || status === "playing") this.#status.set("paused")
  }

  /** Jump to a fraction of the note. One that is not playing starts there the next time. */
  seek(note: VoiceNote, fraction: number): void {
    const total = untracked(() => this.durationOf(note))
    if (total <= 0 || !Number.isFinite(fraction)) return
    const time = Math.min(1, Math.max(0, fraction)) * total
    const track = this.#track.peek()
    if (track?.note.key !== note.key) return this.#keepPlace(note.key, time)
    this.#position.set(time)
    if (track.url !== undefined) track.audio.currentTime = time
  }

  /** Stop, keeping the note's place. */
  stop(): void {
    const track = this.#track.peek()
    if (!track) return
    if (audible.player === this) audible.player = undefined
    track.close()
    batch(() => {
      this.#keepPlace(track.note.key, this.#position.peek())
      this.#track.set(undefined)
      this.#status.set("idle")
      this.#position.set(0)
    })
  }

  dispose(): void {
    this.#disposed = true
    this.stop()
    this.#observer?.disconnect()
  }

  #open(note: VoiceNote): Track {
    this.stop()
    const audio = this.#createAudio()
    // Another tab may have changed it.
    this.#readRate()
    this.#applyRate(audio)
    const track: Track = { note, audio, url: undefined, wanted: false, close: () => {} }
    batch(() => {
      this.#track.set(track)
      this.#position.set(this.#places.peek().get(note.key) ?? 0)
      this.#duration.set(Number.isFinite(note.duration) && note.duration > 0 ? note.duration : 0)
    })
    const listeners: Record<string, () => void> = {
      playing: () => this.#status.set("playing"),
      waiting: () => this.#change("playing", "loading"),
      // The browser's own controls and media keys pause it too.
      pause: () => this.#change("playing", "paused"),
      timeupdate: () => this.#position.set(audio.currentTime),
      loadedmetadata: () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) this.#duration.set(audio.duration)
      },
      ended: () => {
        this.#position.set(0)
        this.stop()
      },
      error: () => this.#onError(track),
    }
    for (const [type, listener] of Object.entries(listeners)) audio.addEventListener(type, listener)
    // Held as a media box holds it, so its file and URL stay while the row is gone.
    const release = note.source.part?.attach(audio)
    const unfollow = effect(() => {
      const state = note.source.state.get()
      untracked(() => this.#onSource(track, state))
    })
    track.close = () => {
      unfollow()
      for (const [type, listener] of Object.entries(listeners)) audio.removeEventListener(type, listener)
      audio.pause()
      release?.()
    }
    return track
  }

  #onSource(track: Track, state: MediaSourceState): void {
    if (track.url !== undefined && state.status !== "ready") {
      // The file went while the note was in use: its message was deleted.
      if (!track.note.sending) this.stop()
      return
    }
    if (!track.wanted || this.#status.peek() === "playing") return
    // It could not be had: only another click asks again.
    if (state.status === "failed") track.wanted = false
    if (state.status !== "ready" || state.url !== track.url) this.#start(track)
  }

  #onError(track: Track): void {
    // 4: a format it does not take. For a link it may also be that the server refused it.
    if (track.audio.error?.code !== 4 || !track.url?.startsWith("blob:")) return this.#status.set("failed")
    batch(() => {
      this.#refused.set(new Set(this.#refused.peek()).add(track.note.key))
      this.stop()
    })
  }

  /** Play the file, or show how it is coming along. */
  #start(track: Track): void {
    const state = track.note.source.state.peek()
    this.#status.set(state.status === "failed" ? "failed" : "loading")
    if (state.status !== "ready") return
    const { audio } = track
    if (track.url !== state.url) {
      track.url = state.url
      audio.src = state.url
      // Before the file's metadata is there, this is where it will start.
      audio.currentTime = this.#position.peek()
    }
    audio.play().catch(() => {
      // Refused by the browser (no recent click), or paused meanwhile. A file that cannot play says `error`.
      if (this.#track.peek() === track && audio.paused) this.#change("loading", "paused")
    })
  }

  #change(from: VoiceStatus, to: VoiceStatus): void {
    if (this.#status.peek() === from) this.#status.set(to)
  }

  #keepPlace(key: string, seconds: number): void {
    const places = new Map(this.#places.peek())
    if (seconds > 0) places.set(key, seconds)
    else places.delete(key)
    this.#places.set(places)
  }
}
