import { DialogNotificationSettings_Mode } from "@inline-chat/protocol/core"
import type { DialogRow, Intent, MessageRow } from "@inline/core-protocol"
import { chatId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { SeededRandom, seedFromEnv } from "../../testing/rng"
import { ModelHost, SELF } from "./model-host"

/**
 * What a person does to one chat, at random and quickly: archive it and take
 * it out, open and close it, mark it as unread and as read, set its
 * notifications, write in it. Meanwhile the connection drops, dies without a
 * sign, the network goes, the app restarts, and answers and pushes overtake
 * each other. At the end the server has the last one of each, this device
 * shows the same, and the messages stand in the order they were written.
 *
 * - Default: the seeds below; each of them failed once.
 * - `OWN_CHANGES_SEED=<n>`: only that one, with what happened in it.
 * - `OWN_CHANGES_SEEDS=<count>`: that many, from a random start.
 */

const DEFAULT_SEEDS = [9, 16, 42, 70, 84, 195, 298, 632, 636, 707]
const STEPS = 14

const single = seedFromEnv("OWN_CHANGES_SEED")
const count = Number(process.env.OWN_CHANGES_SEEDS ?? 0)
const start = Math.floor(Math.random() * 1_000_000)
const seeds = single != null ? [single] : count > 0 ? Array.from({ length: count }, (_, index) => start + index) : DEFAULT_SEEDS

const plan = chatId(10)
type Ends = Pick<DialogRow, "archived" | "open" | "unreadMark" | "notificationMode">

const NOTIFICATIONS = { all: DialogNotificationSettings_Mode.ALL, none: DialogNotificationSettings_Mode.NONE }

const run = async (seed: number) => {
  const random = new SeededRandom(seed)
  const host = new ModelHost()
  const log: string[] = []
  const last: Partial<Ends> = {}
  const written: string[] = []
  const { model, time } = host
  let online = true

  /** Every answer and push takes a time of its own, so any of them can overtake another. */
  const connect = async () => {
    await host.start({ online, sideBySide: true })
    const { transport } = host
    host.endpoint.interceptor = ({ kind, message }) => {
      if (kind !== "push" && kind !== "result") return "deliver"
      const { connection } = transport
      setTimeout(() => {
        if (transport === host.transport && transport.connection === connection) void transport.deliver(message)
      }, random.int(1, 60))
      return "drop"
    }
    host.ui.subscribeTo(2, { kind: "sidebar", mode: "all" })
    host.ui.subscribeTo(3, { kind: "sidebar", mode: "archived" })
    host.ui.subscribeTo(4, { kind: "chatWindow", chatId: plan, anchor: "latest" })
  }
  const goOnline = (value: boolean) => {
    online = value
    host.ui.post({ kind: "signal", signal: { kind: "online", online } })
  }
  const change = (intent: Intent, ends: Partial<Ends> = {}) => {
    host.intent(`own-${log.length}`, intent)
    Object.assign(last, ends)
  }
  const steps: Record<string, (on: boolean) => unknown> = {
    archive: (on) => change({ kind: "setDialogArchived", chatId: plan, archived: on }, { archived: on }),
    // Opening a chat takes it out of the archive.
    open: (on) => change({ kind: "setDialogOpen", chatId: plan, open: on }, { open: on, ...(on ? { archived: false } : {}) }),
    mark: (on) => change({ kind: on ? "markUnread" : "readAll", chatId: plan }, { unreadMark: on }),
    notify: (on) => {
      const mode = on ? "all" : "none"
      change({ kind: "setDialogNotifications", chatId: plan, mode }, { notificationMode: mode })
    },
    write: () => {
      const text = `message ${written.length + 1}`
      written.push(text)
      // Writing in a closed chat opens it.
      const ends = last.open === false ? { open: true, archived: false } : {}
      change({ kind: "sendText", chatId: plan, clientKey: String(5_000 + written.length), text }, ends)
    },
    drop: () => online && host.transport.disconnect("dropped"),
    silence: () => online && host.transport.silence(),
    network: goOnline,
    slowDisk: () => {
      const release = host.disk.holdWrites()
      setTimeout(release, random.int(1, 200))
    },
    restart: async () => {
      await time.advance(20)
      await host.stop()
      await connect()
    },
  }

  try {
    model.addUser(2n, "Ada")
    model.addChat({ id: 10n, title: "Plan", participants: [2n] })
    model.requireDialog(10n).open = true
    model.postMessage({ chatId: 10n, fromId: 2n, text: "one" })
    await host.seedDisk()
    await connect()
    for (let step = 0; step < STEPS; step += 1) {
      const name = random.pick(Object.keys(steps))
      const on = random.bool()
      log.push(`${time.now() % 1_000_000} ${name} ${on}`)
      await steps[name]!(on)
      await time.advance(random.int(0, 150))
    }
    goOnline(true)
    // A connection that died without a sign takes half a minute to notice.
    await time.advance(60_000)
    await host.synced()
    await time.advance(5_000)

    const dialog = model.requireDialog(10n)
    const server: Ends = {
      archived: dialog.archived ?? false,
      open: dialog.open ?? false,
      unreadMark: dialog.unreadMark ?? false,
      notificationMode: dialog.notificationMode === NOTIFICATIONS.all ? "all" : dialog.notificationMode === NOTIFICATIONS.none ? "none" : undefined,
    }
    const here = host.ui.rows(2).concat(host.ui.rows(3))[0] as DialogRow
    const only = (row: Ends) => Object.fromEntries(Object.keys(last).map((key) => [key, row[key as keyof Ends]]))
    const landed = model.chatState(10n).messages.filter(({ fromId }) => fromId === SELF).map(({ text }) => text)
    const shown = (host.ui.rows(4) as MessageRow[]).slice(1).map(({ text }) => text)
    return { log, wanted: { ends: last, landed: written, shown: written }, server: only(server), here: only(here), landed, shown }
  } finally {
    await host.dispose()
  }
}

describe("changes of one chat, made at random", () => {
  it.each(seeds)(
    "seed %i ends as they were made",
    async (seed) => {
      const { log, wanted, server, here, landed, shown } = await run(seed)
      const story = `OWN_CHANGES_SEED=${seed}\n${log.join("\n")}`
      expect({ ends: server, landed, shown }, `on the server, ${story}`).toEqual(wanted)
      expect(here, `on this device, ${story}`).toEqual(wanted.ends)
    },
    20_000,
  )
})
