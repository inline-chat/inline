import { Method } from "@inline-chat/protocol/core"
import { chatId as makeChatId, userId as makeUserId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind } from "../../database/models"
import { getDialogId } from "../../realtime/transactions/mappers"
import { ModelHost } from "./model-host"

/**
 * `openDirectChat` against the real host: the viewer's chat with a person
 * opens from the device when it is there, connected or not; only a new one
 * asks the server.
 */

const ada = makeUserId(2)
const bea = makeUserId(3)
const direct = makeChatId(20)

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const boot = async (options: { online?: boolean; open?: boolean } = {}) => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addUser(3n, "Bea")
  await mh.seedDisk([
    { kind: DbObjectKind.Chat, id: direct, title: "Ada", peerUserId: ada },
    { kind: DbObjectKind.Dialog, id: getDialogId({ peerUserId: ada }), chatId: direct, peerUserId: ada, open: options.open ?? true },
  ])
  await mh.start(options.online === false ? { online: false } : {})
  return mh
}

const asked = (mh: ModelHost, method: Method) => mh.model.rpcLog.filter((entry) => entry.method === method).length

describe("openDirectChat", () => {
  it("answers from the device without asking the server", async () => {
    const mh = await boot()
    const before = asked(mh, Method.GET_CHAT)
    mh.intent("open", { kind: "openDirectChat", userId: ada })
    expect(await mh.final("open")).toMatchObject({ status: "confirmed", created: { chatId: direct } })
    expect(asked(mh, Method.GET_CHAT)).toBe(before)
  })

  it("answers offline too", async () => {
    const mh = await boot({ online: false })
    mh.intent("open", { kind: "openDirectChat", userId: ada })
    expect(await mh.final("open")).toMatchObject({ status: "confirmed", created: { chatId: direct } })
  })

  it("puts a closed chat back in the sidebar", async () => {
    const mh = await boot({ open: false })
    mh.intent("open", { kind: "openDirectChat", userId: ada })
    expect((await mh.final("open")).status).toBe("confirmed")
    await mh.until(() => asked(mh, Method.UPDATE_DIALOG_OPEN) === 1, "opened on the server")
  })

  it("asks the server for a person with no chat here, and says so offline", async () => {
    const mh = await boot()
    const before = asked(mh, Method.GET_CHAT)
    mh.intent("new", { kind: "openDirectChat", userId: bea })
    await mh.final("new")
    expect(asked(mh, Method.GET_CHAT)).toBe(before + 1)

    const offline = await boot({ online: false })
    offline.intent("new", { kind: "openDirectChat", userId: bea })
    expect(await offline.final("new")).toMatchObject({ status: "rejected", reason: "offline" })
  })
})

describe("the `user` query", () => {
  it("has the dialog of the viewer's chat with them after the person, from its first answer", async () => {
    const mh = await boot({ online: false, open: false })
    mh.ui.subscribeTo(5, { kind: "user", userId: ada })
    mh.ui.subscribeTo(6, { kind: "user", userId: bea })
    await mh.until(() => mh.ui.rows(5).length > 0 && mh.ui.state.lists.has(6), "answered")
    expect(mh.ui.rows(5)).toMatchObject([{ kind: "user", id: ada }, { kind: "dialog", chatId: direct, peerUserId: ada }])
    expect(mh.ui.rows(6)).toMatchObject([{ kind: "user", id: bea }])
  })
})
