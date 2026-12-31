import { AGENT_DEFAULT_VALUE, AGENT_SETTING, type AgentCatalog, type AgentOption, type AgentSettingsResource, type AgentWork, type ThreadAgent } from "@inline/core-protocol"
import { messageId, userId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { agentModelMenu, agentOfDraft, agentSettingGroups, agentSetup, agentUsage, agentWaitsFor, leadingMentions, reasoningOf, resetText, showsAgentControls, tokensText } from "./agent-settings"

const bot = userId(2n)
const other = userId(3n)
const person = userId(4n)
const isBot = (id: string) => id === bot || id === other

const catalog: AgentCatalog = {
  projects: [
    { id: "inline", label: "inline" },
    { id: "landing", label: "landing" },
  ],
  defaultProjectId: "inline",
  models: [
    { id: "opus", label: "Opus 5.6", defaultReasoningId: "high" },
    { id: "haiku", label: "Haiku 5.5", reasoningIds: ["low", "medium"], defaultReasoningId: "low" },
  ],
  defaultModelId: "opus",
  reasoning: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
  ],
}

const usual: AgentOption = { id: AGENT_DEFAULT_VALUE, label: "Default" }
const select = (id: string, value: string, options: AgentOption[], more: object = {}) => ({ id, control: { kind: "select" as const, value, options }, ...more })

const settings = (change: Partial<AgentSettingsResource> = {}): AgentSettingsResource => ({
  kind: "agentSettings",
  pending: [],
  loading: false,
  output: { offered: true },
  owner: true,
  manages: true,
  reportsUsage: false,
  folderOpen: true,
  defaultsByName: false,
  ...change,
})

const inChat = (model: string, change: Partial<AgentSettingsResource> = {}) =>
  settings({
    catalog,
    sections: [
      {
        id: "agent",
        items: [
          select(AGENT_SETTING.model, model, [usual, ...catalog.models!]),
          select(AGENT_SETTING.reasoning, AGENT_DEFAULT_VALUE, [usual, ...catalog.reasoning!]),
          select(AGENT_SETTING.permissions, "auto", [
            { id: "auto", label: "Auto" },
            { id: "bypassPermissions", label: "Full access" },
          ]),
        ],
      },
    ],
    ...change,
  })

describe("whom a draft goes to", () => {
  const mention = (offset: number, length: number, id = bot) => ({ type: "mention", offset, length, userId: id })

  it("reads the mentions it starts with, and stops at the first word", () => {
    expect(leadingMentions({ text: " @codex  @ava hi @claude", entities: [mention(9, 4, person), mention(1, 6), mention(17, 7, other)] })).toEqual([bot, person])
    expect(leadingMentions({ text: "hi @codex", entities: [mention(3, 6)] })).toEqual([])
    expect(leadingMentions({ text: "@codex", entities: [{ type: "bold", offset: 0, length: 6 }] })).toEqual([])
  })

  it("is the first agent it starts with, then the one it answers, then the chat's own", () => {
    expect(agentOfDraft({ mentions: [person, other], repliesTo: bot, thread: bot }, isBot)).toBe(other)
    expect(agentOfDraft({ mentions: [person], repliesTo: bot, thread: bot }, isBot)).toBeUndefined()
    expect(agentOfDraft({ mentions: [], repliesTo: other, thread: bot }, isBot)).toBe(other)
    expect(agentOfDraft({ mentions: [], repliesTo: person, thread: bot }, isBot)).toBe(bot)
    expect(agentOfDraft({ mentions: [], direct: other }, isBot)).toBe(other)
    expect(agentOfDraft({ mentions: [] }, isBot)).toBeUndefined()
  })
})

describe("a thread made for the agent", () => {
  const setup = (thread: Omit<ThreadAgent, "botUserId"> = {}, change: Partial<AgentSettingsResource> = {}) => agentSetup(settings({ catalog, thread: { botUserId: bot, ...thread }, ...change }), bot)

  it("shows its choices, and the defaults where there is none", () => {
    expect(setup()).toMatchObject({ folder: { title: "inline" }, model: { title: "Opus 5.6" }, reasoning: { title: "High", known: true, automatic: "Use default — High" } })
    expect(setup({ modelId: "haiku", reasoningId: "medium", projectId: "landing" })).toMatchObject({
      folder: { title: "landing", selected: "landing" },
      model: { title: "Haiku 5.5", selected: "haiku" },
      reasoning: { title: "Medium", selected: "medium", options: [{ id: "low" }, { id: "medium" }] },
    })
    expect(setup({ modelId: "gone" })).toMatchObject({ model: { title: "gone" }, reasoning: { title: "Automatic", known: false, options: [] } })
  })

  it("clears the choice for the default, and starts another model at its own level", () => {
    const chosen = setup({ modelId: "haiku", reasoningId: "medium" })
    expect(chosen.model!.choose("opus")).toEqual({ kind: "thread", agent: { botUserId: bot } })
    expect(setup({ reasoningId: "medium" }).model!.choose("haiku")).toEqual({ kind: "thread", agent: { botUserId: bot, modelId: "haiku" } })
    expect(setup().model!.choose("opus")).toBeUndefined()
    expect(chosen.reasoning!.choose(undefined)).toEqual({ kind: "thread", agent: { botUserId: bot, modelId: "haiku" } })
    expect(setup().folder!.choose("landing")).toEqual({ kind: "thread", agent: { botUserId: bot, projectId: "landing" } })
  })

  it("tells an older bridge the defaults by name", () => {
    const { model, reasoning } = setup({ modelId: "haiku", reasoningId: "medium" }, { defaultsByName: true })
    expect(model!.choose("opus")).toEqual({ kind: "thread", agent: { botUserId: bot, modelId: "opus", reasoningId: "high" } })
    expect(reasoning!.choose(undefined)).toEqual({ kind: "thread", agent: { botUserId: bot, modelId: "haiku", reasoningId: "low" } })
  })

  it("is changed by the agent's owner only, and its folder only before the first turn", () => {
    const watched = setup({}, { owner: false })
    expect(watched.model!.choose("haiku")).toBeUndefined()
    // Without a choice it is plain text, not a menu that does nothing.
    expect(watched).toMatchObject({ folder: { options: [] }, model: { title: "Opus 5.6", options: [] }, reasoning: { title: "High", options: [] } })
    const started = setup({}, { folderOpen: false })
    expect(started.folder).toMatchObject({ title: "inline", options: [] })
    expect(started.folder!.choose("landing")).toBeUndefined()
    expect(started.model!.choose("haiku")).toBeDefined()
  })
})

describe("any other chat", () => {
  it("shows what the agent published, and the default model by its name", () => {
    expect(agentSetup(inChat(AGENT_DEFAULT_VALUE), bot)).toMatchObject({
      model: { title: "Opus 5.6", defaultId: "opus", options: [{ id: "opus" }, { id: "haiku" }] },
      reasoning: { title: "High", known: true, automatic: "Use default — High" },
      permissions: { title: "Auto", selected: "auto" },
    })
  })

  it("sends a choice to the agent, and nothing for the one that is made", () => {
    const { model, permissions, reasoning } = agentSetup(inChat("haiku"), bot)
    expect(model!.choose("haiku")).toBeUndefined()
    expect(model!.choose("opus")).toEqual({ kind: "item", itemId: AGENT_SETTING.model, value: AGENT_DEFAULT_VALUE })
    expect(permissions!.choose("bypassPermissions")).toEqual({ kind: "item", itemId: AGENT_SETTING.permissions, value: "bypassPermissions" })
    expect(permissions!.choose("auto")).toBeUndefined()
    expect(reasoning!.choose("medium")).toEqual({ kind: "item", itemId: AGENT_SETTING.reasoning, value: "medium" })
    const older = agentSetup(inChat("haiku", { defaultsByName: true }), bot)
    expect(older.model!.choose("opus")).toEqual({ kind: "item", itemId: AGENT_SETTING.model, value: "opus" })
    expect(older.reasoning!.choose(undefined)).toEqual({ kind: "item", itemId: AGENT_SETTING.reasoning, value: "low" })
  })

  it("keeps a folder that cannot change, and says why", () => {
    const folder = (item: object) => agentSetup(settings({ sections: [{ id: "workspace", items: [{ id: "x", ...item } as never] }] }), bot).folder
    expect(folder({ ...select(AGENT_SETTING.project, "a", [{ id: "a", label: "alpha" }]), description: "On Studio", disabled: true, disabledReason: "Fixed" })).toMatchObject({
      title: "alpha",
      detail: "On Studio",
      locked: "Fixed",
      options: [],
    })
    expect(folder({ id: AGENT_SETTING.folder, description: "On Studio", control: { kind: "info", text: "beta" } })).toMatchObject({ title: "beta", options: [], detail: "On Studio" })
    const list = folder({ id: AGENT_SETTING.folder, control: { kind: "folder", value: "a", host: "Air", options: [{ id: "a", label: "alpha" }, { id: "b", label: "beta" }] } })
    expect(list).toMatchObject({ title: "alpha", detail: "On Air" })
    expect(list!.choose("b")).toEqual({ kind: "item", itemId: AGENT_SETTING.folder, value: "b" })
  })
})

describe("the composer's controls", () => {
  const shown = (resource: AgentSettingsResource) => showsAgentControls(resource, agentSetup(resource, bot), bot)

  it("are for agents that have a model or are the thread's own, unless they talk like a person", () => {
    expect(shown(inChat(AGENT_DEFAULT_VALUE))).toBe(true)
    expect(shown(settings({ catalog, thread: { botUserId: bot } }))).toBe(true)
    expect(shown(settings())).toBe(false)
    expect(shown(settings({ thread: { botUserId: bot } }))).toBe(false)
    expect(shown(settings({ thread: { botUserId: bot }, reportsUsage: true }))).toBe(true)
    expect(shown(inChat("haiku", { output: { offered: true, usual: "friendly" } }))).toBe(false)
    expect(shown(inChat("haiku", { output: { offered: true, usual: "friendly", chosen: "detailed" } }))).toBe(true)
  })
})

describe("the levels a model takes", () => {
  it("are its own, all of them, or those every model takes", () => {
    const ids = (model?: string) => reasoningOf(catalog, model).map(({ id }) => id)
    expect(ids("haiku")).toEqual(["low", "medium"])
    expect(ids("opus")).toEqual(["low", "medium", "high"])
    expect(ids()).toEqual(["low", "medium"])
    expect(ids("gone")).toEqual([])
  })
})

describe("the list of models", () => {
  const list = (labels: (string | [string, string])[], options: { defaultId?: string; selected?: string } = {}) => {
    const { current, more } = agentModelMenu(
      labels.map((entry) => (typeof entry === "string" ? { id: entry, label: entry } : { id: entry[0], label: entry[1] })),
      options,
    )
    return { current: current.map(({ title }) => title), more: more.map(({ title }) => title) }
  }

  it("shows the newest of each family first and the rest under More models", () => {
    expect(list(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Fable 5.2", "Opus 5.5", "Opus 4.8", "Sonnet 5"])).toEqual({
      current: ["Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Fable 5.2"],
      more: ["Opus 5.5", "Opus 4.8", "Sonnet 5"],
    })
  })

  it("puts a variant of a listed model with the rest, and keeps the default current", () => {
    expect(list(["GPT-6.1 Sol", "GPT-6.1 Sol Fast", "GPT-6.1 Luna", "GPT-5.9 Sol", "GPT-5.9", "Llama 70B", "o4"], { defaultId: "GPT-5.9 Sol" })).toEqual({
      current: ["GPT-6.1 Sol", "GPT-6.1 Luna", "GPT-5.9 Sol", "GPT-5.9", "Llama 70B", "o4"],
      more: ["GPT-6.1 Sol Fast"],
    })
  })

  it("shows a short list whole, and the default listed twice as one row", () => {
    const { current, more } = agentModelMenu(
      [
        { id: "default", label: "Opus 5.6" },
        { id: "opus", label: "Opus 5.6" },
        { id: "opus-old", label: "Opus 5.5" },
      ],
      { defaultId: "default", selected: "opus" },
    )
    expect(current).toEqual([
      { id: "default", title: "Opus 5.6", isDefault: true, isSelected: true },
      { id: "opus-old", title: "Opus 5.5", isDefault: false, isSelected: false },
    ])
    expect(more).toEqual([])
  })

  it("names the provider where two have a model of one name", () => {
    expect(list([["openai/sol", "Sol"], ["azure/sol", "Sol"], ["openai/luna", "Luna"]]).current).toEqual(["Sol (openai)", "Sol (azure)", "Luna"])
  })
})

describe("usage", () => {
  const now = new Date(2026, 11, 30, 12)
  const at = (hours: number) => Math.floor(now.getTime() / 1_000) + hours * 3_600

  it("reads the limits and the context from the items' IDs", () => {
    const item = (id: string, label?: string) => ({ id, ...(label ? { label } : {}), control: { kind: "info" as const, text: "" } })
    const usage = agentUsage(
      settings({
        sections: [
          {
            id: "account.usage",
            items: [
              item(`account.usage.window:300:38:${at(2)}:0`, "5-hour limit"),
              item("account.usage.window:10080:140:0:1"),
              item("account.usage.window:x"),
              item("session.context:439000:475000"),
            ],
          },
        ],
      }),
      now,
      "en-US",
    )
    expect(usage.limits).toMatchObject([
      { title: "5-hour limit", percent: 38, detail: expect.stringMatching(/^Resets at 2:00.PM$/) },
      { title: "Limit", percent: 100 },
    ])
    expect(usage.limits[1]!.detail).toBeUndefined()
    expect(usage.context).toMatchObject({ percent: 92, detail: "439k / 475k" })
  })

  it("says when a limit starts again", () => {
    const text = (hours: number) => resetText(new Date(at(hours) * 1_000), now, "en-US")
    expect(text(48)).toMatch(/^Resets Fri 12:00.PM$/)
    expect(text(24 * 10)).toBe("Resets Jan 9")
    expect([850, 439_999, 1_000_000, 1_250_000].map(tokensText)).toEqual(["850", "439k", "1M", "1.3M"])
  })
})

describe("an agent that waits", () => {
  const waiting = (change: Partial<AgentWork> = {}): AgentWork => ({ botUserId: bot, sessionId: "7", state: "waiting", waitingFor: "approval", ...change })
  const named = () => "Codex"

  it("says so to the people it asks, with the way to its question", () => {
    const work = [waiting({ attention: { userIds: [person], messageId: messageId(9n) } })]
    expect(agentWaitsFor(work, person, named)).toEqual({ text: "Codex is waiting for your approval", messageId: "9" })
    expect(agentWaitsFor(work, other, named)).toBeUndefined()
    expect(agentWaitsFor([waiting({ waitingFor: "answer" })], other, named)).toEqual({ text: "Codex is waiting for your answer" })
  })

  it("says nothing while it works, and names a limit with its detail", () => {
    expect(agentWaitsFor([waiting({ state: "working" })], person, named)).toBeUndefined()
    expect(agentWaitsFor([waiting({ state: "working" }), waiting({ waitingFor: "limit", detail: "resets 3:00 PM" })], person, named)?.text).toBe("Codex reached its usage limit · resets 3:00 PM")
  })
})

describe("the list of all settings", () => {
  it("puts a thread's own choices first, once, and Compact beside the context it frees", () => {
    const listed = agentSettingGroups(
      inChat("opus", {
        thread: { botUserId: bot, projectId: "landing", modelId: "haiku" } as ThreadAgent,
      }),
      bot,
      new Date(0),
    )
    expect(listed.groups.map(({ id }) => id)).toEqual(["agent"])
    expect(listed.groups[0]!.rows.map(({ id }) => id)).toEqual(["thread.folder", "thread.model", "thread.reasoning", AGENT_SETTING.permissions])
  })
})
