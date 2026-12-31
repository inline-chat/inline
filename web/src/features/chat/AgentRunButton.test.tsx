// @vitest-environment happy-dom
/** The stop button beside the composer: there while an agent works, still while it stops, gone after. */
import type { AgentWork, UserRow } from "@inline/core-protocol"
import { createComposerController } from "@inline/composer"
import { chatId as toChatId, userId as toUserId } from "@inline/ids"
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import { AccountSession } from "@inline/view/features"
import { flush } from "solid-js"
import { afterEach, describe, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { AgentRunButton, agentToStop } from "./AgentRunButton"
import type { ContentToast } from "./chat-content"

const me = toUserId("1")
const chatId = toChatId("100")
const bot = (id: string, firstName?: string): UserRow => ({ kind: "user", id: toUserId(id), bot: true, ...(firstName ? { firstName } : {}) }) as UserRow
const work = (id: string, state: AgentWork["state"] = "working"): AgentWork => ({ botUserId: toUserId(id), sessionId: `7${id}`, state })

let h: TestHarness | undefined
let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  h?.dispose()
  h = undefined
})

const settle = async (t: TestHarness) => {
  for (let i = 0; i < 4; i++) {
    await t.flush()
    for (let j = 0; j < 10; j++) await Promise.resolve()
  }
  flush()
}

const open = async () => {
  h = testHarness({ me })
  const t = h
  t.core.setUsers([bot("2", "Codex"), bot("3")])
  t.core.setChat({ kind: "chat", id: chatId, title: "Fix the build" })
  const session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  const toasts: ContentToast[] = []
  const composer = createComposerController({ send: async () => ({ ok: true }) as never, platform: "mac" } as never)
  mounted = mount(() => (
    <AgentRunButton session={session} chat={session.openChat(chatId).model} composer={composer} focusComposer={() => {}} toast={(toast) => void toasts.push(toast)} openExternal={() => {}} />
  ))
  await settle(t)
  const button = () => mounted!.container.querySelector("button")
  return { t, toasts, button, stops: () => t.core.intents.filter(({ intent }) => intent.kind === "stopAgent").map(({ intent }) => intent) }
}

describe("the agent stop button", () => {
  it("shows while an agent works, and stops its session once", async () => {
    const { t, button, stops } = await open()
    t.core.intentMode = "hold"
    expect(button()).toBeNull()
    t.core.setAgentWork([work("2")])
    await settle(t)
    expect(button()?.getAttribute("aria-label")).toBe("Stop Codex")
    button()!.click()
    await settle(t)
    expect(button()?.getAttribute("aria-label")).toBe("Stopping Codex…")
    expect(button()?.getAttribute("aria-disabled")).toBe("true")
    button()!.click()
    expect(stops()).toEqual([{ kind: "stopAgent", chatId, sessionId: "72" }])
    t.core.setAgentWork([])
    await settle(t)
    expect(button()).toBeNull()
  })

  it("does nothing while the agent is stopping already", async () => {
    const { t, button, stops } = await open()
    t.core.setAgentWork([work("3", "stopping")])
    await settle(t)
    expect(button()?.getAttribute("aria-label")).toBe("Stopping Agent…")
    button()!.click()
    expect(stops()).toEqual([])
  })

  it("can be pressed again after a refusal, which says why", async () => {
    const { t, button, toasts } = await open()
    t.core.intentMode = "offline"
    t.core.setAgentWork([work("2")])
    await settle(t)
    button()!.click()
    await settle(t)
    expect(button()?.getAttribute("aria-label")).toBe("Stop Codex")
    expect(toasts.map(({ title }) => title)).toEqual(["You're offline"])
  })

  it("is for the agent the draft is for, else the first", () => {
    const both = [work("2"), work("3")]
    expect(agentToStop(both, [])).toBe(both[0])
    expect(agentToStop(both, [toUserId("9"), toUserId("3")])).toBe(both[1])
    expect(agentToStop([], [toUserId("3")])).toBeUndefined()
  })
})
