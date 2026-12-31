// @vitest-environment happy-dom
import type { PhotoInfo } from "@inline/core-protocol"
import type { PhotoID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { VoicePlayback } from "../content/voice-playback"
import { afterEach, describe, expect, it, vi } from "vitest"
import { listShownPhoto } from "../content/shown-photos"
import type { MediaSource, MediaSourceState } from "../content/sources"
import type { MessageAction } from "../message/actions"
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

  it("a step button at the first or last photo keeps the focus", () => {
    const { root } = open({ a: ready("blob:a"), b: ready("blob:b") })
    const next = root.querySelector<HTMLButtonElement>("button[aria-label=Next]")!
    expect(next.hasAttribute("aria-disabled")).toBe(false)
    update(() => next.click())
    expect([next.disabled, next.getAttribute("aria-disabled")]).toEqual([false, "true"])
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

  describe("its menu", () => {
    const setup = (owner: ViewerItem["owner"], forward?: (rowId: string) => void) => {
      const calls: string[] = []
      const action = (id: string): MessageAction => ({ id, label: id, enabled: true, run: ({ rowId }) => void calls.push(`${id} ${rowId}`) })
      const model = new MediaViewerModel({
        items: ["a", "b"].map((id) => ({ ...item(id), owner })),
        index: 0,
        sources: { photo: () => source, video: () => source, voice: () => source },
        actions: {
          actionsFor: () => ["reply", "forward", "copyImage", "saveMedia", "delete"].map(action),
          showInChat: (rowId) => () => void calls.push(`show ${rowId}`),
          ...(forward ? { forward } : {}),
        },
      })
      cleanups.push(() => model.dispose())
      model.open()
      const run = (id: string) =>
        model.actions.peek().find((candidate) => candidate.id === id)!.run({ rowId: model.current.peek()!.rowId, via: "menu" })
      return { model, calls, run, ids: () => model.actions.peek().map((candidate) => candidate.id) }
    }
    const source = { state: signal<MediaSourceState>(ready("blob:a")), retry: () => {} } satisfies MediaSource
    const owner = { chatId: "5", messageId: "1", state: "sent" } as unknown as NonNullable<ViewerItem["owner"]>

    it("acts on the photo shown, and closes the viewer for what goes on in the chat", () => {
      const { model, calls, run, ids } = setup(owner)
      expect(ids()).toEqual(["showInChat", "reply", "forward", "copyImage", "saveMedia"])
      model.next()
      run("saveMedia")
      run("copyImage")
      expect(model.dialog.isOpen.peek()).toBe(true)
      run("forward")
      expect(model.dialog.isOpen.peek()).toBe(false)
      model.open()
      run("reply")
      expect(model.dialog.isOpen.peek()).toBe(false)
      model.open()
      run("showInChat")
      expect(model.dialog.isOpen.peek()).toBe(false)
      expect(calls).toEqual(["saveMedia 5:b", "copyImage 5:b", "forward 5:b", "reply 5:b", "show 5:b"])
    })

    it("forwards the photo shown, not the album its bubble stands for", () => {
      const one = vi.fn()
      const { model, calls, run } = setup(owner, one)
      run("forward")
      expect(model.dialog.isOpen.peek()).toBe(false)
      expect(one).toHaveBeenCalledWith("5:a")
      expect(calls).toEqual([])
    })

    it("does not offer the message's own file for a picture inside its text", () => {
      expect(setup({ ...owner, embedded: true }).ids()).toEqual(["showInChat", "reply", "forward"])
    })

    it("has no button where there is nothing to do", () => {
      const { root } = open({ a: ready("blob:a") })
      expect(root.querySelector("button[aria-label=More]")).toBeNull()
    })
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

    it("offers the message's Save for one it cannot play, whose file is not here", () => {
      const calls: string[] = []
      const source = { state: signal<MediaSourceState>(ready("https://media.test/v")), retry: () => {} } satisfies MediaSource
      const owner = { chatId: "5", messageId: "1", state: "sent" } as never
      const video = { ...item("v"), kind: "video", photo: undefined, owner, video: { id: "9", width: 800, height: 600, duration: 1, size: 5 } } as unknown as ViewerItem
      const model = new MediaViewerModel({
        items: [video],
        index: 0,
        sources: { photo: () => source, video: () => source, voice: () => source },
        actions: {
          actionsFor: () => [{ id: "saveMedia", label: "Save Video", enabled: true, run: ({ rowId }) => void calls.push(rowId) }],
          showInChat: () => undefined,
        },
      })
      mounted = mount(() => <MediaViewer model={model} />)
      update(() => model.open())
      cleanups.push(() => model.dispose())
      const element = mounted.container.querySelector("video")!
      Object.defineProperty(element, "error", { value: { code: 4 } })
      update(() => element.dispatchEvent(new Event("error")))
      const download = [...mounted.container.querySelectorAll("[role=status] button")].find((button) => button.textContent!.trim() === "Download")
      ;(download as HTMLButtonElement).click()
      expect([calls, mounted.container.querySelector("a[download]")]).toEqual([["5:v"], null])
    })

    it("shows its poster until it has a picture", () => {
      cleanups.push(listShownPhoto("poster" as PhotoID, "blob:poster", 300))
      const source = { state: signal<MediaSourceState>(ready("blob:v")), retry: () => {} } satisfies MediaSource
      const video = { ...item("v"), kind: "video", photo: undefined, video: { id: "9", width: 800, height: 600, duration: 1, size: 5, thumbnail: photo("poster") } } as unknown as ViewerItem
      const model = new MediaViewerModel({ items: [video], index: 0, sources: { photo: () => source, video: () => source, voice: () => source } })
      mounted = mount(() => <MediaViewer model={model} />)
      update(() => model.open())
      cleanups.push(() => model.dispose())
      const root = mounted.container
      expect(root.querySelector("img")?.getAttribute("src")).toBe("blob:poster")
      update(() => root.querySelector("video")!.dispatchEvent(new Event("loadeddata")))
      expect(root.querySelector("img")).toBeNull()
    })

    it("with sound but no picture counts as one it cannot play", () => {
      const { element, root } = openVideo()
      Object.defineProperty(element()!, "videoWidth", { value: 0, configurable: true })
      update(() => element()!.dispatchEvent(new Event("loadedmetadata")))
      expect(root.querySelector("a[download]")).not.toBeNull()
    })

    it("plays and pauses with Space, which a button and the video itself keep; the viewer has the focus at first", () => {
      const { element, root } = openVideo()
      const calls: string[] = []
      let paused = false
      Object.defineProperty(element()!, "paused", { get: () => paused })
      element()!.pause = () => void calls.push("pause")
      element()!.play = async () => void calls.push("play")
      const space = (from: Element, repeat = false) => from.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true, repeat }))
      expect(root.querySelector("dialog")!.contains(document.activeElement)).toBe(true)
      expect(document.activeElement?.localName).toBe("div")
      expect(space(document.activeElement!)).toBe(false)
      paused = true
      space(document.activeElement!)
      expect(space(document.activeElement!, true)).toBe(false)
      expect(calls).toEqual(["pause", "play"])
      for (const own of [element()!, root.querySelector("button[aria-label=Close]")!]) expect(space(own)).toBe(true)
      expect(calls).toHaveLength(2)
    })

    it("stays open on Space while the video is not there, or cannot be played", () => {
      const { element, root } = openVideo()
      Object.defineProperty(element()!, "videoWidth", { value: 0, configurable: true })
      update(() => element()!.dispatchEvent(new Event("loadedmetadata")))
      expect(root.querySelector("video")).toBeNull()
      const dialog = root.querySelector("dialog")!
      update(() => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })))
      expect(dialog.open).toBe(true)
    })

    it("pauses the voice message that plays when it starts", () => {
      const audio = Object.assign(document.createElement("audio"), { play: async () => {}, pause: () => {} })
      const voice = new VoicePlayback({ createAudio: () => audio })
      const note = { key: "n", duration: 5, source: { state: signal<MediaSourceState>(ready("blob:n")), retry: () => {} } }
      voice.play(note)
      audio.dispatchEvent(new Event("playing"))
      expect(voice.statusOf("n")).toBe("playing")
      const { element } = openVideo()
      element()!.dispatchEvent(new Event("play"))
      expect(voice.statusOf("n")).toBe("paused")
      voice.dispose()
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
