import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { InputPeer, Method, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { eq } from "drizzle-orm"
import { makeCandidateHttpApplication } from "@in/server/core/http/candidateApplication"
import { startCoreProductionServer, type CoreProductionServerHandle } from "@in/server/core/http/productionHost"
import { db } from "@in/server/db"
import { botCommands, botSkills } from "@in/server/db/schema"
import { SessionsModel } from "@in/server/db/models/sessions"
import { users } from "@in/server/db/schema/users"
import { MAX_MESSAGE_TEXT_UTF16_UNITS } from "@in/server/modules/encryption/limits"
import { HTTP_RPC_CONTENT_TYPE, HTTP_RPC_PATH } from "@in/server/realtime/httpRpc"
import { generateToken, hashToken } from "@in/server/utils/auth"
import { setupTestLifecycle, testUtils } from "./setup"

let server: CoreProductionServerHandle

/** What Python's `json.dumps` sends by default: six bytes for every character outside ASCII. */
const escaped = (value: unknown): string =>
  JSON.stringify(value).replace(/[\u0080-\uffff]/g, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)

const createBot = async (username: string) => {
  const [bot] = await db.insert(users).values({ firstName: username, username, bot: true, pendingSetup: false }).returning()
  const { token } = await generateToken(bot!.id)
  await SessionsModel.create({ userId: bot!.id, tokenHash: hashToken(token), personalData: {}, clientType: "api" })
  return { bot: bot!, token }
}

const post = async (method: string, token: string, body: string) => {
  const response = await fetch(`http://127.0.0.1:${server.port}/bot/${method}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body,
  })
  return { status: response.status, body: (await response.json()) as { ok: boolean; result?: any } }
}

// Every length below is the most the method's own validation accepts.
describe("largest bodies the API accepts", () => {
  setupTestLifecycle()

  beforeAll(async () => {
    server = await startCoreProductionServer({
      application: makeCandidateHttpApplication({ middleware: { isProduction: false } }),
      hostname: "127.0.0.1", inlineProtocolConfiguration: { enabled: false },
      markShuttingDown: () => {}, bindRealtimeServer: () => {},
    })
  })
  afterAll(() => server.shutdown())

  it("sends and edits the longest message", async () => {
    const { token } = await createBot("longtextbot")
    const reader = await testUtils.createUser("longtext-reader@example.com")
    const text = "語".repeat(MAX_MESSAGE_TEXT_UTF16_UNITS)
    const sent = await post("sendMessage", token, escaped({ user_id: reader.id, text, parse_markdown: false }))
    expect([sent.status, sent.body.ok]).toEqual([200, true])
    const messageId = sent.body.result.message.message_id
    const edited = await post("editMessageText", token,
      escaped({ user_id: reader.id, message_id: messageId, text: "字".repeat(MAX_MESSAGE_TEXT_UTF16_UNITS), parse_markdown: false }))
    expect([edited.status, edited.body.ok]).toEqual([200, true])
  })

  it("sends the longest message from a signed-in person", async () => {
    const sender = await testUtils.createUser("longtext-sender@example.com")
    const reader = await testUtils.createUser("longtext-receiver@example.com")
    await testUtils.createPrivateChat(sender, reader)
    const { token } = await generateToken(sender.id)
    await SessionsModel.create({ userId: sender.id, tokenHash: hashToken(token), personalData: {}, clientType: "api" })
    const text = "語".repeat(MAX_MESSAGE_TEXT_UTF16_UNITS)
    for (const [contentType, body] of [
      ["application/json", escaped({ peerUserId: reader.id, text })],
      ["application/x-www-form-urlencoded", new URLSearchParams({ peerUserId: `${reader.id}`, text }).toString()],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/sendMessage`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": contentType }, body,
      })
      expect([contentType, response.status, await response.json()]).toMatchObject([contentType, 200, { ok: true }])
    }
  })

  for (const [name, encode] of [["plain", JSON.stringify], ["escaped", escaped]] as const) {
    it(`publishes a full skill catalog, ${name}`, async () => {
      const { bot, token } = await createBot(`fullskills${name}`)
      const skills = Array.from({ length: 250 }, (_, index) => ({
        key: `${index}`.padEnd(256, "語"), name: "語".repeat(256), description: "語".repeat(4_000), sort_order: index,
      }))
      const response = await post("setMySkills", token, encode({ skills }))
      expect([response.status, response.body.ok]).toEqual([200, true])
      expect(await db.$count(botSkills, eq(botSkills.botUserId, bot.id))).toBe(250)
    })
  }

  it("publishes a full command menu", async () => {
    const { bot, token } = await createBot("fullcommandsbot")
    const commands = Array.from({ length: 100 }, (_, index) => ({
      command: `c${index}`.padEnd(32, "x"), description: "語".repeat(256), args_hint: "語".repeat(64), sort_order: index,
    }))
    const response = await post("setMyCommands", token, escaped({ commands }))
    expect([response.status, response.body.ok]).toEqual([200, true])
    expect(await db.$count(botCommands, eq(botCommands.botUserId, bot.id))).toBe(100)
  })

  it("sends a long message over HTTP RPC", async () => {
    const { space, users: [sender] } = await testUtils.createSpaceWithMembers("Long RPC", ["long-rpc@example.com"] as const)
    const { chat } = await testUtils.createThreadWithDialogAndMessage({ spaceId: space.id, user: sender, messageText: "first" })
    const { token } = await testUtils.createSessionForUser(sender.id, { clientType: "api" })
    const peerId = InputPeer.create({ type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } })
    const body = RpcCall.toBinary(RpcCall.create({
      method: Method.SEND_MESSAGE,
      input: { oneofKind: "sendMessage", sendMessage: { peerId, message: "語".repeat(68_000), randomId: 77n } },
    })) as Uint8Array<ArrayBuffer>
    expect(body.byteLength).toBeGreaterThan(200_000)
    const response = await fetch(`http://127.0.0.1:${server.port}${HTTP_RPC_PATH}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": HTTP_RPC_CONTENT_TYPE }, body,
    })
    expect(response.status).toBe(200)
    expect(RpcResult.fromBinary(new Uint8Array(await response.arrayBuffer())).result.oneofKind).toBe("sendMessage")
  })
})
