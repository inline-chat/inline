import type { ChatID } from "@inline/ids"
import { signal } from "@inline/reactive"
import type { ChatCandidate } from "@inline/view/quick-search"
import { expect, it } from "vitest"
import { ForwardList, forwardTitle } from "./forward-list"

const chat = (id: string, title: string, extra: object = {}) =>
  ({ chatId: id as ChatID, title, archived: false, ...extra }) as unknown as ChatCandidate

const design = chat("1", "Design")
const release = chat("2", "Release")
const icons = chat("3", "Icons", { parentChatId: "1", subtitle: "Design" })

const setup = () => {
  const chats = signal<readonly ChatCandidate[] | undefined>([design, release, icons, chat("4", "Old", { archived: true })])
  const targets = signal<readonly { chatId: ChatID }[] | undefined>([{ chatId: "9" as ChatID }])
  return { chats, targets, list: new ForwardList(chats, targets) }
}

it("starts with every chat and the first one chosen, whatever was typed the last time", () => {
  const { list, targets } = setup()
  list.setQuery("rel")
  expect(list.shown.peek()).toEqual([release])
  targets.set(undefined)
  targets.set([{ chatId: "9" as ChatID }])
  expect(list.query.peek()).toBe("")
  expect(list.shown.peek()).toEqual([design, release, icons])
  expect(list.chosen.peek()).toBe(design)
})

it("the chat the message is in comes last, so Return does not send it back there; typing its name still finds it", () => {
  const { list, targets } = setup()
  targets.set([{ chatId: design.chatId }])
  expect(list.shown.peek()).toEqual([release, icons, design])
  expect(list.chosen.peek()).toBe(release)
  list.setQuery("design")
  expect(list.shown.peek()).toEqual([design, icons])
})

it("the arrows move the choice and stop at the ends; typing chooses the first match", () => {
  const { list } = setup()
  list.move(-1)
  expect(list.chosen.peek()).toBe(design)
  list.move(1)
  list.move(1)
  list.move(1)
  expect(list.chosen.peek()).toBe(icons)
  list.setQuery("rel")
  expect(list.chosen.peek()).toBe(release)
})

it("keeps the choice when another chat moves above it", () => {
  const { list, chats } = setup()
  chats.set([release, design, icons])
  expect(list.chosen.peek()).toBe(design)
})

it("names a thread inside another with its parent, and finds it by that", () => {
  const { list } = setup()
  expect(forwardTitle(icons)).toBe("Design › Icons")
  list.setQuery("design")
  expect(list.shown.peek()).toEqual([design, icons])
})
