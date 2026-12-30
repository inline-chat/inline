import { describe, expect, it } from "vitest"
import { sidebarNotice } from "./status"

const ready = { kind: "none" } as const
const ok = { kind: "ok" } as const

describe("the line above the sidebar's buttons", () => {
  it("is empty while everything works", () => {
    expect(sidebarNotice(ready, undefined, ok)).toBeUndefined()
  })

  it("says full storage first: nothing can be sent until it is freed", () => {
    const notice = sidebarNotice({ kind: "banner", banner: "storageFull" }, "connecting", ok)
    expect(notice?.text).toBe("Storage is full")
    expect(notice?.detail).toContain("can't be saved")
  })

  it("names the connection state the display rule lets through", () => {
    expect(sidebarNotice({ kind: "header" }, "waitingForNetwork", { kind: "offline" })).toEqual({ text: "Waiting for network…", passing: true })
  })

  it("offers a retry for chats that stopped updating, and stays quiet when a retry cannot help", () => {
    const stalled = { kind: "syncStalled", stalls: [] } as const
    expect(sidebarNotice(ready, undefined, { ...stalled, retryable: true })).toMatchObject({ retry: true })
    expect(sidebarNotice(ready, undefined, { ...stalled, retryable: false })).toBeUndefined()
  })

  it("puts what changes, and what a retry helps, before the standing note of a private window", () => {
    const kept = { kind: "banner", banner: "storageNotKept" } as const
    expect(sidebarNotice(kept, undefined, ok)?.text).toBe("Not saved on this device")
    expect(sidebarNotice(kept, "connecting", ok)?.text).toBe("Connecting…")
    expect(sidebarNotice(kept, undefined, { kind: "syncStalled", stalls: [], retryable: true })).toMatchObject({ retry: true })
  })
})
