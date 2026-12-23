import type { BotCommandInfo, ChatRow, IntentResult, UserRow } from "@inline/core-protocol"
import { rowKey } from "@inline/core-protocol"
import { chatId as toChatId, spaceId as toSpaceId, userId as toUserId } from "@inline/ids"
import { computed, effect, signal } from "@inline/reactive"
import { userAvatarSeed } from "@inline/chat-ui"
import type { AccountSession } from "@inline/view/features"
import { afterEach, describe, expect, it } from "vitest"
import { createAddPeople } from "../chat-info/add-people"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { ChatCommands } from "./chat-commands"
import { contentNames } from "./content-handlers"

/**
 * A person has one letter and one colour wherever they are drawn: their
 * name's (`userAvatarSeed`), as on the Mac, never one made from their ID.
 */

const me = toUserId("1")
const noah: UserRow = { kind: "user", id: toUserId("2"), firstName: "Noah", lastName: "Garcia", username: "noah", photoUrl: "https://photos.test/noah.jpg" }
const helper: UserRow = { kind: "user", id: toUserId("3"), firstName: "Helper", username: "helper", bot: true }
const space = toSpaceId("7")
const thread: ChatRow = { kind: "chat", id: toChatId("10"), title: "Plan", spaceId: space }

let h: TestHarness | undefined
let stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops) stop()
  stops = []
  h?.dispose()
  h = undefined
})

const setup = async () => {
  h = testHarness({ me })
  h.core.setUsers([{ kind: "user", id: me, firstName: "Mo" }, noah, helper])
  h.core.setChat(thread)
  h.core.setParticipants(thread.id, [me, helper.id])
  h.core.setSpaceMembers(space, [{ userId: me }, { userId: noah.id }, { userId: helper.id }])
  h.client.subscribe({ kind: "chat", chatId: thread.id })
  h.client.subscribe({ kind: "spaceMembers", spaceId: space })
  await h.flush()
  return h
}

describe("a person's letter and colour", () => {
  it("are the name's in the people picker", async () => {
    const { client, flush } = await setup()
    const picker = createAddPeople({ client, spaceId: signal(space), excluded: signal(new Set([me])), onAdd: () => {} })
    stops.push(() => picker.dispose(), effect(() => void picker.matches.get()))
    picker.open()
    await flush()
    const seeds = picker.matches.peek().map((person) => [person.name, person.avatar.seed])
    expect(seeds).toEqual([
      ["Noah Garcia", userAvatarSeed(noah)],
      ["Helper", userAvatarSeed(helper)],
    ])
  })

  it("are the name's in message content", async () => {
    const { client } = await setup()
    const names = contentNames((key) => client.store.rowByKey(key).peek())
    expect(names.user?.(noah.id)?.seed).toBe(userAvatarSeed(noah))
    expect(client.store.rowByKey(rowKey("user", noah.id)).peek()).toBeDefined()
  })

  it("are the bot's own in the list of commands, with its photo", async () => {
    const { client, core, flush } = await setup()
    const known: BotCommandInfo = { botUserId: helper.id, botName: "Helper", command: "help", description: "Shows help" }
    const unknown: BotCommandInfo = { botUserId: toUserId("99"), botName: "Stranger", command: "hello", description: "" }
    core.setUsers([{ ...helper, photoUrl: "https://photos.test/helper.jpg" }])
    await flush()
    const result: IntentResult = { tx: "t1" as IntentResult["tx"], status: "confirmed", commands: [known, unknown] }
    const session = {
      client: { store: client.store, intent: () => Object.assign(Promise.resolve(result), { tx: result.tx }) },
    } as unknown as AccountSession
    const commands = new ChatCommands(session, thread.id)
    const rows = computed(() => commands.suggest({ kind: "command", query: "", start: 0, end: 1 } as never))
    stops.push(() => commands.dispose(), effect(() => void rows.get()))
    await flush()
    expect(rows.peek().map((row) => row.avatar)).toEqual([
      { name: "Helper", seed: userAvatarSeed(helper), src: "https://photos.test/helper.jpg" },
      // Not on this device: the name the command came with.
      { name: "Stranger", seed: "Stranger" },
    ])
  })
})
