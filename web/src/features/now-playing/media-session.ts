/**
 * The keyboard's media keys, headphones and the system's own panel for what
 * plays (`navigator.mediaSession`; the Mac's `AudioPlaybackSystem`). A
 * browser may not know an action, or refuse a position: it goes without.
 */

import { effect, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import type { VoiceStatus } from "../content/voice-playback"

/** Mac `AudioPlaybackSystem`: a skip is 15 seconds unless the system names another. */
const SKIP_SECONDS = 15

/** What the panel shows and does. The functions are read in effects. */
export type SystemPlayer = {
  status(): VoiceStatus
  position(): number
  duration(): number
  readonly rate: ReadSignal<number>
  play(): void
  pause(): void
  seek(fraction: number): void
  close(): void
}

const attempt = (fn: () => void): void => {
  try {
    fn()
  } catch {
    // This browser does not have it.
  }
}

export const followMediaSession = (
  player: SystemPlayer,
  /** What the panel is for now; the player may have something else. */
  shown: ReadSignal<{ readonly title: string; readonly detail: string } | undefined>,
  session: MediaSession,
  metadata: (init: MediaMetadataInit) => MediaMetadata = (init) => new MediaMetadata(init),
): Dispose => {
  const seekTo = (seconds: number) => {
    const total = player.duration()
    if (total > 0) player.seek(seconds / total)
  }
  const actions: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
    play: () => player.play(),
    pause: () => player.pause(),
    seekbackward: ({ seekOffset }) => seekTo(player.position() - (seekOffset ?? SKIP_SECONDS)),
    seekforward: ({ seekOffset }) => seekTo(player.position() + (seekOffset ?? SKIP_SECONDS)),
    seekto: ({ seekTime }) => {
      if (seekTime !== undefined) seekTo(seekTime)
    },
    stop: () => player.close(),
  }
  const names = Object.keys(actions) as MediaSessionAction[]
  const stops = [
    effect(() => {
      const item = shown.get()
      if (!item) return
      attempt(() => {
        session.metadata = metadata({ title: item.title, artist: item.detail })
      })
      for (const name of names) attempt(() => session.setActionHandler(name, (details) => untracked(() => actions[name]!(details))))
      return () => {
        for (const name of names) attempt(() => session.setActionHandler(name, null))
        attempt(() => {
          session.metadata = null
        })
      }
    }),
    effect(() => {
      const status = shown.get() ? player.status() : "idle"
      attempt(() => {
        session.playbackState = status === "idle" ? "none" : status === "playing" || status === "loading" ? "playing" : "paused"
      })
    }),
    effect(() => {
      const duration = shown.get() ? player.duration() : 0
      const position = Math.min(player.position(), duration)
      const playbackRate = player.rate.get()
      attempt(() => (duration > 0 ? session.setPositionState({ duration, position, playbackRate }) : session.setPositionState()))
    }),
  ]
  return () => {
    for (const stop of stops) stop()
    attempt(() => {
      session.playbackState = "none"
      session.setPositionState()
    })
  }
}
