import { afterEach, describe, expect, it } from "vitest"
import { HIDDEN_WITH_PUSH_MS } from "../account-core"
import { ModelHost } from "./model-host"

/** Web Push for this device: the server is told, and a hidden app that has it gives its connection up. */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  await mh.seedDisk()
  await mh.start()
  return mh
}

describe("push for this device", () => {
  it("while a push stands in for it, a hidden app's connection ends within seconds and is back with the app", async () => {
    const mh = await boot()
    const connected = () => mh.transport.state === "connected"
    const visible = (visible: boolean) => mh.ui.post({ kind: "signal", signal: { kind: "visibility", visible } })
    mh.ui.post({ kind: "signal", signal: { kind: "pushWhenHidden", on: true } })
    await mh.time.advance(60_000)
    expect(connected()).toBe(true)

    visible(false)
    await mh.time.advance(HIDDEN_WITH_PUSH_MS / 2)
    expect(connected()).toBe(true)
    await mh.until(() => !connected(), "closed", HIDDEN_WITH_PUSH_MS)
    visible(true)
    await mh.until(connected, "back")

    // Turned off: a hidden app keeps it again.
    mh.ui.post({ kind: "signal", signal: { kind: "pushWhenHidden", on: false } })
    visible(false)
    await mh.time.advance(60_000)
    expect(connected()).toBe(true)
  })
})
