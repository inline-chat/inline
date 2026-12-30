import { signal } from "@inline/reactive"
import { afterEach, describe, expect, it } from "vitest"
import type { VoiceStatus } from "../content/voice-playback"
import { followMediaSession, type SystemPlayer } from "./media-session"

/** A system panel: what it shows, and its buttons. `refuses`: actions this browser does not know. */
const panel = (refuses: readonly string[] = []) => {
  const handlers = new Map<string, (details: MediaSessionActionDetails) => void>()
  const session = {
    metadata: null as { title: string; artist: string } | null,
    playbackState: "none" as MediaSessionPlaybackState,
    position: undefined as MediaPositionState | undefined,
    setActionHandler: (action: string, handler: ((details: MediaSessionActionDetails) => void) | null) => {
      if (refuses.includes(action)) throw new TypeError(`unknown action ${action}`)
      if (handler) handlers.set(action, handler)
      else handlers.delete(action)
    },
    setPositionState: (state?: MediaPositionState) => {
      if (state && state.duration !== undefined && (state.position ?? 0) > state.duration) throw new TypeError("position after the end")
      session.position = state
    },
  }
  const press = (action: MediaSessionAction, details: Partial<MediaSessionActionDetails> = {}) => handlers.get(action)?.({ action, ...details })
  return { session, handlers, press }
}

let stop = () => {}
afterEach(() => stop())

const setup = (refuses?: readonly string[]) => {
  const item = signal<{ title: string; detail: string } | undefined>(undefined)
  const status = signal<VoiceStatus>("playing")
  const position = signal(20)
  const rate = signal(1)
  const calls: string[] = []
  const player: SystemPlayer = {
    status: () => status.get(),
    position: () => position.get(),
    duration: () => 80,
    rate,
    play: () => void calls.push("play"),
    pause: () => void calls.push("pause"),
    seek: (fraction) => void calls.push(`seek ${(fraction * 80).toFixed(0)}`),
    close: () => void calls.push("close"),
  }
  const system = panel(refuses)
  stop = followMediaSession(player, item, system.session as unknown as MediaSession, (init) => init as MediaMetadata)
  return { ...system, item, status, position, rate, calls }
}

describe("media keys and the system's panel", () => {
  it("say who is speaking and where it is, and are empty again when it stops", () => {
    const s = setup()
    expect([s.session.metadata, s.handlers.size]).toEqual([null, 0])
    s.item.set({ title: "Priya Nair", detail: "Launch week" })
    expect(s.session.metadata).toEqual({ title: "Priya Nair", artist: "Launch week" })
    expect([s.session.playbackState, s.session.position]).toEqual(["playing", { duration: 80, position: 20, playbackRate: 1 }])
    s.rate.set(1.5)
    s.status.set("paused")
    expect([s.session.playbackState, s.session.position?.playbackRate]).toEqual(["paused", 1.5])
    s.item.set(undefined)
    expect([s.session.metadata, s.session.playbackState, s.session.position, s.handlers.size]).toEqual([null, "none", undefined, 0])
  })

  it("play, pause, jump and seek", () => {
    const s = setup()
    s.item.set({ title: "Priya Nair", detail: "Launch week" })
    s.press("pause")
    s.press("play")
    s.press("seekforward")
    s.press("seekbackward", { seekOffset: 5 })
    s.press("seekto", { seekTime: 40 })
    s.press("seekto")
    s.press("stop")
    expect(s.calls).toEqual(["pause", "play", "seek 35", "seek 15", "seek 40", "close"])
  })

  it("does with the buttons this browser has", () => {
    const s = setup(["seekto", "stop"])
    s.item.set({ title: "Priya Nair", detail: "Launch week" })
    s.press("pause")
    expect([s.calls, [...s.handlers.keys()]]).toEqual([["pause"], ["play", "pause", "seekbackward", "seekforward"]])
  })
})
