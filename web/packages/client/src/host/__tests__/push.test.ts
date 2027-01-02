import { Method, PushNotificationProvider, RpcError_Code } from "@inline-chat/protocol/core"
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

const target = { endpoint: "https://fcm.googleapis.com/fcm/send/a", p256dh: new Uint8Array(65).fill(4), auth: new Uint8Array(16) }

describe("push for this device", () => {
  it("tells the server where pushes go, and to stop", async () => {
    const mh = await boot()
    const asked: unknown[] = []
    mh.respond = (method, input) => {
      if (method !== Method.REGISTER_DEVICE && method !== Method.UNREGISTER_DEVICE) return undefined
      asked.push(input)
      return method === Method.REGISTER_DEVICE
        ? { result: { oneofKind: "registerDevice", registerDevice: {} } }
        : { result: { oneofKind: "unregisterDevice", unregisterDevice: {} } }
    }
    mh.intent("on", { kind: "registerPush", ...target })
    expect((await mh.final("on")).status).toBe("confirmed")
    mh.intent("off", { kind: "unregisterPush" })
    expect((await mh.final("off")).status).toBe("confirmed")
    const webPush = { endpoint: target.endpoint, p256Dh: target.p256dh, auth: target.auth }
    expect(asked).toMatchObject([
      {
        oneofKind: "registerDevice",
        registerDevice: { notificationMethod: { provider: PushNotificationProvider.WEB_PUSH, method: { oneofKind: "webPush", webPush } } },
      },
      { oneofKind: "unregisterDevice" },
    ])
  })

  it("says when the server refuses, as one without Web Push does", async () => {
    const mh = await boot()
    mh.fail = (input) => (input.oneofKind === "registerDevice" ? RpcError_Code.BAD_REQUEST : undefined)
    mh.intent("on", { kind: "registerPush", ...target })
    expect((await mh.final("on")).status).toBe("rejected")
  })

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
