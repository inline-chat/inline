/**
 * Recording a voice message in the browser. The server takes `audio/mp4` and
 * `audio/ogg`; Chrome (126 and later) and Safari record MP4 (AAC), Firefox
 * records Ogg (Opus), so no encoder of our own is needed (Telegram Web K
 * ships a WASM Opus encoder for the browsers of its time).
 *
 * The microphone is asked for at `start` (from a click: browsers want a
 * gesture). While recording, an `AnalyserNode` is read every 50 ms for the
 * level (the live meter) and the samples become the message's waveform:
 * bytes 0 to 255, at most 100, as the Mac sends them. `stop` returns the
 * recording; `cancel` drops it. Either releases the microphone. When the
 * microphone goes away by itself, the recording waits as it is for one of them.
 *
 * The browser parts come through `VoiceRecorderEnv` so tests pass stand-ins.
 */

import { signal, type ReadSignal } from "@inline/reactive"

/** The server's voice types, in the order we try them. */
export const VOICE_MIME_TYPES = ['audio/mp4;codecs="mp4a.40.2"', "audio/mp4", "audio/ogg;codecs=opus"] as const

/** Shorter recordings are dropped (a slip of the mouse). */
export const MIN_VOICE_MS = 500
/** The Mac's cap, so a forgotten recording ends. */
export const MAX_VOICE_MS = 30 * 60 * 1000
/** Waveform samples kept for the message. */
export const WAVEFORM_SAMPLES = 100

export type VoiceRecording = {
  readonly blob: Blob
  /** Without codec parameters: `audio/mp4` or `audio/ogg`. */
  readonly mimeType: string
  readonly fileName: string
  readonly durationMs: number
  /** 0 to 255, at most `WAVEFORM_SAMPLES`. */
  readonly waveform: Uint8Array
}

type RecorderLike = {
  readonly state: string
  ondataavailable: ((event: { data: Blob }) => void) | null
  onstop: (() => void) | null
  onerror?: (() => void) | null
  start(timeslice?: number): void
  stop(): void
}

type AnalyserLike = { fftSize: number; getByteTimeDomainData(array: Uint8Array): void }

export type VoiceRecorderEnv = {
  readonly mediaDevices?: { getUserMedia(constraints: { audio: boolean }): Promise<MediaStream> }
  readonly isTypeSupported?: (type: string) => boolean
  readonly createRecorder: (stream: MediaStream, mimeType: string) => RecorderLike
  /** An analyser on the stream, and how to release it. Absent: no meter, a flat waveform. */
  readonly createAnalyser?: (stream: MediaStream) => { analyser: AnalyserLike; close(): void } | undefined
  readonly now: () => number
  readonly setInterval: (fn: () => void, ms: number) => unknown
  readonly clearInterval: (id: unknown) => void
}

/** The page's own recorder parts, or undefined where there is no microphone recording. */
export const pageVoiceEnv = (): VoiceRecorderEnv | undefined => {
  if (typeof window === "undefined" || typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return undefined
  return {
    mediaDevices: navigator.mediaDevices,
    isTypeSupported: (type) => MediaRecorder.isTypeSupported(type),
    createRecorder: (stream, mimeType) => new MediaRecorder(stream, { mimeType }) as unknown as RecorderLike,
    createAnalyser: (stream) => {
      const Context = window.AudioContext
      if (!Context) return undefined
      const context = new Context()
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      context.createMediaStreamSource(stream).connect(analyser)
      return { analyser, close: () => void context.close().catch(() => {}) }
    },
    now: () => performance.now(),
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (id) => window.clearInterval(id as number),
  }
}

/** The first voice type the browser records, or undefined. */
export const voiceMimeType = (isTypeSupported: ((type: string) => boolean) | undefined): string | undefined =>
  isTypeSupported ? VOICE_MIME_TYPES.find((type) => isTypeSupported(type)) : undefined

/** `levels` (0 to 1) as at most `count` bytes: each bucket's peak, scaled so the loudest is 255. */
export const waveformFromLevels = (levels: readonly number[], count = WAVEFORM_SAMPLES): Uint8Array => {
  if (levels.length === 0) return new Uint8Array()
  const buckets = Math.min(count, levels.length)
  const peaks: number[] = []
  for (let bucket = 0; bucket < buckets; bucket++) {
    const start = Math.floor((bucket * levels.length) / buckets)
    const end = Math.max(start + 1, Math.floor(((bucket + 1) * levels.length) / buckets))
    let peak = 0
    for (let i = start; i < end; i++) peak = Math.max(peak, levels[i] ?? 0)
    peaks.push(peak)
  }
  const top = Math.max(...peaks)
  return Uint8Array.from(peaks, (peak) => (top > 0 ? Math.round((peak / top) * 255) : 0))
}

/** RMS of a time-domain frame (bytes centered on 128), 0 to 1. */
export const frameLevel = (frame: Uint8Array): number => {
  if (frame.length === 0) return 0
  let sum = 0
  for (const value of frame) {
    const centered = (value - 128) / 128
    sum += centered * centered
  }
  return Math.min(1, Math.sqrt(sum / frame.length) * 2)
}

export type VoiceRecorderState = "idle" | "starting" | "recording" | "stopping"

export class VoiceRecorder {
  readonly #env: VoiceRecorderEnv
  readonly #state = signal<VoiceRecorderState>("idle")
  readonly #elapsed = signal(0)
  readonly #level = signal(0)
  /** What the recorder is doing. */
  readonly state: ReadSignal<VoiceRecorderState> = this.#state
  /** Milliseconds recorded, updated with the meter. */
  readonly elapsed: ReadSignal<number> = this.#elapsed
  /** The live level, 0 to 1. */
  readonly level: ReadSignal<number> = this.#level
  #stream: MediaStream | undefined
  #recorder: RecorderLike | undefined
  #analyser: { analyser: AnalyserLike; close(): void } | undefined
  #timer: unknown
  #chunks: Blob[] = []
  #levels: number[] = []
  #startedAt = 0
  /** How long it lasted, once the browser has ended it. */
  #endedAfter: number | undefined
  #mimeType = ""
  #onMax: (() => void) | undefined
  #stopping: Promise<VoiceRecording | undefined> | undefined

  constructor(env: VoiceRecorderEnv) {
    this.#env = env
  }

  /** Whether this browser can record a type the server takes. */
  get supported(): boolean {
    return !!this.#env.mediaDevices && voiceMimeType(this.#env.isTypeSupported) !== undefined
  }

  /**
   * Ask for the microphone and start. Rejects when it is refused or missing
   * (the caller says so). `onMax` runs when the recording reaches its cap,
   * `onLost` when the microphone went away before `stop`.
   */
  async start(onMax?: () => void, onLost?: () => void): Promise<void> {
    if (this.#state.peek() !== "idle") return
    const mimeType = voiceMimeType(this.#env.isTypeSupported)
    if (!mimeType || !this.#env.mediaDevices) throw new Error("unsupported")
    this.#state.set("starting")
    let stream: MediaStream
    try {
      stream = await this.#env.mediaDevices.getUserMedia({ audio: true })
    } catch (error) {
      this.#state.set("idle")
      throw error
    }
    if (this.#state.peek() !== "starting") {
      // Cancelled while the browser asked.
      for (const track of stream.getTracks()) track.stop()
      return
    }
    this.#stream = stream
    this.#mimeType = mimeType
    this.#chunks = []
    this.#levels = []
    this.#onMax = onMax
    const recorder = this.#env.createRecorder(stream, mimeType)
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) this.#chunks.push(event.data)
    }
    // The browser ended it: unplugged headphones, a phone call.
    const lost = () => {
      if (this.#recorder !== recorder || this.#state.peek() !== "recording" || this.#endedAfter !== undefined) return
      this.#endedAfter = this.#env.now() - this.#startedAt
      this.#elapsed.set(this.#endedAfter)
      this.#releaseMicrophone()
      onLost?.()
    }
    recorder.onstop = lost
    recorder.onerror = lost
    this.#recorder = recorder
    this.#analyser = this.#env.createAnalyser?.(stream)
    this.#startedAt = this.#env.now()
    recorder.start(250)
    this.#state.set("recording")
    const frame = new Uint8Array(this.#analyser?.analyser.fftSize ?? 0)
    this.#timer = this.#env.setInterval(() => {
      const elapsed = this.#env.now() - this.#startedAt
      this.#elapsed.set(elapsed)
      if (this.#analyser) {
        this.#analyser.analyser.getByteTimeDomainData(frame)
        const level = frameLevel(frame)
        this.#level.set(level)
        this.#levels.push(level)
      }
      if (elapsed >= MAX_VOICE_MS) {
        // Once: the stop clears this timer.
        const onMax = this.#onMax
        this.#onMax = undefined
        onMax?.()
      }
    }, 50)
  }

  /** End the recording and return it; undefined when it was too short or nothing was recorded. */
  stop(): Promise<VoiceRecording | undefined> {
    // A second Send while the first is finishing gets the same recording.
    if (this.#stopping) return this.#stopping
    const recorder = this.#recorder
    if (this.#state.peek() !== "recording" || !recorder) {
      this.cancel()
      return Promise.resolve(undefined)
    }
    this.#state.set("stopping")
    if (this.#timer !== undefined) this.#env.clearInterval(this.#timer)
    this.#timer = undefined
    const durationMs = this.#endedAfter ?? this.#env.now() - this.#startedAt
    this.#stopping = new Promise<VoiceRecording | undefined>((resolve) => {
      const finish = () => {
        const type = this.#mimeType.split(";")[0]!
        const blob = new Blob(this.#chunks, { type })
        const waveform = waveformFromLevels(this.#levels)
        this.#release()
        if (durationMs < MIN_VOICE_MS || blob.size === 0) {
          resolve(undefined)
          return
        }
        resolve({ blob, mimeType: type, fileName: `voice.${type === "audio/ogg" ? "ogg" : "m4a"}`, durationMs, waveform })
      }
      // Already stopped by the browser: what was recorded is all there is.
      if (recorder.state === "inactive") {
        finish()
        return
      }
      recorder.onstop = finish
      recorder.stop()
    }).finally(() => {
      this.#stopping = undefined
    })
    return this.#stopping
  }

  /** Drop the recording and release the microphone. */
  cancel(): void {
    const recorder = this.#recorder
    if (recorder) {
      recorder.onstop = null
      recorder.ondataavailable = null
      recorder.onerror = null
      if (recorder.state !== "inactive") recorder.stop()
    }
    this.#release()
  }

  #releaseMicrophone(): void {
    if (this.#timer !== undefined) this.#env.clearInterval(this.#timer)
    this.#timer = undefined
    for (const track of this.#stream?.getTracks() ?? []) track.stop()
    this.#stream = undefined
    this.#analyser?.close()
    this.#analyser = undefined
    this.#level.set(0)
  }

  #release(): void {
    this.#releaseMicrophone()
    this.#recorder = undefined
    this.#endedAfter = undefined
    this.#chunks = []
    this.#levels = []
    this.#elapsed.set(0)
    this.#state.set("idle")
  }
}
