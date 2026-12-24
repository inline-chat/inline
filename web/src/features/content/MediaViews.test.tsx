// @vitest-environment happy-dom
import type { MessageRow, PhotoInfo } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createContentEnv, type DownloadProgress, type RowDownloads } from "./env"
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

describe("a file being saved", () => {
  const file: MessageRow = {
    ...row,
    media: { kind: "document", document: { id: "8" as never, fileName: "plan.pdf", mimeType: "application/pdf", size: 5_000_000 } as never },
  }
  const progress = signal<DownloadProgress | undefined>(undefined)
  const calls: string[] = []
  const downloads: RowDownloads = {
    progress: (rowId) => (rowId === row.id ? progress.get() : undefined),
    start: (rowId, media) => void calls.push(`start ${rowId} ${media.kind}`),
    cancel: (rowId) => void calls.push(`cancel ${rowId}`),
  }
  const show = (message: MessageRow) => {
    const env = createContentEnv({ sources: layer(), downloads, layout: { locale: "en" } })
    mounted = mount(() => <MessageContent message={message} env={env} />)
    document.body.append(mounted.container)
    const { container } = mounted
    return {
      container,
      button: (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`),
      percent: () => container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
    }
  }
  beforeEach(() => {
    progress.set(undefined)
    calls.length = 0
  })

  it("a file's Download turns into Cancel with how far it is, on the same button", () => {
    const { container, button, percent } = show(file)
    const download = button("Download plan.pdf")!
    expect([container.textContent?.includes("5 MB"), percent()]).toEqual([true, undefined])
    download.focus()
    download.click()
    update(() => progress.set({ received: 0, total: 5_000_000 }))
    expect([percent(), container.textContent?.includes(" / ")]).toEqual(["4", false])
    update(() => progress.set({ received: 1_200_000, total: 5_000_000 }))
    expect([percent(), container.textContent?.includes("1.2 MB / 5 MB")]).toEqual(["24", true])
    expect(button("Cancel download of plan.pdf")).toBe(download)
    expect(document.activeElement).toBe(download)
    download.click()
    expect(calls).toEqual([`start ${row.id} document`, `cancel ${row.id}`])
    update(() => progress.set(undefined))
    expect([button("Download plan.pdf") === download, percent()]).toEqual([true, undefined])
  })

  it("a file that is still being sent has none", () => {
    const { button } = show({ ...file, state: "sending", out: true })
    expect(button("Download plan.pdf")!.disabled).toBe(true)
    button("Download plan.pdf")!.click()
    expect(calls).toEqual([])
  })

  it("a photo or video shows it over the picture, with Cancel", () => {
    const { button, percent } = show(video)
    expect(button("Cancel download of video")).toBeNull()
    update(() => progress.set({ received: 1, total: 2 }))
    expect(percent()).toBe("50")
    button("Cancel download of video")!.click()
    expect(calls).toEqual([`cancel ${row.id}`])
    update(() => progress.set(undefined))
    expect(button("Cancel download of video")).toBeNull()
  })
})
