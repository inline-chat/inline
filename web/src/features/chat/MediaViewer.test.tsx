// @vitest-environment happy-dom
import type { PhotoInfo } from "@inline/core-protocol"
import type { PhotoID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, describe, expect, it } from "vitest"
import { listShownPhoto } from "../content/shown-photos"
import type { MediaSource, MediaSourceState } from "../content/sources"
import { MediaViewer } from "./MediaViewer"
import { MediaViewerModel, type ViewerItem } from "./media-viewer"

const photo = (id: string): PhotoInfo => ({ id: id as PhotoID, sizes: [{ type: "d", width: 800, height: 600 }] })
const item = (id: string): ViewerItem => ({ key: id, rowId: `5:${id}` as never, kind: "photo", photo: photo(id), width: 800, height: 600 })

let mounted: Mounted | undefined
const cleanups: (() => void)[] = []
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const open = (states: Record<string, MediaSourceState>) => {
  const sources = new Map(Object.entries(states).map(([id, state]) => [id, { state: signal(state), retry: () => {} }]))
  const constant = { state: signal<MediaSourceState>({ status: "pending" }), retry: () => {} } satisfies MediaSource
  const model = new MediaViewerModel({
    items: Object.keys(states).map(item),
    index: 0,
    sources: { photo: (info) => sources.get(info.id)!, video: () => constant, voice: () => constant },
  })
  mounted = mount(() => <MediaViewer model={model} />)
  update(() => model.open())
  cleanups.push(() => model.dispose())
  const root = mounted.container
  const press = (from: Element, to: Element = from) => {
    from.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
    to.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
    // A press let go on another element clicks what holds both.
    let common: Element = from
    while (!common.contains(to)) common = common.parentElement!
    common.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
  }
  const images = () => [...root.querySelectorAll("img")].map((image) => image.getAttribute("src"))
  return { model, root, press, images, sources }
}

const ready = (url: string): MediaSourceState => ({ status: "ready", url })

describe("MediaViewer", () => {
  it("closes on a click beside the photo", () => {
    const { model, root, press } = open({ a: ready("blob:a"), b: ready("blob:b") })
    const photoBox = root.querySelector("img[alt=Photo]")!.parentElement!
    press(photoBox.parentElement!)
    expect(model.dialog.isOpen.peek()).toBe(false)
  })

  it("stays open for a click on the photo, a step button, or the end of a drag that began on the photo", () => {
    const { model, root, press } = open({ a: ready("blob:a"), b: ready("blob:b") })
    const image = root.querySelector("img[alt=Photo]")!
    const stage = image.parentElement!.parentElement!
    press(image)
    press(image, stage)
    press(stage, image)
    press(root.querySelector("button[aria-label=Next]")!)
    press(root.querySelector("button[aria-label=Previous]")!)
    expect(model.dialog.isOpen.peek()).toBe(true)
  })

  it("draws the chat's loaded photo until the large one has decoded", async () => {
    cleanups.push(listShownPhoto("a" as PhotoID, "blob:chat-a", 300))
    const { images, sources, root } = open({ a: { status: "pending" } })
    expect(images()).toEqual(["blob:chat-a"])
    let decoded = () => {}
    const decode = HTMLImageElement.prototype.decode
    HTMLImageElement.prototype.decode = () => new Promise<void>((resolve) => (decoded = resolve))
    cleanups.push(() => void (HTMLImageElement.prototype.decode = decode))
    update(() => sources.get("a")!.state.set(ready("blob:a")))
    // Both are there, the large one hidden, until it can paint.
    expect(images()).toEqual(["blob:chat-a", "blob:a"])
    expect(root.querySelector("img[alt=Photo]")!.className).toContain("waiting")
    decoded()
    await Promise.resolve()
    await Promise.resolve()
    update(() => {})
    expect(images()).toEqual(["blob:a"])
    expect(root.querySelector("img[alt=Photo]")!.className).not.toContain("waiting")
  })

  describe("a video", () => {
    const openVideo = () => {
      const state = signal<MediaSourceState>(ready("blob:v"))
      const source = { state, retry: () => {} } satisfies MediaSource
      const video = { ...item("v"), kind: "video", photo: undefined, video: { id: "9", width: 800, height: 600, duration: 1, size: 5 } } as unknown as ViewerItem
      const model = new MediaViewerModel({
        items: [video, item("b")],
        index: 0,
        sources: { photo: () => source, video: () => source, voice: () => source },
      })
      mounted = mount(() => <MediaViewer model={model} />)
      update(() => model.open())
      cleanups.push(() => model.dispose())
      const element = () => mounted!.container.querySelector("video")
      const fails = (code: number) => {
        Object.defineProperty(element()!, "error", { value: { code }, configurable: true })
        update(() => element()!.dispatchEvent(new Event("error")))
      }
      return { model, element, fails, root: mounted.container }
    }

    it("the browser cannot play says so and offers the file", () => {
      const { element, fails, root } = openVideo()
      fails(2)
      expect(element()).not.toBeNull()
      fails(4)
      expect(element()).toBeNull()
      expect(root.querySelector("[role=status]")?.textContent).toContain("can't play this video")
      expect(root.querySelector("a[download]")?.getAttribute("href")).toBe("blob:v")
    })

    it("with sound but no picture counts as one it cannot play", () => {
      const { element, root } = openVideo()
      Object.defineProperty(element()!, "videoWidth", { value: 0, configurable: true })
      update(() => element()!.dispatchEvent(new Event("loadedmetadata")))
      expect(root.querySelector("a[download]")).not.toBeNull()
    })

    it("keeps the arrow keys while focused; anywhere else they step", () => {
      const { model, element, root } = openVideo()
      const press = (from: Element) =>
        from.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }))
      expect(press(element()!)).toBe(true)
      expect(model.current.peek()?.key).toBe("v")
      expect(press(root.querySelector("button[aria-label=Close]")!)).toBe(false)
      expect(model.current.peek()?.key).toBe("b")
    })
  })
})
