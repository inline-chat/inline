/** The app closes, or the account signs out, while what was just done is still being written. */
import type { DialogRow, MessageRow } from "@inline/core-protocol"
import { chatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

const plan = chatId(10)

let host: ModelHost
afterEach(() => host.dispose())

const subscribe = () => {
  host.ui.subscribeTo(2, { kind: "chatWindow", chatId: plan, anchor: "latest" })
  host.ui.subscribeTo(3, { kind: "sidebar", mode: "archived" })
}

/** A message is sent and its chat archived, and the disk takes its time. */
const busy = async () => {
  host = new ModelHost()
  host.model.addUser(2n, "Ada")
  host.model.addChat({ id: 10n, title: "Plan", participants: [2n] })
  await host.seedDisk()
  await host.start()
  subscribe()
  await host.synced()
  const release = host.disk.holdWrites()
  host.intent("send", { kind: "sendText", chatId: plan, clientKey: "601", text: "on my way" })
  host.intent("archive", { kind: "setDialogArchived", chatId: plan, archived: true })
  await host.time.advance(20)
  setTimeout(release, 100)
}

describe("with a message still being written", () => {
  it("closing ends, and what was done is there the next time", async () => {
    await busy()
    await host.stop()
    await host.start({ online: false })
    subscribe()
    await host.synced()
    expect((host.ui.rows(2) as MessageRow[]).map(({ text }) => text)).toEqual(["on my way"])
    expect(host.ui.rows(3)).toMatchObject([{ chatId: plan, archived: true }] satisfies Partial<DialogRow>[])
  })

  it("signing out ends, and leaves nothing", async () => {
    await busy()
    host.ui.post({ kind: "session", action: "signOut" })
    await host.until(() => host.ui.core(1)?.phase === "signedOut", "signed out", 5_000)
    expect(host.ui.core(1)?.erased).toBe("complete")
    expect(await host.disk.count("message")).toBe(0)
  })
})
