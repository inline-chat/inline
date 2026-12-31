import { describe, expect, it } from "vitest"
import { DropTarget } from "./drop-target"

/** Node's own `EventTarget` stands in for the pane, a child and the window: no DOM needed. */
const view = new EventTarget()
const node = (parent?: EventTarget) => {
  const target = new EventTarget() as EventTarget & { ownerDocument: { defaultView: EventTarget } }
  target.ownerDocument = { defaultView: view }
  if (parent) {
    // Bubble to the parent, as the DOM does.
    const dispatch = target.dispatchEvent.bind(target)
    target.dispatchEvent = (event: Event) => {
      const result = dispatch(event)
      if (event.bubbles) parent.dispatchEvent(event)
      return result
    }
  }
  return target
}

const drag = (type: string, target: EventTarget, options: { files?: File[]; types?: string[]; prevented?: boolean } = {}) => {
  const event = new Event(type, { bubbles: true, cancelable: true })
  const files = options.files ?? []
  Object.defineProperty(event, "dataTransfer", {
    value: { types: options.types ?? (files.length > 0 ? ["Files"] : ["text/plain"]), files, dropEffect: "none" },
  })
  if (options.prevented) event.preventDefault()
  target.dispatchEvent(event)
  return event
}

const setup = () => {
  const pane = node()
  const child = node(pane)
  const dropped: File[][] = []
  const target = new DropTarget({ onFiles: (files) => dropped.push([...files]) })
  const detach = target.attach(pane as unknown as HTMLElement)
  return { pane, child, target, dropped, detach }
}

describe("DropTarget", () => {
  it("says which of the files is a folder: it can only be told during the drop", () => {
    const { pane, dropped } = setup()
    const folder = new File(["x"], "Designs")
    const photo = new File(["x"], "a.png", { type: "image/png" })
    const event = new Event("drop", { bubbles: true, cancelable: true })
    const item = (isDirectory: boolean) => ({ kind: "file", webkitGetAsEntry: () => ({ isDirectory }) })
    Object.defineProperty(event, "dataTransfer", {
      value: { types: ["Files"], files: [folder, photo], items: [{ kind: "string" }, item(true), item(false)] },
    })
    pane.dispatchEvent(event)
    expect(dropped[0]!.map((file) => [file.name, file.type])).toEqual([["Designs", "inode/directory"], ["a.png", "image/png"]])
    expect(dropped[0]![1]).toBe(photo)
  })

  it("shows while files are dragged over the pane, through crossings of its children, and takes the drop", () => {
    const { pane, child, target, dropped } = setup()
    const files = [new File(["x"], "a.png", { type: "image/png" })]
    expect(drag("dragenter", pane, { files }).defaultPrevented).toBe(true)
    drag("dragenter", child, { files })
    drag("dragleave", pane, { files })
    expect(target.active.peek()).toBe(true)
    expect(drag("dragover", child, { files }).defaultPrevented).toBe(true)
    drag("drop", child, { files })
    expect(target.active.peek()).toBe(false)
    expect(dropped.map((list) => list.map((file) => file.name))).toEqual([["a.png"]])
  })

  it("takes nothing while the chat takes no files", () => {
    const pane = node()
    let takes = false
    const dropped: File[][] = []
    const target = new DropTarget({ onFiles: (files) => dropped.push([...files]), takes: () => takes })
    target.attach(pane as unknown as HTMLElement)
    const files = [new File(["x"], "a.png", { type: "image/png" })]
    drag("dragenter", pane, { files })
    expect(drag("dragover", pane, { files }).defaultPrevented).toBe(false)
    expect(target.active.peek()).toBe(false)
    expect(drag("drop", pane, { files }).defaultPrevented).toBe(false)
    expect(dropped).toEqual([])
    takes = true
    drag("dragover", pane, { files })
    drag("drop", pane, { files })
    expect(dropped).toHaveLength(1)
  })

  it("leaves text drags and drops the composer already took alone", () => {
    const { pane, child, target, dropped } = setup()
    expect(drag("dragenter", pane, { types: ["text/plain"] }).defaultPrevented).toBe(false)
    expect(target.active.peek()).toBe(false)
    const files = [new File(["x"], "a.png", { type: "image/png" })]
    drag("dragenter", pane, { files })
    drag("drop", child, { files, prevented: true })
    expect(target.active.peek()).toBe(false)
    expect(dropped).toEqual([])
  })

  it("resets when the drag leaves or is cancelled", () => {
    const { pane, target, detach } = setup()
    const files = [new File(["x"], "a.png", { type: "image/png" })]
    drag("dragenter", pane, { files })
    drag("dragleave", pane, { files })
    expect(target.active.peek()).toBe(false)
    drag("dragenter", pane, { files })
    view.dispatchEvent(new Event("dragend"))
    expect(target.active.peek()).toBe(false)
    drag("dragenter", pane, { files })
    detach()
    expect(target.active.peek()).toBe(false)
  })
})
