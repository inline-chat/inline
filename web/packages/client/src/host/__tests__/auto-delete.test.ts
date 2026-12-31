import { Chat, RpcError_Code, Update } from "@inline-chat/protocol/core"
import type { ChatRow } from "@inline/core-protocol"
import { chatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { chatRow } from "../../queries/rows"
import { upsertChat } from "../../realtime/transactions/mappers"
import { ModelHost } from "./model-host"

/** How long a chat keeps its messages: read from the server, and set, through the real host. */

const WEEK = 604_800
const chat = chatId(10)
const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const changed = (autoDeletePeriod: number) =>
  Update.create({ update: { oneofKind: "chatInfo", chatInfo: { chatId: 10n, autoDeletePeriod } } })

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(3n, "Bo")
  mh.model.addChat({ id: 10n, title: "Launch", participants: [3n] })
  // As a device from before it kept the period has it.
  await mh.seedDisk()
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "chat", chatId: chat })
  await mh.synced()
  const row = () => (mh.ui.rows(2) as ChatRow[]).find((each) => each.kind === "chat")
  return { mh, row }
}

describe("a chat's auto-delete period", () => {
  it("follows the server's updates, and goes when it is turned off", async () => {
    const { mh, row } = await boot()
    expect(row()?.autoDeletePeriod).toBeUndefined()
    await mh.transport.pushUpdates([changed(WEEK)])
    await mh.until(() => row()?.autoDeletePeriod === WEEK, "the period")
    expect(row()?.title).toBe("Launch")
    await mh.transport.pushUpdates([changed(0)])
    await mh.until(() => row()?.autoDeletePeriod === undefined, "off")
  })

  it("comes and goes with a copy of the chat", () => {
    const db = new Db({ autoHydrate: false })
    const stored = () => chatRow(db.get(db.ref(DbObjectKind.Chat, chat))!)
    upsertChat(db, Chat.create({ id: 10n, title: "Launch", autoDeletePeriod: WEEK }))
    expect(stored().autoDeletePeriod).toBe(WEEK)
    upsertChat(db, Chat.create({ id: 10n, title: "Launch" }))
    expect(stored().autoDeletePeriod).toBeUndefined()
  })

  it("is set on the server, and shows with its answer", async () => {
    const { mh, row } = await boot()
    mh.respond = (_method, input) =>
      input.oneofKind === "setChatAutoDelete"
        ? { result: { oneofKind: "setChatAutoDelete", setChatAutoDelete: { updates: [changed(input.setChatAutoDelete.period)] } } }
        : undefined
    mh.intent("on", { kind: "setChatAutoDelete", chatId: chat, period: WEEK })
    expect((await mh.final("on")).status).toBe("confirmed")
    await mh.synced()
    expect(row()?.autoDeletePeriod).toBe(WEEK)
    const sent = mh.extraRpcs.flatMap(({ input }) => (input.oneofKind === "setChatAutoDelete" ? [input.setChatAutoDelete] : []))
    expect(sent).toMatchObject([{ peerId: { type: { chat: { chatId: 10n } } }, period: WEEK }])
  })

  it("stays as it was when the server refuses", async () => {
    const { mh, row } = await boot()
    mh.respond = (_method, input) =>
      input.oneofKind === "setChatAutoDelete" ? { error: { code: RpcError_Code.SPACE_ADMIN_REQUIRED, message: "no" } } : undefined
    mh.intent("on", { kind: "setChatAutoDelete", chatId: chat, period: WEEK })
    expect((await mh.final("on")).status).toBe("rejected")
    expect(row()?.autoDeletePeriod).toBeUndefined()
  })
})
