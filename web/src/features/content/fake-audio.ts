/** For tests. */

/** An `<audio>` that does what the test says. */
export class FakeAudio extends EventTarget {
  #src = ""
  playbackRate = 1
  defaultPlaybackRate = 1
  preservesPitch = false
  get src(): string {
    return this.#src
  }
  /** As in the browser, new media starts at the default rate. */
  set src(url: string) {
    this.#src = url
    this.playbackRate = this.defaultPlaybackRate
  }
  currentTime = 0
  duration = Number.NaN
  paused = true
  plays = 0
  play(): Promise<void> {
    this.plays += 1
    this.paused = false
    return Promise.resolve()
  }
  pause(): void {
    if (this.paused) return
    this.paused = true
    this.dispatchEvent(new Event("pause"))
  }
  error: { readonly code: number } | null = null
  /** As a `MediaError` has it: 2 the network, 3 decoding, 4 a format it does not take. */
  fail(code: number): void {
    this.error = { code }
    this.fire("error")
  }
  fire(type: string): void {
    this.dispatchEvent(new Event(type))
  }
  at(seconds: number): void {
    this.currentTime = seconds
    this.fire("timeupdate")
  }
}
