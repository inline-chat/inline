// @vitest-environment happy-dom
/** Delete Chat, Leave Chat and Delete History as the chat's menu opens them, over a scripted core. */
import type { Intent } from "@inline/core-protocol"
import { chatId, userId } from "@inline/ids"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { AccountSession } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { alertDialog, press, typeIn, watchConsole } from "../../app/test-view"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { ChatExitLauncher } from "./ChatExitDialog"
import type { ChatExit } from "./chat-exit"
import { ClearHistoryLauncher } from "./ClearHistoryDialog"

const me = userId("1")
const id = chatId("10")

let h: TestHarness
let session: AccountSession
let mounted: Mounted | undefined
let done: string[]
let watched: ReturnType<typeof watchConsole>

beforeEach(() => {
  watched = watchConsole()
  done = []
  h = testHarness({ me })
  h.core.setChat({ kind: "chat", id, title: "Launch week", createdBy: me })
  session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: h.core.endpoint, client: h.client, close: () => {} }),
    clock: h.time,
  })
  session.workspace.open({ kind: "chat", chatId: id })
  h.core.intentMode = "hold"
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  h.dispose()
  document.body.replaceChildren()
  watched.check()
})

const settle = async () => {
  await h.flush()
  update(() => {})
}
const show = async (view: () => JSX.Element) => {
  mounted = mount(view)
  await settle()
}
const click = async (name: string) => {
  press(name, alertDialog()!)
  await settle()
}
const sent = <K extends Intent["kind"]>(kind: K) => h.core.intentsOf(kind)
const settled = async (result: { status: "confirmed" } | { status: "rejected"; reason: "server"; message: string }) => {
  h.core.publish([{ tx: h.core.intents.at(-1)!.tx, ...result } as never])
  await settle()
}
const refusal = { status: "rejected", reason: "server", message: "Not now." } as const
const said = () => alertDialog()?.querySelector('[role="alert"]')?.textContent

describe("leaving a thread", () => {
  const open = (exit: ChatExit) =>
    show(() => <ChatExitLauncher session={session} chatId={id} exit={exit} chatTitle="Launch week" onDone={(title) => done.push(title)} />)

  for (const [exit, action, intent, title, question] of [
    ["delete", "Delete", { kind: "deleteChat", chatId: id }, "Chat deleted",
      "Delete “Launch week” for everyone?All its messages and any reply threads are deleted. This can’t be undone."],
    ["leave", "Leave", { kind: "removeChatParticipant", chatId: id, userId: me }, "Left chat",
      "Leave ChatLeave “Launch week”? This removes it from your chat list."],
  ] as const) {
    it(`${exit}: asks at once, sends on ${action}, and says so only once it is done`, async () => {
      await open(exit)
      expect(alertDialog()?.textContent).toContain(question)
      expect(sent(intent.kind)).toEqual([])
      await click(action)
      expect(sent(intent.kind)).toEqual([intent])
      expect(done).toEqual([])
      await settled(refusal)
      expect(said()).toBe("Not now.")
      expect(done).toEqual([])
      expect(session.workspace.focusedDestination.peek().kind).toBe("chat")
      await click(action)
      await settled({ status: "confirmed" })
      expect(done).toEqual([title])
      expect(session.workspace.focusedDestination.peek()).toEqual({ kind: "empty" })
    })
  }

  it("Cancel sends nothing", async () => {
    await open("delete")
    await click("Cancel")
    expect(alertDialog()).toBeNull()
    expect(sent("deleteChat")).toEqual([])
  })
})

describe("deleting a chat's history", () => {
  const open = () => show(() => <ClearHistoryLauncher session={session} chatId={id} chatTitle="Launch week" onDone={() => done.push("done")} />)
  const choice = (label: string) =>
    [...alertDialog()!.querySelectorAll("label")].find((item) => item.textContent?.trim().startsWith(label))!.querySelector("input")!
  const pick = async (label: string) => {
    update(() => choice(label).click())
    await settle()
  }

  it("deletes what the chosen range says, after asking once more", async () => {
    await open()
    expect(choice("Keep last 90 days").checked).toBe(true)
    await pick("Keep last 7 days")
    await pick("Delete reply threads")
    await click("Delete…")
    expect(said()).toContain("older than 7 days")
    expect(sent("clearChatHistory")).toEqual([])
    await click("Delete History")
    expect(sent("clearChatHistory")).toEqual([{ kind: "clearChatHistory", chatId: id, keepLastDays: 7, deleteReplyThreads: true }])
    await settled({ status: "confirmed" })
    expect(alertDialog()).toBeNull()
    expect(done).toEqual(["done"])
  })

  it("takes a number of days, and a changed choice takes the question back", async () => {
    await open()
    await pick("Delete all history")
    await click("Delete…")
    expect(said()).toContain("all history")
    await pick("Custom")
    expect(said()).toBeUndefined()
    typeIn(alertDialog()!.querySelector<HTMLInputElement>('input[type="number"]')!, "12")
    await settle()
    await click("Delete…")
    await click("Delete History")
    expect(sent("clearChatHistory")).toEqual([{ kind: "clearChatHistory", chatId: id, keepLastDays: 12 }])
  })

  it("holds the choices while it deletes, without disabling them, which would drop the focus", async () => {
    await open()
    await pick("Custom")
    await click("Delete…")
    await click("Delete History")
    const fields = [...alertDialog()!.querySelectorAll("input")]
    expect(fields.map((field) => [field.disabled, field.getAttribute("aria-disabled")])).toEqual(fields.map(() => [false, "true"]))
    expect(alertDialog()!.querySelector<HTMLInputElement>('input[type="number"]')!.readOnly).toBe(true)
    // The browser takes a prevented press back.
    expect(choice("Delete all history").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))).toBe(false)
    expect(sent("clearChatHistory")).toEqual([{ kind: "clearChatHistory", chatId: id, keepLastDays: 90 }])
  })

  it("stays open and says why when it was refused", async () => {
    await open()
    await click("Delete…")
    await click("Delete History")
    await settled(refusal)
    expect(said()).toBe("Not now.")
    expect(done).toEqual([])
  })
})
