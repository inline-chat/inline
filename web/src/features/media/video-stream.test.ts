import type { VideoInfo } from "@inline/core-protocol"
import type { ChatID, FileID, MessageID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import type { MediaOwner } from "../content/sources"
import { createCoreMediaSources } from "./sources"
import { fakeBlobUrls, scriptedCore } from "./test-support"

const owner: MediaOwner = { chatId: "7" as ChatID, messageId: "1" as MessageID, attachmentId: undefined, clientKey: undefined, state: "sent" }
const video: VideoInfo = { id: "3" as FileID, width: 10, height: 10, duration: 60, size: 9_000, fileUniqueId: "V" }

/** A `<video>` that says what the test has it say. */
class FakeVideo extends EventTarget {
  currentTime = 0
  paused = false
  duration = 60
  error: { code: number } | null = null
  loaded = 0
  buffered = { length: 1, start: () => 0, end: () => this.loaded }
  pause() {
    this.paused = true
  }
}

const setup = () => {
  const core = scriptedCore()
  const urls = fakeBlobUrls()
  const sources = createCoreMediaSources({ client: core.client, urls, clock: core.time, pixelRatio: () => 1 })
  const stream = sources.stream(video, owner)!
  const release = stream.hold()
  const element = new FakeVideo()
  const unfollow = stream.follow(element as unknown as HTMLVideoElement)
  const asked = () => core.mediaSubs().map((sub) => sub.priority)
  const answer = (priority: string, value: Parameters<typeof core.media>[1]) =>
    core.media(core.mediaSubs().findLast((sub) => sub.priority === priority)!.sub, value)
  const fails = (code: number) => {
    element.error = { code }
    return stream.failed(element as unknown as HTMLVideoElement)
  }
  return { core, urls, sources, stream, element, release: () => (unfollow(), release()), asked, answer, fails, state: () => stream.state.peek() }
}
const blob = new Blob([new Uint8Array(4)], { type: "video/mp4" })

describe("VideoStream", () => {
  it("plays from the link at once, and downloads the file only when it is all here or was seen to its end", () => {
    const s = setup()
    expect([s.asked(), s.state()]).toEqual([["stream"], { status: "pending" }])
    s.answer("stream", { state: "queued" })
    s.answer("stream", { state: "absent", url: "https://media.test/v" })
    expect(s.state()).toEqual({ status: "ready", url: "https://media.test/v" })
    s.element.loaded = 30
    s.element.dispatchEvent(new Event("progress"))
    expect(s.asked()).toEqual(["stream"])
    s.element.loaded = 60
    s.element.dispatchEvent(new Event("progress"))
    expect(s.asked()).toEqual(["stream", "opened"])
    s.element.dispatchEvent(new Event("ended"))
    expect(s.asked()).toEqual(["stream", "opened"])
    // A newer link does not start it over.
    s.answer("stream", { state: "absent", url: "https://media.test/newer" })
    expect(s.state()).toEqual({ status: "ready", url: "https://media.test/v" })
    // The file came: what plays keeps its address, and the next time starts from the file.
    s.answer("opened", { state: "ready", blob })
    expect(s.state()).toEqual({ status: "ready", url: "https://media.test/v" })
  })

  it("goes on storing after the viewer closed", async () => {
    const s = setup()
    s.answer("stream", { state: "absent", url: "https://media.test/v" })
    s.element.dispatchEvent(new Event("ended"))
    s.release()
    s.core.time.advance(60_000)
    expect(s.asked()).toEqual(["opened"])
    s.answer("opened", { state: "ready", blob })
    await s.core.flush()
    s.core.time.advance(60_000)
    expect([s.asked(), s.urls.live.size]).toEqual([[], 0])
  })

  it("plays the file when it is on the device", () => {
    const s = setup()
    s.answer("stream", { state: "ready", blob })
    s.answer("opened", { state: "ready", blob })
    expect(s.state()).toEqual({ status: "ready", url: s.urls.created[0] })
    s.release()
    expect(s.sources.stream(video, owner)).not.toBe(s.stream)
  })

  it("asks for a new link once when one does not work and goes on from where it was, then takes the whole file", () => {
    const s = setup()
    s.answer("stream", { state: "absent", url: "https://media.test/old" })
    s.element.currentTime = 21
    expect(s.fails(2)).toBe(true)
    expect(s.state()).toEqual({ status: "pending" })
    const query = [...s.core.open().values()].at(-1)
    expect(query).toMatchObject({ priority: "stream", refused: "https://media.test/old" })
    s.answer("stream", { state: "absent", url: "https://media.test/new" })
    s.element.currentTime = 0
    s.element.dispatchEvent(new Event("loadedmetadata"))
    expect([s.state(), s.element.currentTime]).toEqual([{ status: "ready", url: "https://media.test/new" }, 21])

    expect(s.fails(4)).toBe(true)
    s.answer("opened", { state: "downloading", receivedBytes: 1, totalBytes: 4 })
    expect(s.state()).toEqual({ status: "pending", progress: 0.25 })
    s.answer("opened", { state: "ready", blob })
    expect(s.state()).toEqual({ status: "ready", url: s.urls.created[0] })
    // Its own bytes: this browser cannot play it.
    expect(s.fails(4)).toBe(false)
  })

  it("keeps the place also when the new link fails before anything of it came", () => {
    const s = setup()
    s.answer("stream", { state: "absent", url: "https://media.test/old" })
    s.element.currentTime = 21
    s.fails(2)
    s.answer("stream", { state: "absent", url: "https://media.test/new" })
    // The next element: nothing loaded, and so paused at the start.
    s.element.currentTime = 0
    s.element.paused = true
    s.fails(4)
    s.answer("opened", { state: "ready", blob })
    s.element.paused = false
    s.element.dispatchEvent(new Event("loadedmetadata"))
    expect([s.element.currentTime, s.element.paused]).toEqual([21, false])
  })

  it("does not take bytes that cannot be decoded for a bad link", () => {
    const s = setup()
    s.answer("stream", { state: "absent", url: "https://media.test/v" })
    expect(s.fails(3)).toBe(false)
    expect(s.asked()).toEqual(["stream"])
  })

  it("takes the whole file when there is no link, and leaves looping GIFs and unsent videos alone", () => {
    const s = setup()
    s.answer("stream", { state: "absent" })
    expect(s.asked()).toEqual(["stream", "opened"])
    expect(s.sources.stream({ ...video, animated: true }, owner)).toBeUndefined()
    expect(s.sources.stream(video, { ...owner, attachmentId: "a" })).toBeUndefined()
  })
})
