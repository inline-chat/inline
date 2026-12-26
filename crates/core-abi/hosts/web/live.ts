/**
 * Two accounts on the shared core write to one chat on a real server while their connections are cut.
 * A third client is killed and started again from what it stored. Afterwards each must hold every
 * message once.
 *
 *   bun live.ts <realtime-url> <seconds> <fixture.json>...
 *
 * `live.sh` starts a server with a throwaway database and runs this.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Method, RpcCall, RpcResult, Update, type InputPeer } from "@inline-chat/protocol/core"
import { Account, unbase64, type Store } from "./account"
import { SharedCore, type Bytes, type Cursor, type Start, type StoreResult, type Write } from "./core"

class MemoryStore implements Store {
  readonly cursors = new Map<string, Cursor>()
  readonly chats = new Map<bigint, Map<bigint, string>>()
  private lastSyncDate = 0
  repairs = 0

  async load(): Promise<Start["restored"]> {
    return { lastSyncDate: this.lastSyncDate, cursors: [...this.cursors].map(([bucket, cursor]) => [bucket, ...cursor]) }
  }

  async write(write: Write, call: (request: RpcCall) => Promise<RpcResult["result"]>): Promise<StoreResult> {
    switch (write[0]) {
      case "Apply": {
        const [, bucket, , expected, through, updates] = write
        return this.move(bucket, expected, through, () => updates.forEach((update) => this.apply(update)))
      }
      case "ApplyDirect":
        write[1].forEach((update) => this.apply(update))
        return ["Done"]
      case "Seed":
        return this.move(write[1], write[2], write[3], () => {})
      case "Repair": {
        const [, bucket, expected, target] = write
        const [kind, id] = bucket.split(":")
        const messages = kind === "chat" ? await history(BigInt(id!), call) : undefined
        this.repairs += 1
        return this.move(bucket, expected, target, () => messages && this.chats.set(BigInt(id!), messages))
      }
      case "SaveCheckpoint":
        this.lastSyncDate = write[1]
        return ["Done"]
    }
  }

  private move(bucket: string, expected: Cursor, to: Cursor, apply: () => void): StoreResult {
    const current = this.cursors.get(bucket) ?? [0, 0]
    if (current[0] !== expected[0]) return ["Conflict", ...current]
    apply()
    this.cursors.set(bucket, to)
    return ["Committed", ...to, false]
  }

  private apply(bytes: Bytes) {
    const { update } = Update.fromBinary(unbase64(bytes))
    if (update.oneofKind === "newMessage" && update.newMessage.message) {
      const { chatId, id, message } = update.newMessage.message
      this.messages(chatId).set(id, message ?? "")
    }
  }

  messages(chatID: bigint) {
    const messages = this.chats.get(chatID) ?? new Map<bigint, string>()
    this.chats.set(chatID, messages)
    return messages
  }
}

async function history(chatID: bigint, call: (request: RpcCall) => Promise<RpcResult["result"]>) {
  const result = await call({
    method: Method.GET_CHAT_HISTORY,
    input: { oneofKind: "getChatHistory", getChatHistory: { peerId: peer(chatID), limit: 1000 } },
  })
  if (result.oneofKind !== "getChatHistory") throw new Error("no history")
  return new Map(result.getChatHistory.messages.map((message) => [message.id, message.message ?? ""]))
}

const peer = (chatID: bigint): InputPeer => ({ type: { oneofKind: "chat", chat: { chatId: chatID } } })
const sleep = (time: number) => new Promise((resolve) => setTimeout(resolve, time))

async function until(what: string, isTrue: () => boolean, limit = 60_000) {
  const deadline = Date.now() + limit
  while (!isTrue()) {
    if (Date.now() > deadline) throw new Error(`never: ${what}`)
    await sleep(20)
  }
}

const [url, seconds, ...fixtures] = process.argv.slice(2)
const [one, two, three] = fixtures.map((path) => JSON.parse(readFileSync(path, "utf8")) as { userId: number; token: string })
if (!url || !one || !two || !three) throw new Error("usage: bun live.ts <realtime-url> <seconds> <three fixtures>")
const { token } = three
const root = join(import.meta.dir, "../../../..")
const core = await SharedCore.load(readFileSync(join(root, "target/wasm32-unknown-unknown/wasm/inline_core_abi.wasm")))

async function start(token: string, store = new MemoryStore()) {
  const client = { store, isSettled: false, isOnline: false, connections: 0, problems: 0, account: undefined as unknown as Account }
  client.account = await Account.start(core, {
    url: url!,
    token,
    store,
    onStatus: (link, isCatchingUp) => {
      client.isSettled = link === "Online" && !isCatchingUp
      if (link === "Online" && !client.isOnline) client.connections += 1
      client.isOnline = link === "Online"
    },
    onProblem: () => (client.problems += 1),
  })
  return client
}

const clients = [await start(one.token), await start(two.token), await start(token)]
await until("both online", () => clients.every((client) => client.isSettled))
const created = await clients[0]!.account.call(
  {
    method: Method.CREATE_CHAT,
    input: {
      oneofKind: "createChat",
      createChat: { title: "Shared core", isPublic: false, participants: [two, three].map((user) => ({ userId: BigInt(user.userId) })) },
    },
  },
  "Once",
)
if (created.oneofKind !== "createChat" || !created.createChat.chat) throw new Error("no chat")
const chatID = created.createChat.chat.id

const expected = new Set<string>()
const end = Date.now() + Number(seconds) * 1000
let cuts = 0
let restarts = 0
async function write(client: (typeof clients)[number], name: string) {
  for (let index = 0; Date.now() < end; index += 1) {
    const text = `${name} ${index}`
    // The random ID makes sending it twice harmless.
    const randomId = crypto.getRandomValues(new BigInt64Array(1))[0]!
    const sent = await client.account.call(
      {
        method: Method.SEND_MESSAGE,
        input: { oneofKind: "sendMessage", sendMessage: { peerId: peer(chatID), message: text, randomId } },
      },
      "Safe",
    )
    if (sent.oneofKind === "sendMessage") client.account.received(sent.sendMessage.updates)
    expected.add(text)
    await sleep(Math.random() * 30)
  }
}
async function cut() {
  while (Date.now() < end) {
    await sleep(300 + Math.random() * 1500)
    const index = Math.floor(Math.random() * clients.length)
    const client = clients[index]!
    if (index === 2) {
      client.account.stop()
      clients[2] = await start(token, client.store)
      restarts += 1
    } else {
      client.account.cut()
      cuts += 1
    }
  }
}
await Promise.all([write(clients[0]!, "one"), write(clients[1]!, "two"), cut()])

const texts = (client: (typeof clients)[number]) => [...client.store.messages(chatID).values()]
const state = () =>
  clients.map(({ store, isSettled, problems }) => ({
    isSettled,
    problems,
    messages: store.chats.get(chatID)?.size,
    cursors: Object.fromEntries(store.cursors),
  }))
await until("every client has every message", () => clients.every((client) => client.isSettled && texts(client).length >= expected.size))
  .catch((error) => {
    console.error(`${expected.size} messages were sent`, JSON.stringify(state(), undefined, 1))
    throw error
  })
for (const client of clients) {
  const got = texts(client)
  const lost = [...expected].filter((text) => !got.includes(text))
  if (lost.length > 0 || new Set(got).size !== got.length) throw new Error(`lost ${lost}, or twice, of ${got.length}`)
}
const cursors = clients.map((client) => client.store.cursors.get(`chat:${chatID}`)?.[0])
if (new Set(cursors).size !== 1) throw new Error(`cursors differ: ${cursors}`)
console.log(
  `ALL RIGHT: ${expected.size} messages in ${clients.length} clients, ${cuts} cuts, ${restarts} restarts, ` +
    `${clients.map((client) => client.connections)} connections, ${clients.map((client) => client.store.repairs)} repairs`,
)
for (const client of clients) client.account.stop()
process.exit(0)
