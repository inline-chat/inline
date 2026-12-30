/** For tests. */

/** An `<audio>` that does what the test says. */
export class FakeAudio extends EventTarget {
  src = ""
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
  fire(type: string): void {
    this.dispatchEvent(new Event(type))
  }
  at(seconds: number): void {
    this.currentTime = seconds
    this.fire("timeupdate")
  }
}
