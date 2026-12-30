import type { AccountSession } from "@inline/view/features"
import { createComposerController } from "@inline/composer"
import type { BotCommandInfo } from "@inline/core-protocol"
import { chatId, userId } from "@inline/ids"
import { computed, effect } from "@inline/reactive"
import { expect, it } from "vitest"
import { testHarness } from "../chat-info/testing"
import { ChatCommands } from "./chat-commands"

const sessionWith = (h: ReturnType<typeof testHarness>, commands: BotCommandInfo[]) =>
  ({
    client: { store: h.client.store, intent: () => Object.assign(Promise.resolve({ tx: "t1", status: "confirmed", commands }), { tx: "t1" }) },
  }) as unknown as AccountSession

it("says what each command takes, and sends at once only those that take nothing", async () => {
  const h = testHarness({ me: userId("1") })
  const helper = { botUserId: userId("3"), botName: "Helper", botUsername: "helper", description: "" }
  const other = { botUserId: userId("4"), botName: "Other", botUsername: "Other", description: "" }
  const commands = new ChatCommands(
    sessionWith(h, [
      { ...helper, command: "Queue", argsHint: " <work> " },
      { ...other, command: "Queue", argsHint: "[task]" },
      { ...helper, command: "status", argsHint: " " },
    ]),
    chatId("10"),
  )
  // A restored draft asks before a `/` is ever typed.
  const hint = computed(() => commands.hint("queue"))
  const stop = effect(() => void hint.get())
  expect(hint.peek()).toBeUndefined()
  await h.flush()
  expect(hint.peek()).toMatchObject({ name: "work", required: true })
  expect(commands.hint("queue", "other")).toMatchObject({ name: "task", required: false })
  expect([commands.hint("queue", "nobody"), commands.hint("status"), commands.hint("unknown")]).toEqual([undefined, undefined, undefined])
  const rows = commands.suggest({ kind: "command", query: "", range: { from: 0, to: 1 } })
  expect(rows.map(({ title, sendsAtOnce }) => [title, sendsAtOnce])).toEqual([
    ["/Queue <work>", false],
    ["/Queue [task]", false],
    ["/status", true],
  ])
  stop()
  commands.dispose()
  h.dispose()
})

it("puts a picked command into the message with one space after it, which is not part of the command", async () => {
  const h = testHarness({ me: userId("1") })
  const bots: BotCommandInfo[] = [
    { botUserId: userId("3"), botName: "Helper", botUsername: "helper", command: "help", description: "" },
    { botUserId: userId("4"), botName: "Other", botUsername: "other", command: "help", description: "" },
    { botUserId: userId("3"), botName: "Helper", botUsername: "helper", command: "plan", description: "" },
  ]
  const commands = new ChatCommands(sessionWith(h, bots), chatId("10"))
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
