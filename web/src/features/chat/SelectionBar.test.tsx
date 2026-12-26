// @vitest-environment happy-dom
/** The bar for several selected messages, over the real selection and message actions of a scripted chat. */
import type { MessageRow, QueryDescriptor } from "@inline/core-protocol"
import { chatId, userId } from "@inline/ids"
import { manualTime, type ManualTime } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { message } from "@inline/reactive/testing"
import { AccountSession } from "@inline/view/features"
import { afterEach, beforeEach, expect, it } from "vitest"
import type { ShellModel } from "../../app/shell-model"
import { coreHarness, microtasks, type CoreHarness } from "../../app/test-fixtures"
import { button, press, watchConsole } from "../../app/test-view"
import { MessageActions } from "./message-actions"
import { MessageLayers } from "./message-layers"
import { MessageSelection } from "./message-selection"
import { SelectionBar } from "./SelectionBar"

const me = userId("1")
const chat = chatId("5")
const own = [message(5, 1, "one", { fromId: me, out: true }), message(5, 2, "two", { fromId: me, out: true })]
const theirs = message(5, 3, "from Ada", { fromId: userId("7") })
const sending = message(5, 4, "on its way", { fromId: me, out: true, state: "sending", clientKey: "k4" })

let time: ManualTime
let core: CoreHarness
let session: AccountSession
let actions: MessageActions
let selection: MessageSelection
let mounted: Mounted | undefined
let watched: ReturnType<typeof watchConsole>
let releaseChat: () => void

const settle = async () => {
  time.frame()
  await microtasks()
  update(() => {})
}

beforeEach(async () => {
  watched = watchConsole()
  time = manualTime()
  core = coreHarness(time)
  session = new AccountSession({ userId: me, token: "t", connect: () => core.connection, clock: time })
  const lease = session.openChat(chat)
  releaseChat = () => lease.release()
  const isWindow = (query: QueryDescriptor) => query.kind === "chatWindow" && query.chatId === chat
  core.list(isWindow, [...own, theirs, sending])
  core.endpoint.patch({ resources: [{ sub: core.sub(isWindow), value: { kind: "window", hasOlder: false, hasNewer: false, atLatest: true, loading: "none" } }] })
  actions = new MessageActions({ session, copyText: () => {}, toast: () => {}, origin: "https://app.test", layers: (host) => new MessageLayers(host) })
  actions.attach()
  selection = new MessageSelection({ selectable: () => true })
  mounted = mount(() => <SelectionBar selection={selection} shell={{ session, messageActions: actions } as unknown as ShellModel} />)
  await settle()
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  releaseChat()
  document.body.replaceChildren()
  watched.check()
})

const select = (...rows: MessageRow[]) => update(() => rows.forEach((row) => selection.begin(row.id)))
const count = () => document.querySelector('[aria-live="polite"]')?.textContent
const deletes = () => core.endpoint.commands("intent").filter((command) => command.intent.kind === "deleteMessages").map((command) => command.intent)

it("counts what is selected, and Cancel ends it", () => {
  select(own[0]!)
  expect(count()).toBe("1 message selected")
  select(theirs)
  expect(count()).toBe("2 messages selected")
  press("Cancel")
  expect(selection.active.peek()).toBe(false)
  expect(button("Forward").disabled).toBe(true)
})

it("Delete is off while one of them cannot be deleted, and while nothing is selected", () => {
  expect(button("Delete").disabled).toBe(true)
  select(own[0]!, theirs)
  expect(button("Delete").disabled).toBe(false)
  select(sending)
  expect(button("Delete").disabled).toBe(true)
})

it("Delete asks, then deletes all of them and ends the selection", async () => {
  select(...own)
  press("Delete")
  await settle()
  expect(actions.layers.peek()?.pendingConfirm.peek()?.title).toContain("2")
  expect(deletes()).toEqual([])
  expect(selection.count.peek()).toBe(2)
  update(() => actions.layers.peek()?.confirmPending())
  expect(deletes()).toEqual([expect.objectContaining({ chatId: chat, messageIds: own.map((row) => row.messageId) })])
  expect(selection.active.peek()).toBe(false)
})

it("Forward takes them to the chat picked, and ends the selection only then", async () => {
  select(own[0]!, theirs)
  press("Forward")
  await settle()
  expect(actions.layers.peek()?.forwardTargets.peek()?.map((target) => target.rowId)).toEqual([own[0]!.id, theirs.id])
  expect(selection.active.peek()).toBe(true)
  update(() => actions.layers.peek()?.forwardTo(chatId("9"), "Ada"))
  const forwards = core.endpoint.commands("intent").filter((command) => command.intent.kind === "forwardMessages")
  expect(forwards).toHaveLength(1)
  expect(selection.active.peek()).toBe(false)
})
