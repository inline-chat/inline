// @vitest-environment happy-dom
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { DialogController } from "@inline/ui"
import { afterEach, expect, it, vi } from "vitest"
import { createEmojiServices } from "../emoji"
import type { MessageLayers } from "./message-layers"
import { MessageActionLayers } from "./MessageActionLayers"

const avatars = vi.hoisted(() => [] as { name: string; seed?: string; src?: string }[])
vi.mock("@inline/ui/solid", async (original) => ({
  ...(await original<object>()),
  Avatar: (props: { name: string; seed?: string; src?: string }) => {
    avatars.push({
      get name() {
        return props.name
      },
      get seed() {
        return props.seed
      },
      get src() {
        return props.src
      },
    } as never)
    return null
  },
}))

let mounted: Mounted | undefined
afterEach(() => mounted?.unmount())

it("Forward draws each chat with the sidebar's colour seed and photo", () => {
  const none = signal(undefined)
  const targets = signal<readonly object[] | undefined>(undefined)
  const layers = {
    forwardTargets: targets,
    pendingConfirm: none,
    pickerTarget: none,
    picker: { trigger: {}, content: { attach: () => () => {} } },
    confirm: new DialogController(),
    forward: new DialogController(),
  } as unknown as MessageLayers
  const chats = signal([
    { chatId: "1012", title: "Release notes", archived: false, avatar: { seed: "Release notes" } },
    { chatId: "1013", title: "Ada L", archived: false, avatar: { seed: "Ada Lovelace", photoUrl: "https://cdn.example/a.jpg" } },
  ] as never[])
  mounted = mount(() => <MessageActionLayers layers={layers} emoji={createEmojiServices()} chats={chats} />)
  // Closed, it follows no chat.
  expect(avatars).toEqual([])
  update(() => targets.set([{ chatId: "1" }]))
  expect(avatars.map(({ seed, src }) => ({ seed, src }))).toEqual([
    { seed: "Release notes", src: undefined },
    { seed: "Ada Lovelace", src: "https://cdn.example/a.jpg" },
  ])
})
