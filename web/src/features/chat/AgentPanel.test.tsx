// @vitest-environment happy-dom
/** The agent's row under the composer and Agent Settings in the title strip: when they show, what they say, what a choice sends. */
import { AGENT_DEFAULT_VALUE, AGENT_SETTING, type AgentSettingsResource, type ChatRow, type Intent, type UserRow } from "@inline/core-protocol"
import { createComposerController } from "@inline/composer"
import { chatId as toChatId, userId as toUserId } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { AccountSession } from "@inline/view/features"
import { flush } from "solid-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { watchConsole } from "../../app/test-view"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { AgentChanges, AgentControls } from "./agent-controls"
import { AgentPanel } from "./agent-panel"
import { agentSettings, select } from "./agent-testing"
import { AgentControlsRow } from "./AgentControls"
import { AgentPanelButton } from "./AgentPanel"
import type { ContentToast } from "./chat-content"

const me = toUserId("1")
const codex = toUserId("2")
const claude = toUserId("3")
const ava = toUserId("4")
const chatId = toChatId("100")
const user = (id: typeof me, firstName: string, bot = true) => ({ kind: "user", id, firstName, bot }) as UserRow

let h: TestHarness | undefined
let mounted: Mounted | undefined
let watched: ReturnType<typeof watchConsole>
beforeEach(() => {
  watched = watchConsole()
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  h?.dispose()
  h = undefined
  document.body.replaceChildren()
  watched.check()
})

const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await h!.flush()
    for (let j = 0; j < 10; j++) await Promise.resolve()
  }
  flush()
}

const open = async (chat: Partial<ChatRow> = {}, agents: Partial<Record<string, AgentSettingsResource>> = { [codex]: agentSettings() }) => {
  h = testHarness({ me })
  const { client, core, time } = h
  core.setUsers([user(codex, "Codex"), user(claude, "Claude"), user(ava, "Ava", false)])
  core.setChat({ kind: "chat", id: chatId, title: "Fix the build", ...chat })
  client.subscribe({ kind: "chat", chatId })
  if (chat.peerUserId) client.subscribe({ kind: "user", userId: chat.peerUserId })
  core.setConnection("connected")
  for (const [id, settings] of Object.entries(agents)) core.setAgentSettings(toUserId(id), settings!)
  const session = new AccountSession({ userId: me, token: "t", connect: () => ({ core: core.endpoint, client, close: () => {} }), clock: time })
  await settle()
  const toasts: ContentToast[] = []
  const composer = createComposerController({ safeUrl: () => null, send: () => ({ status: "accepted" }) })
  const changes = new AgentChanges({ session, toast: (toast) => void toasts.push(toast), openExternal: () => {} })
  const hidden = signal(false)
  const chatModel = session.openChat(chatId).model
  const controls = new AgentControls({ session, chat: chatModel, composer, changes, hidden, hide: () => hidden.set(true) })
  const panel = new AgentPanel({ session, chat: chatModel, changes })
  const focusComposer = vi.fn()
  mounted = mount(() => (
    <>
      <AgentPanelButton panel={panel} session={session} />
      <AgentControlsRow controls={controls} session={session} focusComposer={focusComposer} />
    </>
  ))
  await settle()
  const sent = () => core.intents.map(({ intent }) => intent).filter(({ kind }) => kind !== "refreshAgentSettings") as Intent[]
  return { chat: chatModel, changes, core, composer, controls, focusComposer, hidden, panel, sent, session, toasts }
}

const row = () => document.querySelector<HTMLElement>('[role="group"][aria-label$="agent controls"]')
const names = () => [...(row()?.querySelectorAll("button, [role=img]") ?? [])].filter((element) => !element.parentElement!.closest("[role=img]")).map((element) => element.getAttribute("aria-label"))
const button = (name: string | RegExp, root: ParentNode = document) =>
  [...root.querySelectorAll<HTMLElement>("button")].find((element) => {
    const label = element.getAttribute("aria-label") ?? element.textContent ?? ""
    return typeof name === "string" ? label === name : name.test(label)
  })
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Agent Settings"]')!
const pressed = async (element: HTMLElement | undefined) => {
  element!.click()
  await settle()
}
const choices = () => [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].map((element) => `${element.getAttribute("aria-checked") === "true" ? "✓" : ""}${element.textContent}`)
const choose = (name: string) => pressed([...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((element) => element.textContent?.startsWith(name)))

describe("the agent's row under the composer", () => {
  it("shows in the agent's own chat what it runs with, and sends a choice", async () => {
    const { sent } = await open({ peerUserId: codex })
    expect(names()).toEqual(["Agent: Codex", "Usage", "Model: Opus 5.6", "Reasoning: High", "Permissions: Auto"])
    await pressed(button("Model: Opus 5.6"))
    expect(choices()).toEqual(["✓Opus 5.6Default", "Haiku 5.5", "Opus 4.8"])
    await choose("Haiku 5.5")
    expect(sent()).toEqual([{ kind: "setAgentSetting", chatId, botUserId: codex, itemId: AGENT_SETTING.model, value: "haiku" }])
  })

  it("follows whom the draft is for, and leaves with the mention", async () => {
    const { composer } = await open({}, { [codex]: agentSettings(), [claude]: agentSettings() })
    expect(row()).toBeNull()
    let revision = 0
    const mention = (id: typeof me, name: string) => composer.setDraft({ text: `@${name} hi`, entities: [{ type: "mention", offset: 0, length: name.length + 1, userId: id }], revision: ++revision })
    mention(claude, "Claude")
    await settle()
    expect(names()[0]).toBe("Agent: Claude")
    mention(codex, "Codex")
    await settle()
    expect(names()[0]).toBe("Agent: Codex")
    mention(ava, "Ava")
    await settle()
    expect(row()).toBeNull()
  })

  it("is not there for an agent that replies in short, or when it was hidden", async () => {
    const { core, hidden } = await open({ peerUserId: codex })
    core.setAgentSettings(codex, agentSettings({ output: { offered: true, chosen: "friendly" } }))
    await settle()
    expect(row()).toBeNull()
    core.setAgentSettings(codex, agentSettings())
    await settle()
    expect(row()).not.toBeNull()
    update(() => hidden.set(true))
    expect(row()).toBeNull()
  })

  it("keeps what it shows while offline, and changes nothing then", async () => {
    const { core, sent } = await open({ peerUserId: codex })
    core.setConnection("waitingForNetwork")
    await settle()
    const model = button("Model: Opus 5.6")!
    expect(model.getAttribute("aria-disabled")).toBe("true")
    await pressed(model)
    expect(choices()).toEqual([])
    expect(sent()).toEqual([])
  })

  it("is there with the first frame of a chat shown again, with the button in the title strip", async () => {
    const { changes, chat, composer, controls, hidden, panel, session } = await open({ peerUserId: codex })
    mounted!.unmount()
    mounted = undefined
    controls.dispose()
    panel.dispose()
    await settle()
    const again = { controls: new AgentControls({ session, chat, composer, changes, hidden, hide: () => {} }), panel: new AgentPanel({ session, chat, changes }) }
    expect(again.controls.shown.peek()?.setup.model?.title).toBe("Opus 5.6")
    expect(again.panel.agents.peek().map(({ botUserId }) => botUserId)).toEqual([codex])
    again.controls.dispose()
    again.panel.dispose()
  })

  it("takes what is open from it along when it goes, and comes back closed", async () => {
    const { controls, core } = await open({ peerUserId: codex })
    const goAndReturn = async () => {
      core.setAgentSettings(codex, agentSettings({ output: { offered: true, chosen: "friendly" } }))
      await settle()
      expect(row()).toBeNull()
      core.setAgentSettings(codex, agentSettings())
      await settle()
      expect(row()).not.toBeNull()
    }
    await pressed(button("Usage"))
    expect(controls.usage.isOpen.peek()).toBe(true)
    await goAndReturn()
    expect(controls.usage.isOpen.peek()).toBe(false)
    await pressed(button("Model: Opus 5.6"))
    expect(choices()).toHaveLength(3)
    await goAndReturn()
    expect(choices()).toEqual([])
  })

  it("says why a choice was refused", async () => {
    const { core, toasts } = await open({ peerUserId: codex })
    core.intentMode = "reject"
    await pressed(button("Permissions: Auto"))
    await choose("Full access")
    expect(toasts).toHaveLength(1)
  })

  it("puts the caret in the field when the space between its controls is pressed", async () => {
    const { focusComposer } = await open({ peerUserId: codex })
    row()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
    expect(focusComposer).toHaveBeenCalledOnce()
  })
})

describe("Agent Settings", () => {
  it("is not offered in a chat with a person, or without an agent", async () => {
    await open({ peerUserId: ava })
    expect(button("Agent Settings")).toBeUndefined()
    mounted!.unmount()
    h!.dispose()
    await open({}, {})
    expect(button("Agent Settings")).toBeUndefined()
  })

  it("lists the agent's settings, and asks it for them when it opens", async () => {
    const { core } = await open({}, {
      [codex]: agentSettings({}, [
        { id: "web", label: "Web search", control: { kind: "toggle", value: true } },
        { id: "reset", label: "New session", control: { kind: "button" } },
        { id: "host", label: "Machine", control: { kind: "info", text: "studio" } },
      ]),
    })
    expect(core.intents).toEqual([])
    await pressed(button("Agent Settings"))
    expect(core.intents.map(({ intent }) => intent)).toEqual([{ kind: "refreshAgentSettings", chatId, botUserId: codex, force: false }])
    expect(dialog().textContent).toContain("Codex")
    for (const text of ["Output", "Default (Detailed)", "Opus 5.6", "Asks about what matters.", "Web search", "Machine", "studio"]) expect(dialog().textContent).toContain(text)
    expect(dialog().querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true")
  })

  it("sends a switch, a press and a choice", async () => {
    const { sent } = await open({}, {
      [codex]: agentSettings({}, [
        { id: "web", label: "Web search", control: { kind: "toggle", value: true } },
        { id: "reset", label: "New session", control: { kind: "button" } },
      ]),
    })
    await pressed(button("Agent Settings"))
    await pressed(dialog().querySelector<HTMLElement>('[role="switch"]')!)
    await pressed(button("New session", dialog()))
    await pressed(button(/^Reasoning/, dialog()))
    expect(choices()).toEqual(["Use default — High", "Low", "✓High"])
    await choose("Low")
    const base = { kind: "setAgentSetting", chatId, botUserId: codex }
    expect(sent()).toEqual([
      { ...base, itemId: "web", value: false },
      { ...base, itemId: "reset" },
      { ...base, itemId: AGENT_SETTING.reasoning, value: "low" },
    ])
  })

  it("shows a press that is on its way, also Compact beside the context", async () => {
    const context = { id: `${AGENT_SETTING.context}`, label: "Context", control: { kind: "info" as const, text: "182k / 1M" } }
    const { core } = await open({}, { [codex]: agentSettings({}, [context, { id: AGENT_SETTING.compact, label: "Compact", control: { kind: "button" } }]) })
    await pressed(button("Agent Settings"))
    expect(button("Compact", dialog())?.getAttribute("aria-disabled")).toBeNull()
    core.setAgentSettings(codex, agentSettings({ pending: [AGENT_SETTING.compact] }, [context, { id: AGENT_SETTING.compact, label: "Compact", control: { kind: "button" } }]))
    await settle()
    expect(button("Compact", dialog())?.getAttribute("aria-disabled")).toBe("true")
  })

  it("sets how the agent replies here, and everywhere", async () => {
    const { sent } = await open({}, { [codex]: agentSettings({ output: { offered: true, chosen: "friendly", usual: "detailed" } }) })
    await pressed(button("Agent Settings"))
    await pressed(button("Output: Friendly", dialog()))
    expect(choices()).toEqual(["Default (Detailed)", "Detailed", "✓Friendly", "Agent Default"])
    await choose("Friendly") // Chosen already: nothing to send.
    await pressed(button("Output: Friendly", dialog()))
    await choose("Default (Detailed)")
    expect(sent()).toEqual([{ kind: "setAgentOutput", botUserId: codex, chatId }])
  })

  it("shows how it replies without a choice to who does not manage it", async () => {
    await open({}, { [codex]: agentSettings({ manages: false }) })
    await pressed(button("Agent Settings"))
    expect(dialog().textContent).toContain("Default (Detailed)")
    expect(button(/^Output/, dialog())).toBeUndefined()
  })

  it("says a reason that several settings share once", async () => {
    const locked = { disabled: true, disabledReason: "Only Nora can change these settings." }
    await open({}, {
      [codex]: agentSettings({
        sections: [{ id: "agent", items: [select("a", "First", "x", [{ id: "x", label: "X" }], locked), select("b", "Second", "y", [{ id: "y", label: "Y" }], locked)] }],
      }),
    })
    await pressed(button("Agent Settings"))
    expect(dialog().textContent!.split("Only Nora can change these settings.")).toHaveLength(2)
    expect(button(/^First/, dialog())).toBeUndefined()
  })

  it("shows what went wrong, and asks again", async () => {
    const { core } = await open({}, { [codex]: agentSettings({ problem: "Codex did not answer.", sections: undefined as never }) })
    await pressed(button("Agent Settings"))
    expect(dialog().textContent).toContain("Codex did not answer.")
    core.intents.length = 0
    await pressed(button("Retry", dialog()))
    expect(core.intents.map(({ intent }) => intent)).toEqual([{ kind: "refreshAgentSettings", chatId, botUserId: codex, force: true }])
  })

  it("says that it is offline, not that an agent it could not ask has no settings", async () => {
    const nothing = agentSettings({ output: { offered: false }, sections: [], catalog: undefined as never, reportsUsage: false })
    const { core } = await open({}, { [codex]: nothing })
    await pressed(button("Agent Settings"))
    expect(dialog().textContent).toContain("has no settings for this chat")
    core.setConnection("waitingForNetwork")
    await settle()
    expect(dialog().textContent).toContain("Offline.")
    expect(dialog().textContent).not.toContain("has no settings")
  })

  it("closes when the last agent leaves the chat, and does not open by itself when one comes", async () => {
    const { core, panel } = await open()
    await pressed(button("Agent Settings"))
    core.setAgentSettings(codex, agentSettings({ output: { offered: false }, sections: undefined as never }))
    await settle()
    expect(button("Agent Settings")).toBeUndefined()
    core.setAgentSettings(codex, agentSettings())
    await settle()
    expect(button("Agent Settings")).toBeDefined()
    expect(panel.popover.isOpen.peek()).toBe(false)
  })

  it("goes from one agent of the chat to another", async () => {
    await open({}, { [codex]: agentSettings(), [claude]: agentSettings({}, [{ id: "host", label: "Machine", control: { kind: "info", text: "laptop" } }]) })
    await pressed(button("Agent Settings"))
    expect(dialog().textContent).not.toContain("laptop")
    await pressed(button("Settings of Codex, choose another agent"))
    expect(choices()).toEqual(["✓Codex", "Claude"])
    await choose("Claude")
    expect(dialog().textContent).toContain("laptop")
    expect(button("Settings of Claude, choose another agent")).toBeDefined()
  })
})

it("the value for no choice is the one agents use", () => expect(AGENT_DEFAULT_VALUE).toBe("__inline_provider_default__"))
