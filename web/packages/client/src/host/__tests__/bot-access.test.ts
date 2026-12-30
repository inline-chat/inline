import { AgentAccess, AgentGrantOperation, Method, RpcError_Code, type Update } from "@inline-chat/protocol/core"
import type { UserRow } from "@inline/core-protocol"
import { chatId as makeChatId, userId as makeUserId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind, type DbModel } from "../../database/models"
import { getDialogId } from "../../realtime/transactions/mappers"
import { ModelHost } from "./model-host"

/**
 * Whether the viewer may message the bot of the direct chat on screen: the
 * server says, each time the chat is opened and on each connection, and its
 * last answer stays on the device. Nothing but a clear no is ever told.
 */

const BOT = 2n
const OWNER = 3n
const bot = makeUserId(BOT)
const direct = makeChatId(20)

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const disk: DbModel[] = [
  { kind: DbObjectKind.User, id: bot, firstName: "Codex", bot: true },
  { kind: DbObjectKind.Chat, id: direct, title: "Codex", peerUserId: bot },
  { kind: DbObjectKind.Dialog, id: getDialogId({ peerUserId: bot }), chatId: direct, peerUserId: bot, open: true },
]

const boot = async ({ online = true, seed = disk, strangeOwner = false } = {}) => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(BOT, "Codex")
  if (!strangeOwner) mh.model.addUser(OWNER, "Ava")
  const server = { access: [AgentAccess.create({ botUserId: BOT, ownerUserId: OWNER })] as AgentAccess[], fails: false }
  mh.respond = (_method, input) => {
    if (input.oneofKind === "getAgentAccess") {
      expect(input.getAgentAccess.botUserIds).toEqual([BOT])
      if (server.fails) return { error: { code: RpcError_Code.INTERNAL_ERROR, message: "no" } }
      return { result: { oneofKind: "getAgentAccess", getAgentAccess: { isOwner: false, operations: [], access: server.access } } }
    }
    if (input.oneofKind === "getUsers") {
      return { result: { oneofKind: "getUsers", getUsers: { users: [{ id: OWNER, firstName: "Ava", min: true }] } } }
    }
    return undefined
  }
  await mh.seedDisk(seed)
  await mh.start(online ? {} : { online: false })
  return { mh, server }
}

const open = async (mh: ModelHost, sub = 5) => {
  mh.ui.subscribeTo(sub, { kind: "chat", chatId: direct })
  await mh.synced()
}
const user = (mh: ModelHost, id = BOT) => mh.ui.state.rows.get(`user:${id}`) as UserRow | undefined
const noAccess = (mh: ModelHost) => user(mh)?.noAccess
const asked = (mh: ModelHost) => mh.model.rpcLog.filter(({ method }) => method === Method.GET_AGENT_ACCESS).length
const grant = (operations: AgentGrantOperation[]) =>
  ({
    update: {
      oneofKind: "agentGrant",
      agentGrant: { botUserId: BOT, userId: 1n, revision: 9n, grant: { id: 1n, botUserId: BOT, userId: 1n, operations, revision: 9n, date: 1n } },
    },
  }) as Update

describe("the bot of a direct chat", () => {
  it("says whose it is when the viewer may not message it, with the owner's name", async () => {
    const { mh } = await boot()
    await open(mh)
    expect(noAccess(mh)).toEqual({ ownerUserId: "3" })
    expect(user(mh, OWNER)?.firstName).toBe("Ava")
    expect(asked(mh)).toBe(1)
  })

  it("reads an owner the device does not know", async () => {
    const { mh } = await boot({ strangeOwner: true })
    await open(mh)
    await mh.until(() => user(mh, OWNER) !== undefined, "the owner")
    expect(user(mh, OWNER)?.firstName).toBe("Ava")
  })

  it("says nothing about a bot one may message, or may answer: no operations is not a no", async () => {
    for (const may of [{ canMessage: true }, { canReply: true }]) {
      const { mh, server } = await boot()
      server.access = [AgentAccess.create({ botUserId: BOT, ownerUserId: OWNER, ...may })]
      await open(mh)
      expect(asked(mh)).toBe(1)
      expect(user(mh)).toBeDefined()
      expect(noAccess(mh)).toBeUndefined()
    }
  })

  it("says that a bot the server leaves out was deleted", async () => {
    const { mh, server } = await boot()
    server.access = []
    await open(mh)
    expect(noAccess(mh)).toEqual({ deleted: true })
  })

  it("says nothing when the server does not answer", async () => {
    const { mh, server } = await boot()
    server.fails = true
    await open(mh)
    expect(asked(mh)).toBeGreaterThan(0)
    expect(noAccess(mh)).toBeUndefined()
  })

  it("keeps the last answer on the device, also through a new copy of the bot", async () => {
    const { mh } = await boot({ online: false, seed: [{ ...disk[0], noAccess: { ownerUserId: makeUserId(OWNER) } } as DbModel, ...disk.slice(1)] })
    await open(mh)
    expect(noAccess(mh)).toEqual({ ownerUserId: "3" })
    expect(asked(mh)).toBe(0)
    // On the connection it is asked again.
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.until(() => asked(mh) === 1, "asked")
  })

  it("asks again when it is opened again, and when access changed", async () => {
    const { mh, server } = await boot()
    await open(mh)
    server.access = [AgentAccess.create({ botUserId: BOT, ownerUserId: OWNER, canMessage: true, operations: [AgentGrantOperation.INVOKE] })]
    await mh.transport.pushUpdates([grant([AgentGrantOperation.INVOKE])])
    await mh.synced()
    expect(noAccess(mh)).toBeUndefined()
    expect(asked(mh)).toBe(2)
    mh.ui.post({ kind: "unsubscribe", sub: 5 })
    server.access = [AgentAccess.create({ botUserId: BOT, ownerUserId: OWNER })]
    await open(mh, 6)
    expect(noAccess(mh)).toEqual({ ownerUserId: "3" })
    expect(asked(mh)).toBe(3)
  })

  it("does not ask about a person", async () => {
    const { mh } = await boot({ seed: [{ ...disk[0], bot: undefined } as DbModel, ...disk.slice(1)] })
    await open(mh)
    expect(asked(mh)).toBe(0)
  })
})
