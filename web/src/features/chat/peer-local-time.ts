import { peerLocalTime } from "@inline/chat-ui"
import type { UserRow } from "@inline/core-protocol"
import { computed, signal, type ReadSignal } from "@inline/reactive"

/**
 * A direct chat's peer's local time, "3:42 PM (+2 hr)" (`peerLocalTime`),
 * kept current to the minute while it shows. Undefined when the peer
 * shares no time zone or lives in the viewer's.
 */
export class PeerLocalTime {
  readonly #now = signal(Date.now())
  readonly text: ReadSignal<string | undefined>
  readonly #timer: ReturnType<typeof setInterval>

  constructor(peer: ReadSignal<UserRow | undefined>, viewerTimeZone: string) {
    this.text = computed(() => peerLocalTime(peer.get()?.timeZone, viewerTimeZone, new Date(this.#now.get())))
    this.#timer = setInterval(() => this.#now.set(Date.now()), 30_000)
  }

  dispose(): void {
    clearInterval(this.#timer)
  }
}
