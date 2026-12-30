import { AgentOutputMode, AgentRunState, AgentSession, RpcError_Code, type AgentThreadContext, type RpcCall, type Update } from "@inline-chat/protocol/core"
import { AGENT_SETTING, type AgentSettingsResource, type ChatAgentsResource, type Intent, type TxId } from "@inline/core-protocol"
import { chatId as makeChatId, userId as makeUserId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind } from "../../database/models"
import { DemoAgentSettings } from "../../testing/demo-agent-settings"
import { encodeChat } from "../../testing/server-model"
import { chatPeer } from "../../testing/server-model/protocol"
import { goesBackToDefaults } from "../agent-requests"
import { ModelHost, SELF } from "./model-host"

/**
 * An agent's settings through the real host, against a bridge that keeps one
 * document per chat: asked once per connection, shown from this device before
 * it answers, changed at once and in order, and put back when refused.
 */

const THREAD = 10n
const CHAT = 11n
/** A thread inside `CHAT`: whoever is in that one is in this one too. */
const REPLY = 12n
const thread = makeChatId(THREAD)
const reply = makeChatId(REPLY)
const chat = makeChatId(CHAT)
const BOT = 2n
const bot = makeUserId(BOT)

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const boot = async ({ online = true, from, isIn = () => true }: { online?: boolean; from?: ModelHost; isIn?: () => boolean } = {}) => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(BOT, "Codex")
  mh.model.addChat({ id: THREAD, title: "Checkout", participants: [BOT] })
  mh.model.addChat({ id: CHAT, title: "Plans", participants: [BOT] })
  mh.model.addChat({ id: REPLY, title: "Reply", parent: { chatId: CHAT, messageId: 1n } })
  let context: AgentThreadContext = { botUserId: BOT, configuration: { modelId: "sonnet" } }
  const calls: RpcCall["input"][] = []
  const agent = new DemoAgentSettings({
    botUserId: BOT,
    now: () => mh.time.nowSeconds(),
    isIn,
    bot: () => ({ id: BOT, firstName: "Codex", bot: true }) as never,
    push: (updates) => void mh.transport.pushUpdates(updates),
    setThread: (id, next) => {
      context = next
      return { result: { oneofKind: "updateChatInfo", updateChatInfo: { chat: { ...encodeChat(mh.model.chats.get(id)!), agentContext: next } } } }
    },
  })
  mh.respond = (_method, input) => {
    calls.push(input)
    if (input.oneofKind !== "getAgentAccess") return agent.handle(input)
    const access = [{ botUserId: BOT, isOwner: true, operations: [], ownerUserId: SELF, canMessage: true, canReply: false }]
    return { result: { oneofKind: "getAgentAccess", getAgentAccess: { isOwner: true, operations: [], access } } }
  }
  if (from) Object.assign(mh, { disk: from.disk })
  else {
    await mh.seedDisk([], (db) => {
      db.replace({ ...db.get(db.ref(DbObjectKind.Chat, thread))!, agent: { botUserId: bot, modelId: "sonnet" } })
      db.replace({ ...db.get(db.ref(DbObjectKind.Chat, reply))!, parentChatId: chat })
    })
  }
  await mh.start(online ? {} : { online: false })
  const asked = (kind: RpcCall["input"]["oneofKind"]) => calls.filter(({ oneofKind }) => oneofKind === kind).length
  const open = async (chatId = chat, sub = 5) => {
    mh.ui.subscribeTo(sub, { kind: "agentSettings", chatId, botUserId: bot })
    await mh.synced()
  }
  const settings = (sub = 5) => mh.ui.state.resources.get(sub) as AgentSettingsResource
  const value = (itemId: string, sub = 5) => {
    const control = settings(sub)
      .sections?.flatMap(({ items }) => items)
      .find(({ id }) => id === itemId)?.control
    return control && "value" in control ? control.value : undefined
  }
  let count = 0
  const set = (intent: Intent) => {
    const tx = `t${(count += 1)}` as TxId
    mh.intent(tx, intent)
    return tx
  }
  return { mh, agent, calls, asked, open, settings, value, context: () => context, set }
}

const model = (value: string): Intent => ({ kind: "setAgentSetting", chatId: chat, botUserId: bot, itemId: AGENT_SETTING.model, value })

describe("an agent's settings", () => {
  it("are asked for once when they are on screen, and listed with the agent's name", async () => {
    const { mh, asked, open, settings, value } = await boot()
    await open()
    expect(value(AGENT_SETTING.permissions)).toBe("auto")
    expect(settings()).toMatchObject({ owner: true, manages: true, reportsUsage: true, defaultsByName: false, loading: false, output: { usual: "detailed", offered: true } })
    expect(settings().catalog?.models?.[0]).toMatchObject({ id: "opus", label: "Opus 5.6", defaultReasoningId: "high" })
    expect(mh.ui.state.lists.get(5)).toEqual(["user:2"])
    // Another subscription a moment later shows the same without asking.
    await open(chat, 6)
    expect(value(AGENT_SETTING.permissions, 6)).toBe("auto")
    expect(asked("requestBotChatSettings")).toBe(1)
    expect(asked("getBotConfigurationCatalog")).toBe(1)
  })

  it("show from this device before the agent answers, also without a connection", async () => {
    const first = await boot()
    await first.open()
    first.set(model("haiku"))
    await first.mh.synced()
    await first.mh.stop()
    running.splice(running.indexOf(first.mh), 1)

    const { open, settings, value, asked } = await boot({ online: false, from: first.mh })
    await open()
    expect(value(AGENT_SETTING.model)).toBe("haiku")
    expect(settings()).toMatchObject({ owner: true, output: { usual: "detailed" } })
    expect(settings().catalog?.models).toHaveLength(7)
    expect(asked("requestBotChatSettings")).toBe(0)
  })

  it("are asked for again on a new connection, when a turn ends, and when they are opened after a while", async () => {
    const { mh, agent, asked, open, set } = await boot()
    await open()
    await mh.reconnect()
    expect(asked("requestBotChatSettings")).toBe(2)
    set({ kind: "refreshAgentSettings", chatId: chat, botUserId: bot })
    await mh.synced()
    expect(asked("requestBotChatSettings")).toBe(2)
    await mh.time.advance(16_000)
    agent.worked(CHAT)
    set({ kind: "refreshAgentSettings", chatId: chat, botUserId: bot })
    await mh.synced()
    expect(asked("requestBotChatSettings")).toBe(3)
  })

  it("are asked for again when the agent ends a turn", async () => {
    const { mh, agent, asked, open, settings } = await boot()
    await open()
    mh.ui.subscribeTo(6, { kind: "agentWork", chatId: chat })
    const report = (runState: AgentRunState, revision: bigint) =>
      mh.transport.pushUpdates([
        {
          update: {
            oneofKind: "agentSessionState",
            agentSessionState: { agentSession: AgentSession.create({ id: 9n, peerId: chatPeer(CHAT), botUserId: BOT, state: { runState, revision } }) },
          },
        } as Update,
      ])
    await report(AgentRunState.WORKING, 1n)
    await mh.synced()
    agent.worked(CHAT, 100_000)
    await report(AgentRunState.IDLE, 2n)
    await mh.synced()
    expect(asked("requestBotChatSettings")).toBe(2)
    expect(settings().sections?.[0]?.items.map(({ id }) => id)).toContain(`${AGENT_SETTING.context}:282000:1000000`)
  })

  it("say why they cannot be had, and keep what was known", async () => {
    const { mh, agent, open, settings, value, set } = await boot()
    await open()
    agent.unreachable = true
    set({ kind: "refreshAgentSettings", chatId: chat, botUserId: bot, force: true })
    await mh.synced()
    expect(settings().problem).toBe("The agent can’t be reached.")
    expect(value(AGENT_SETTING.permissions)).toBe("auto")
    agent.unreachable = false
    set({ kind: "refreshAgentSettings", chatId: chat, botUserId: bot, force: true })
    await mh.synced()
    expect(settings().problem).toBeUndefined()
  })
})

describe("settings that did not come", () => {
  it("are said not to have come, not to be none", async () => {
    const { mh, open, settings, set } = await boot()
    const answer = mh.late("requestBotChatSettings")
    await open()
    expect(answer.held()).toBe(true)
    await mh.time.advance(31_000)
    expect(settings()).toMatchObject({ loading: false, problem: "The agent’s settings couldn’t be loaded." })
    expect(settings().sections).toBeUndefined()
    mh.endpoint.interceptor = () => "deliver"
    set({ kind: "refreshAgentSettings", chatId: chat, botUserId: bot, force: true })
    await mh.synced()
    expect(settings().problem).toBeUndefined()
    expect(settings().sections).toBeDefined()
  })
})

describe("a change", () => {
  it("shows at once, and of several only the last goes out after the first", async () => {
    const { mh, agent, calls, open, settings, value, set } = await boot()
    await open()
    const answer = mh.late("invokeBotChatSettingsItem")
    const first = set(model("sonnet"))
    set(model("haiku"))
    const last = set(model("fable"))
    await mh.time.advance(20)
    expect(value(AGENT_SETTING.model)).toBe("fable")
    expect(settings().pending).toEqual([AGENT_SETTING.model, AGENT_SETTING.model])
    await answer.arrive()
    await mh.synced()
    const sent = calls.flatMap((input) => (input.oneofKind === "invokeBotChatSettingsItem" ? [input.invokeBotChatSettingsItem.value?.value] : []))
    expect(sent.map((given) => given?.oneofKind === "stringValue" && given.stringValue)).toEqual(["sonnet", "fable"])
    expect(agent.of(CHAT).model).toBe("fable")
    expect(settings().pending).toEqual([])
    expect(mh.ui.result(first)?.status).toBe("confirmed")
    expect(mh.ui.result(last)?.status).toBe("confirmed")
  })

  it("made on settings that changed elsewhere is made once more on the new ones", async () => {
    const { mh, agent, asked, open, value, set } = await boot()
    await open()
    agent.changedElsewhere(CHAT, { permissions: "default" })
    const tx = set(model("haiku"))
    await mh.synced()
    expect(asked("invokeBotChatSettingsItem")).toBe(2)
    expect(agent.of(CHAT)).toMatchObject({ model: "haiku", permissions: "default" })
    expect(value(AGENT_SETTING.permissions)).toBe("default")
    expect(mh.ui.result(tx)?.status).toBe("confirmed")
  })

  it("that the agent refuses goes back, with the agent's reason", async () => {
    const { mh, agent, open, value, set } = await boot()
    await open()
    agent.refuse = () => "Only Mo can change these settings."
    const tx = set(model("haiku"))
    await mh.synced()
    expect(value(AGENT_SETTING.model)).toBe("__inline_provider_default__")
    expect(mh.ui.result(tx)).toMatchObject({ status: "rejected", message: "Only Mo can change these settings." })
  })

  it("without a connection is refused and not kept", async () => {
    const { mh, open, value, set } = await boot()
    await open()
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
    await mh.time.advance(100)
    const tx = set(model("haiku"))
    await mh.time.advance(100)
    expect(mh.ui.result(tx)).toMatchObject({ status: "rejected", reason: "offline" })
    expect(value(AGENT_SETTING.model)).toBe("__inline_provider_default__")
  })

  it("of a button carries what the agent answered", async () => {
    const { mh, agent, open, set } = await boot()
    await open()
    const tx = set({ kind: "setAgentSetting", chatId: chat, botUserId: bot, itemId: AGENT_SETTING.compact })
    await mh.synced()
    expect(mh.ui.result(tx)).toMatchObject({ status: "confirmed", answer: { kind: "toast", text: "Compacted this thread’s context." } })
    agent.answer = () => ({ kind: { oneofKind: "openUrl", openUrl: { url: "https://example.com/login", sensitive: true } } })
    const second = set({ kind: "setAgentSetting", chatId: chat, botUserId: bot, itemId: AGENT_SETTING.compact })
    await mh.synced()
    expect(mh.ui.result(second)).toMatchObject({ answer: { kind: "url", url: "https://example.com/login" } })
  })
})

describe("a thread made for an agent", () => {
  it("carries its agent on the chat, and its folder is open until the agent has worked there", async () => {
    const { mh, agent, open, settings } = await boot()
    await open(thread)
    expect(settings().thread).toEqual({ botUserId: "2", modelId: "sonnet" })
    expect(settings().folderOpen).toBe(true)
    agent.started.add(THREAD)
    await mh.reconnect()
    expect(settings().folderOpen).toBe(false)
  })

  it("takes a new choice at once, and says so on the chat's row", async () => {
    const { mh, open, settings, set, context } = await boot()
    mh.ui.subscribeTo(4, { kind: "chat", chatId: thread })
    await open(thread)
    const answer = mh.late("updateChatInfo")
    set({ kind: "setThreadAgent", chatId: thread, agent: { botUserId: bot, modelId: "haiku", reasoningId: "low" } })
    await mh.time.advance(20)
    expect(settings().thread).toEqual({ botUserId: "2", modelId: "haiku", reasoningId: "low" })
    await answer.arrive()
    await mh.synced()
    expect(context()).toMatchObject({ botUserId: 2n, configuration: { modelId: "haiku", reasoningEffortId: "low" } })
    expect(mh.ui.state.rows.get("chat:10")).toMatchObject({ agent: { modelId: "haiku" } })
  })

  it("goes back when the server refuses", async () => {
    const { mh, open, settings, set } = await boot()
    await open(thread)
    mh.fail = (input) => (input.oneofKind === "updateChatInfo" ? RpcError_Code.BAD_REQUEST : undefined)
    const tx = set({ kind: "setThreadAgent", chatId: thread, agent: { botUserId: bot, modelId: "haiku" } })
    await mh.synced()
    expect(settings().thread).toEqual({ botUserId: "2", modelId: "sonnet" })
    expect(mh.ui.result(tx)?.status).toBe("rejected")
  })
})

describe("how an agent presents its work", () => {
  it("follows its default, and a chat's own choice before it", async () => {
    const { mh, open, settings, set } = await boot()
    await open()
    set({ kind: "setAgentOutput", botUserId: bot, mode: "friendly" })
    await mh.synced()
    expect(settings().output).toEqual({ usual: "friendly", offered: true })
    set({ kind: "setAgentOutput", botUserId: bot, chatId: chat, mode: "detailed" })
    await mh.synced()
    expect(settings().output).toEqual({ usual: "friendly", chosen: "detailed", offered: true })
    set({ kind: "setAgentOutput", botUserId: bot, chatId: chat })
    await mh.synced()
    expect(settings().output).toEqual({ usual: "friendly", offered: true })
  })

  it("is heard of from another device, also between two starts", async () => {
    const { mh, agent, open, settings } = await boot()
    await open()
    agent.setOutput(CHAT, AgentOutputMode.FRIENDLY)
    await mh.synced()
    expect(settings().output.chosen).toBe("friendly")
  })
})

describe("the agents of a chat", () => {
  it("are asked for when they are on screen, and say what can be set", async () => {
    const { mh, asked } = await boot()
    mh.ui.subscribeTo(5, { kind: "chatAgents", chatId: chat })
    await mh.synced()
    const resource = mh.ui.state.resources.get(5) as ChatAgentsResource
    expect(resource).toEqual({ kind: "chatAgents", agents: [{ botUserId: "2", settings: true, output: false }], suggested: "2" })
    expect(asked("getPeerBots")).toBe(1)
  })

  it("are asked for again when somebody joins or leaves the chat, or the one it is in", async () => {
    let member = false
    const { mh, asked } = await boot({ isIn: () => member })
    mh.ui.subscribeTo(5, { kind: "chatAgents", chatId: chat })
    mh.ui.subscribeTo(6, { kind: "chatAgents", chatId: reply })
    mh.ui.subscribeTo(7, { kind: "chatAgents", chatId: thread })
    await mh.synced()
    const agents = (id = 5) => (mh.ui.state.resources.get(id) as ChatAgentsResource).agents.map(({ botUserId }) => botUserId)
    expect(agents()).toEqual([])
    expect(asked("getPeerBots")).toBe(3)

    member = true
    await mh.transport.pushUpdates([{ update: { oneofKind: "participantAdd", participantAdd: { chatId: CHAT, participant: { userId: BOT, date: 1n } } } } as Update])
    await mh.synced()
    expect(agents()).toEqual(["2"])
    expect(agents(6)).toEqual(["2"])
    // The other chat has the same people as before.
    expect(asked("getPeerBots")).toBe(5)

    member = false
    await mh.transport.pushUpdates([{ update: { oneofKind: "participantDelete", participantDelete: { chatId: CHAT, userId: BOT } } } as Update])
    await mh.synced()
    expect(agents()).toEqual([])
    expect(agents(6)).toEqual([])
  })

  it("are asked for again when the chat is opened after the server could not say", async () => {
    const { mh, asked } = await boot()
    mh.fail = (input) => (input.oneofKind === "getPeerBots" ? RpcError_Code.INTERNAL_ERROR : undefined)
    mh.ui.subscribeTo(5, { kind: "chatAgents", chatId: chat })
    await mh.synced()
    mh.fail = undefined
    mh.ui.subscribeTo(6, { kind: "chatAgents", chatId: chat })
    await mh.synced()
    expect((mh.ui.state.resources.get(5) as ChatAgentsResource).agents).toHaveLength(1)
    const before = asked("getPeerBots")
    mh.ui.subscribeTo(7, { kind: "chatAgents", chatId: chat })
    await mh.synced()
    expect(asked("getPeerBots")).toBe(before)
  })
})

describe("an older bridge", () => {
  it.each([
    [undefined, false],
    ["0.7.26", false],
    ["0.7.27-alpha.48", false],
    ["0.7.27-alpha.49", true],
    ["0.7.27", true],
    ["0.7.28-alpha.1", true],
    ["0.8.0", true],
    ["1.0.0", true],
  ])("%s goes back to its defaults: %s", (version, expected) => {
    expect(goesBackToDefaults(version)).toBe(expected)
  })
})
