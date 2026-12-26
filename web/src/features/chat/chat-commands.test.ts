import type { AccountSession } from "@inline/view/features"
import { createComposerController } from "@inline/composer"
import type { BotCommandInfo } from "@inline/core-protocol"
import { chatId, userId } from "@inline/ids"
import { computed, effect } from "@inline/reactive"
import { expect, it } from "vitest"
import { testHarness } from "../chat-info/testing"
import { ChatCommands } from "./chat-commands"

it("puts a picked command into the message with one space after it, which is not part of the command", async () => {
  const h = testHarness({ me: userId("1") })
  const bots: BotCommandInfo[] = [
    { botUserId: userId("3"), botName: "Helper", botUsername: "helper", command: "help", description: "" },
    { botUserId: userId("4"), botName: "Other", botUsername: "other", command: "help", description: "" },
    { botUserId: userId("3"), botName: "Helper", botUsername: "helper", command: "plan", description: "" },
  ]
  const session = {
    client: { store: h.client.store, intent: () => Object.assign(Promise.resolve({ tx: "t1", status: "confirmed", commands: bots }), { tx: "t1" }) },
  } as unknown as AccountSession
  const commands = new ChatCommands(session, chatId("10"))
  const rows = computed(() => commands.suggest({ kind: "command", query: "", start: 0, end: 1 } as never))
  const stop = effect(() => void rows.get())
  await h.flush()
  const picked = rows.peek().map(({ item }) => {
    const composer = createComposerController({ safeUrl: () => null, send: () => ({ status: "accepted" }) })
    composer.insertText("/")
    composer.acceptAutocomplete(item)
    const { text, entities } = composer.doc.peek()
    return [text, entities]
  })
  const command = (length: number) => [{ type: "botCommand", offset: 0, length }]
  // Two bots with the same command: the bot is named.
  expect(picked).toEqual([
    ["/help@helper ", command(12)],
    ["/help@other ", command(11)],
    ["/plan ", command(5)],
  ])
  stop()
  commands.dispose()
  h.dispose()
})
