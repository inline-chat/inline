import {
  AgentRunState,
  AgentRuntime,
  AgentRuntimeStatus,
  AgentSession,
  AgentSessionControl,
  AgentWaitingReason,
  RpcError_Code,
  type Update,
} from "@inline-chat/protocol/core"
import { rowKey, type AgentWorkResource } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { chatPeer } from "../../testing/server-model/protocol"
import { ModelHost } from "./model-host"

/**
 * What agents do in the chat on screen, through the real host: asked for when
 * the chat opens and on each connection, kept current by updates in any
 * order, never stored, and stopped once.
 */

const chat = makeChatId(10)
const BOT = 2n
const { WORKING, WAITING, STOPPING, IDLE } = AgentRunState

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

type Report = { id?: bigint; chat?: bigint; bot?: bigint; run: AgentRunState; revision: bigint; updatedAt?: bigint; parent?: bigint }

const session = ({ id = 1n, chat = 10n, bot = BOT, run, revision, updatedAt = revision, parent }: Report) =>
  AgentSession.create({
    id,
    peerId: chatPeer(chat),
    botUserId: bot,
    ...(parent ? { parentChatId: parent } : {}),
    state: { runState: run, revision, updatedAt },
  })

const boot = async ({ online = true } = {}) => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(BOT, "Codex")
  mh.model.addUser(3n, "Bo")
  mh.model.addChat({ id: 10n, title: "Checkout", participants: [BOT, 3n] })
  mh.model.addChat({ id: 11n, title: "Reply", participants: [BOT, 3n] })
  const server = { sessions: [] as AgentSession[], asked: 0, runtime: undefined as AgentRuntimeStatus | undefined, askedRuntime: 0 }
  mh.respond = (_method, input) => {
    if (input.oneofKind === "getAgentSessionStates") {
      server.asked += 1
      return { result: { oneofKind: "getAgentSessionStates", getAgentSessionStates: { sessions: server.sessions } } }
    }
    if (input.oneofKind === "getAgentRuntime") {
      server.askedRuntime += 1
      const runtime = server.runtime !== undefined ? AgentRuntime.create({ botUserId: BOT, status: server.runtime }) : undefined
      return { result: { oneofKind: "getAgentRuntime", getAgentRuntime: { runtime } } }
    }
    if (input.oneofKind === "controlAgentSession") {
      return { result: { oneofKind: "controlAgentSession", controlAgentSession: { interactionId: 5n } } }
    }
    return undefined
  }
  await mh.seedDisk()
  await mh.start(online ? {} : { online: false })
  const push = async (...reports: Report[]) => {
    await mh.transport.pushUpdates(
      reports.map(
        (report) =>
          ({ update: { oneofKind: "agentSessionState", agentSessionState: { agentSession: session(report), bucketPeerId: chatPeer(10n) } } }) as Update,
      ),
    )
    await mh.synced()
  }
  const states = (sub = 5) => (mh.ui.state.resources.get(sub) as AgentWorkResource).work.map(({ state }) => state)
  const open = async (sub = 5, chatId = chat) => {
    mh.ui.subscribeTo(sub, { kind: "agentWork", chatId })
    await mh.synced()
  }
  return { mh, server, push, states, open }
}

describe("what agents do in a chat", () => {
  it("asks when the chat opens, and lists who works with their name", async () => {
    const { mh, server, states, open } = await boot()
    server.sessions = [session({ id: 7n, run: WORKING, revision: 3n })]
    await open()
    expect(mh.ui.state.resources.get(5)).toEqual({
      kind: "agentWork",
      work: [{ botUserId: "2", sessionId: "7", state: "working" }],
    })
    expect(mh.ui.state.lists.get(5)).toEqual([rowKey("user", "2")])
    expect(server.asked).toBe(1)
    // Opened again: what was held shows, and the server is asked once more.
    mh.ui.post({ kind: "unsubscribe", sub: 5 })
    server.sessions = []
    await open(6)
    expect(states(6)).toEqual([])
    expect(server.asked).toBe(2)
  })

  it("asks again after a refusal, once something happens in the chat", async () => {
    const { mh, server, push, states, open } = await boot()
    mh.fail = (input) => (input.oneofKind === "getAgentSessionStates" ? RpcError_Code.INTERNAL_ERROR : undefined)
    await open()
    mh.fail = undefined
    server.sessions = [session({ id: 7n, run: WAITING, revision: 3n })]
    await push({ id: 7n, run: WORKING, revision: 2n })
    expect(server.asked).toBe(1)
    expect(states()).toEqual(["waiting"])
  })

  it("follows updates by revision, whatever order they come in", async () => {
    const { push, states, open } = await boot()
    await open()
    await push({ run: WORKING, revision: 4n })
    expect(states()).toEqual(["working"])
    await push({ run: STOPPING, revision: 6n })
    await push({ run: WORKING, revision: 5n })
    expect(states()).toEqual(["stopping"])
    await push({ run: IDLE, revision: 7n })
    expect(states()).toEqual([])
    await push({ run: WORKING, revision: 6n })
    expect(states()).toEqual([])
  })

  it("shows the newer of an agent's sessions, and work that moved only where it went", async () => {
    const { push, states, open } = await boot()
    await open()
    await open(6, makeChatId(11))
    await push({ id: 1n, run: WAITING, revision: 1n, updatedAt: 20n })
    await push({ id: 2n, run: WORKING, revision: 9n, updatedAt: 10n })
    expect(states()).toEqual(["waiting"])
    await push({ id: 1n, chat: 11n, parent: 10n, run: WAITING, revision: 1n, updatedAt: 20n })
    expect(states()).toEqual([])
    expect(states(6)).toEqual(["waiting"])
  })

  it("says what an agent waits for, whom it asks and where", async () => {
    const { mh, push, open } = await boot()
    await open()
    const waiting = session({ run: WAITING, revision: 2n })
    Object.assign(waiting.state!, {
      waitingReason: AgentWaitingReason.APPROVAL,
      attention: { kind: 1, userIds: [1n], messageId: 40n },
      detail: "cargo test",
    })
    await mh.transport.pushUpdates([
      { update: { oneofKind: "agentSessionState", agentSessionState: { agentSession: waiting, bucketPeerId: chatPeer(10n) } } } as Update,
    ])
    await mh.synced()
    const work = () => (mh.ui.state.resources.get(5) as AgentWorkResource).work
    expect(work()).toEqual([
      { botUserId: "2", sessionId: "1", state: "waiting", waitingFor: "approval", attention: { userIds: ["1"], messageId: "40" }, detail: "cargo test" },
    ])
    await push({ run: WORKING, revision: 3n })
    expect(work()).toEqual([{ botUserId: "2", sessionId: "1", state: "working" }])
  })

  it("asks again on a new connection, and lets go of what ended meanwhile", async () => {
    const { mh, server, push, states, open } = await boot()
    server.sessions = [session({ run: WORKING, revision: 3n })]
    await open()
    expect(states()).toEqual(["working"])
    server.sessions = []
    await mh.reconnect()
    expect(server.asked).toBe(2)
    expect(states()).toEqual([])
    await push({ id: 9n, run: WORKING, revision: 1n, updatedAt: 9n })
    expect(states()).toEqual(["working"])
  })

  it("asks once it is online about a chat that was opened before", async () => {
    const { mh, server, states } = await boot({ online: false })
    server.sessions = [session({ run: WORKING, revision: 3n })]
    mh.ui.subscribeTo(5, { kind: "agentWork", chatId: chat })
    await mh.time.advance(100)
    expect(server.asked).toBe(0)
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.synced()
    expect(server.asked).toBe(1)
    expect(states()).toEqual(["working"])
  })

  it("shows nothing for an agent whose bridge went offline before the chat was opened, and asks about it once", async () => {
    const { mh, server, states, open } = await boot()
    server.sessions = [session({ run: WORKING, revision: 3n })]
    server.runtime = AgentRuntimeStatus.OFFLINE
    await open()
    expect(states()).toEqual([])
    mh.ui.post({ kind: "unsubscribe", sub: 5 })
    await open(6)
    expect(states(6)).toEqual([])
    expect(server.askedRuntime).toBe(1)
    server.runtime = AgentRuntimeStatus.ONLINE
    await mh.reconnect()
    expect(states(6)).toEqual(["working"])
  })

  it("shows nothing for an agent whose bridge is offline", async () => {
    const { mh, push, states, open } = await boot()
    await open()
    await push({ run: WORKING, revision: 3n })
    const runtime = (status: AgentRuntimeStatus) =>
      ({ update: { oneofKind: "agentRuntime", agentRuntime: { runtime: { botUserId: BOT, status } } } }) as Update
    await mh.transport.pushUpdates([runtime(AgentRuntimeStatus.OFFLINE)])
    await mh.synced()
    expect(states()).toEqual([])
    await mh.transport.pushUpdates([runtime(AgentRuntimeStatus.ONLINE)])
    await mh.synced()
    expect(states()).toEqual(["working"])
  })

  it("stops a session once and carries the agent's answer", async () => {
    const { mh, server, open } = await boot()
    server.sessions = [session({ id: 7n, run: WORKING, revision: 3n })]
    await open()
    mh.intent("stop", { kind: "stopAgent", chatId: chat, sessionId: "7" })
    setTimeout(() => {
      void mh.transport.pushUpdates([
        {
          update: {
            oneofKind: "messageActionAnswered",
            messageActionAnswered: { interactionId: 5n, ui: { kind: { oneofKind: "toast", toast: { text: "Nothing to stop" } } } },
          },
        } as Update,
      ])
    }, 500)
    expect(await mh.final("stop")).toMatchObject({ status: "confirmed", answer: { kind: "toast", text: "Nothing to stop" } })
    const sent = mh.extraRpcs.flatMap(({ input }) => (input.oneofKind === "controlAgentSession" ? [input.controlAgentSession] : []))
    expect(sent).toEqual([{ agentSessionId: 7n, op: AgentSessionControl.STOP }])
  })

  it("says why when the account may not stop it", async () => {
    const { mh, open } = await boot()
    await open()
    mh.fail = (input) => (input.oneofKind === "controlAgentSession" ? RpcError_Code.AGENT_GRANT_REQUIRED : undefined)
    mh.intent("stop", { kind: "stopAgent", chatId: chat, sessionId: "7" })
    expect(await mh.final("stop")).toMatchObject({ status: "rejected", reason: "server", message: "You don't have access to this agent." })
  })
})
