// @vitest-environment happy-dom
import type { MessageRow, PhotoInfo } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createContentEnv } from "./env"
import { MessageContent } from "./MessageContent"
import { shownPhotoUrl } from "./shown-photos"
import type { MediaSource, MediaSources, MediaSourceState } from "./sources"

const photo: PhotoInfo = { id: "5" as never, sizes: [{ type: "d", width: 800, height: 600 }] }
const row: MessageRow = {
  kind: "message",
  id: "7:m1",
  chatId: "7" as ChatID,
  messageId: "1" as never,
  fromId: "9" as UserID,
  out: false,
  date: 1,
  text: "",
  state: "sent",
  media: { kind: "photo", photo },
}
const video: MessageRow = {
  ...row,
  media: { kind: "video", video: { id: "6" as never, width: 800, height: 600, duration: 3, size: 1, thumbnail: photo } as never },
}

const state = signal<MediaSourceState>({ status: "ready", url: "blob:small" })
const source: MediaSource = { state, retry: () => {} }
const layer = (): MediaSources => ({ photo: () => source, video: () => source, voice: () => source })

const decode = HTMLImageElement.prototype.decode
let mounted: Mounted | undefined
beforeEach(() => {
  HTMLImageElement.prototype.decode = () => Promise.resolve()
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  HTMLImageElement.prototype.decode = decode
})

/** A pane over the session's media layer: each has an environment of its own. */
const pane = (sources: MediaSources, message: MessageRow) => {
  const env = createContentEnv({ sources })
  mounted = mount(() => <MessageContent message={message} env={env} />)
  const image = mounted.container.querySelector("img")!
  return { image, classes: () => image.className.split(" ") }
}
const settle = async () => {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
  update(() => {})
}

describe("photos that already showed", () => {
  for (const [name, message] of [["photo", row], ["video poster", video]] as const) {
    it(`a ${name} is there in the first frame of a pane built again, without a fade`, async () => {
      const sources = layer()
      const first = pane(sources, message)
      expect(first.classes()).not.toContain("shown")
      await settle()
      expect(first.classes()).toContain("shown")
      mounted!.unmount()

      const again = pane(sources, message)
      expect(again.classes()).toContain("shown")
      expect(again.classes()).toContain("instant")
      expect(again.image.getAttribute("decoding")).toBe("sync")
    })
  }

  it("a photo whose object URL was let go meanwhile waits for its new one, and does not fade", async () => {
    const sources = layer()
    pane(sources, row)
    await settle()
    mounted!.unmount()
    state.set({ status: "ready", url: "blob:small-again" })
    const again = pane(sources, row)
    expect(again.classes()).not.toContain("shown")
    expect(again.classes()).toContain("instant")
    await settle()
    expect(again.classes()).toContain("shown")
    state.set({ status: "ready", url: "blob:small" })
  })

  it("a photo another session's layer showed still fades in", async () => {
    pane(layer(), row)
    await settle()
    mounted!.unmount()
    const other = pane(layer(), row)
    expect(other.classes()).not.toContain("shown")
    expect(other.image.getAttribute("decoding")).toBe("async")
  })

  it("is listed for the viewer while its image is on the page, once decoded", async () => {
    pane(layer(), row)
    expect(shownPhotoUrl(photo.id)).toBeUndefined()
    await settle()
    expect(shownPhotoUrl(photo.id)).toBe("blob:small")
    mounted!.unmount()
    mounted = undefined
    expect(shownPhotoUrl(photo.id)).toBeUndefined()
  })
})
