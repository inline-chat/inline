import { describe, expect, spyOn, test } from "bun:test"
import { RecurrenceFrequency, ScheduleAction, type CreateScheduleInput, type InputPeer } from "@inline-chat/protocol/core"
import { db, schema } from "@in/server/db"
import { SessionsModel } from "@in/server/db/models/sessions"
import {
  schedulePauseReasons,
  scheduleRunReasons,
  scheduleRunStatuses,
  scheduleRuns,
  scheduleStates,
  schedules,
  type DbSchedule,
} from "@in/server/db/schema/schedules"
import {
  addressBot,
  claimDueSchedules,
  FAILURE_NOTICE_AT,
  FAILURE_PAUSE_AT,
  finishRun,
  runLeasedSchedule,
} from "@in/server/modules/schedules/runner"
import {
  createSchedule,
  getSchedules,
  runScheduleNow,
  SCHEDULE_LIMITS,
  updateSchedule,
} from "@in/server/modules/schedules/service"
import { and, asc, eq } from "drizzle-orm"
import { setupTestLifecycle, testUtils } from "../setup"

setupTestLifecycle()

let seq = 0
const randomId = () => BigInt(Date.now()) * 1000n + BigInt(++seq)
const chatPeer = (chatId: number): InputPeer => ({ type: { oneofKind: "chat", chat: { chatId: BigInt(chatId) } } })
const userPeer = (userId: number): InputPeer => ({ type: { oneofKind: "user", user: { userId: BigInt(userId) } } })
const inMinutes = (minutes: number) => BigInt(Math.floor((Date.now() + minutes * 60_000) / 1000))

async function person(name: string) {
  const [user] = await db
    .insert(schema.users)
    .values({ firstName: name, username: `${name.toLowerCase()}_${++seq}`, pendingSetup: false })
    .returning()
  return user!
}

async function bot(name: string, creatorId: number | null, online = true) {
  const [user] = await db
    .insert(schema.users)
    .values({
      firstName: name,
      username: `${name.toLowerCase()}_${++seq}_bot`,
      bot: true,
      botCreatorId: creatorId,
      online,
      pendingSetup: false,
    })
    .returning()
  return user!
}

/** A space thread the given people can post in. */
async function spaceThread(...people: schema.DbUser[]) {
  const space = await testUtils.createSpace("Team")
  await db.insert(schema.members).values(people.map((user) => ({ userId: user.id, spaceId: space!.id, role: "member" as const })))
  const chat = await testUtils.createChat(space!.id, "General", "thread", true, people[0]!.id)
  return { space: space!, chat: chat! }
}

async function ownChat(user: schema.DbUser) {
  const [chat] = await db.insert(schema.chats).values({ type: "private", minUserId: user.id, maxUserId: user.id }).returning()
  return chat!
}

const loadSchedule = async (id: bigint | number) =>
  (await db.select().from(schedules).where(eq(schedules.id, Number(id))).limit(1))[0]!

const runsOf = (id: bigint | number) =>
  db.select().from(scheduleRuns).where(eq(scheduleRuns.scheduleId, Number(id))).orderBy(asc(scheduleRuns.occurrence))

/** Makes the schedule due as if `ago` ms had passed since it was due. */
async function makeDue(id: bigint | number, ago = 1000, patch: Partial<DbSchedule> = {}) {
  await db
    .update(schedules)
    .set({ nextRunAt: new Date(Date.now() - ago), ...patch })
    .where(eq(schedules.id, Number(id)))
}

/** One worker pass, as the worker does it. */
async function tick() {
  const { owner, ids } = await claimDueSchedules(new Date(), 20)
  for (const id of ids) await runLeasedSchedule(id, owner, new Date())
  return ids.length
}

const messagesIn = (chatId: number) =>
  db.select().from(schema.messages).where(eq(schema.messages.chatId, chatId)).orderBy(asc(schema.messages.messageId))

const oneOff = (peerId: InputPeer, text: string, extra: Partial<CreateScheduleInput> = {}): CreateScheduleInput => ({
  peerId,
  timing: { kind: { oneofKind: "at", at: inMinutes(5) } },
  text,
  silent: false,
  randomId: randomId(),
  ...extra,
})

const daily = (peerId: InputPeer, text: string, extra: Partial<CreateScheduleInput> = {}): CreateScheduleInput => ({
  peerId,
  timing: {
    kind: {
      oneofKind: "repeat",
      repeat: {
        frequency: RecurrenceFrequency.DAILY,
        interval: 1,
        weekdays: [],
        monthDays: [],
        minuteOfDay: 9 * 60,
        timeZone: "UTC",
      },
    },
  },
  text,
  silent: false,
  randomId: randomId(),
  ...extra,
})

describe("scheduled messages", () => {
  test("a one-off posts once as its owner and finishes", async () => {
    const owner = await person("Ana")
    const { chat } = await spaceThread(owner)
    const { schedule } = await createSchedule(oneOff(chatPeer(chat.id), "standup in 5"), { userId: owner.id })

    expect(await tick()).toBe(0)
    await makeDue(schedule!.id)
    expect(await tick()).toBe(1)

    const posted = await messagesIn(chat.id)
    expect(posted).toHaveLength(1)
    expect(posted[0]!.fromId).toBe(owner.id)
    // Only repeating schedules mark their messages.
    expect(posted[0]!.scheduleId).toBeNull()
    const row = await loadSchedule(schedule!.id)
    expect(row.state).toBe(scheduleStates.done)
    expect(row.nextRunAt).toBeNull()
    expect(row.leaseOwner).toBeNull()
    const [run] = await runsOf(schedule!.id)
    expect(run!.status).toBe(scheduleRunStatuses.posted)
    expect(run!.messageId).toBe(posted[0]!.messageId)

    expect(await tick()).toBe(0)
    expect(await messagesIn(chat.id)).toHaveLength(1)
  })

  test("creating twice with one random id makes one schedule", async () => {
    const owner = await person("Bo")
    const { chat } = await spaceThread(owner)
    const input = oneOff(chatPeer(chat.id), "once")
    const first = await createSchedule(input, { userId: owner.id })
    const second = await createSchedule(input, { userId: owner.id })
    expect(second.schedule!.id).toBe(first.schedule!.id)
    expect(await db.select().from(schedules).where(eq(schedules.ownerUserId, owner.id))).toHaveLength(1)
  })

  test("bots can't create schedules", async () => {
    const owner = await person("Cy")
    const { chat } = await spaceThread(owner)
    await expect(createSchedule(oneOff(chatPeer(chat.id), "x"), { userId: owner.id, isBot: true })).rejects.toThrow()
  })

  test("a reminder in your own chat notifies you", async () => {
    const owner = await person("Di")
    const chat = await ownChat(owner)
    const pushSessions = spyOn(SessionsModel, "getValidPushSessionsByUserIds")
    try {
      const { schedule } = await createSchedule(oneOff(userPeer(owner.id), "call the bank"), { userId: owner.id })
      await makeDue(schedule!.id)
      await tick()
      expect(await messagesIn(chat.id)).toHaveLength(1)
      // Notifications are prepared for the sender only when it's their own reminder.
      await Bun.sleep(50)
      expect(pushSessions.mock.calls.some(([ids]) => ids.length === 1 && ids[0] === owner.id)).toBe(true)
    } finally {
      pushSessions.mockRestore()
    }
  })

  test("a repeat posts tagged messages and folds missed runs into one", async () => {
    const owner = await person("Ed")
    const { chat } = await spaceThread(owner)
    const { schedule } = await createSchedule(daily(chatPeer(chat.id), "daily digest"), { userId: owner.id })
    const row = await loadSchedule(schedule!.id)
    const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000 - 60_000
    // As if it was made earlier and the server was down for three days.
    await makeDue(schedule!.id, Date.now() - threeDaysAgo, { rule: { ...row.rule!, startAt: threeDaysAgo - 1000 } })

    expect(await tick()).toBe(1)
    const posted = await messagesIn(chat.id)
    expect(posted).toHaveLength(1)
    expect(posted[0]!.scheduleId).toBe(row.id)
    const [run] = await runsOf(row.id)
    expect(run!.missedCount).toBeGreaterThanOrEqual(2)
    const after = await loadSchedule(row.id)
    expect(after.state).toBe(scheduleStates.active)
    expect(after.runCount).toBe(1)
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now())
    expect(await tick()).toBe(0)
  })

  test("two workers never both hold a schedule", async () => {
    const owner = await person("Fa")
    const { chat } = await spaceThread(owner)
    const { schedule } = await createSchedule(oneOff(chatPeer(chat.id), "race"), { userId: owner.id })
    await makeDue(schedule!.id)
    const [a, b] = await Promise.all([claimDueSchedules(new Date(), 20), claimDueSchedules(new Date(), 20)])
    expect(a.ids.length + b.ids.length).toBe(1)
  })

  test("a run left pending by a crashed worker posts once", async () => {
    const owner = await person("Gu")
    const { chat } = await spaceThread(owner)
    const { schedule } = await createSchedule(oneOff(chatPeer(chat.id), "retry me"), { userId: owner.id })
    await makeDue(schedule!.id)
    await tick()
    // Pretend the worker crashed after posting but before recording it.
    await db
      .update(scheduleRuns)
      .set({ status: scheduleRunStatuses.pending, date: new Date(Date.now() - 10 * 60_000) })
      .where(eq(scheduleRuns.scheduleId, Number(schedule!.id)))
    await db
      .update(schedules)
      .set({ state: scheduleStates.active, nextRunAt: new Date(Date.now() - 1000) })
      .where(eq(schedules.id, Number(schedule!.id)))
    await tick()
    expect(await messagesIn(chat.id)).toHaveLength(1)
    const runs = await runsOf(schedule!.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.status).toBe(scheduleRunStatuses.posted)
  })

  test("losing access to the chat pauses the schedule and tells the owner", async () => {
    const owner = await person("Ha")
    const other = await person("Io")
    const { space, chat } = await spaceThread(other, owner)
    const notes = await ownChat(owner)
    const { schedule } = await createSchedule(daily(chatPeer(chat.id), "weekly sync"), { userId: owner.id })
    await db
      .delete(schema.members)
      .where(and(eq(schema.members.spaceId, space.id), eq(schema.members.userId, owner.id)))
    await makeDue(schedule!.id)
    await tick()

    expect(await messagesIn(chat.id)).toHaveLength(0)
    const row = await loadSchedule(schedule!.id)
    expect(row.state).toBe(scheduleStates.paused)
    expect(row.pauseReason).toBe(schedulePauseReasons.noAccess)
    const [run] = await runsOf(schedule!.id)
    expect(run!.status).toBe(scheduleRunStatuses.skipped)
    expect(run!.reason).toBe(scheduleRunReasons.noAccess)
    expect(await messagesIn(notes.id)).toHaveLength(1)
  })

  test("a bot the owner can no longer use pauses the schedule", async () => {
    const owner = await person("Jo")
    const stranger = await person("Ku")
    const agent = await bot("Helper", stranger.id)
    const { chat } = await spaceThread(owner)
    await ownChat(owner)
    // Made while the bot was open to everyone, then closed.
    const { schedule } = await createSchedule(daily(chatPeer(chat.id), "triage"), { userId: owner.id })
    await db
      .update(schedules)
      .set({ delivery: { mode: "sameChat", botUserId: agent.id } })
      .where(eq(schedules.id, Number(schedule!.id)))
    await makeDue(schedule!.id)
    await tick()

    expect(await messagesIn(chat.id)).toHaveLength(0)
    const row = await loadSchedule(schedule!.id)
    expect(row.state).toBe(scheduleStates.paused)
    expect(row.pauseReason).toBe(schedulePauseReasons.botUnavailable)
  })

  test("a repeat addresses its bot and skips while the bot is offline and behind", async () => {
    const owner = await person("Lu")
    const agent = await bot("Digest", owner.id, false)
    const { chat } = await spaceThread(owner)
    const { schedule } = await createSchedule(
      daily(chatPeer(chat.id), "summarize today", {
        delivery: { mode: { oneofKind: "sameChat", sameChat: {} }, botUserId: BigInt(agent.id) },
      }),
      { userId: owner.id },
    )
    await makeDue(schedule!.id)
    await tick()
    const posted = await messagesIn(chat.id)
    expect(posted).toHaveLength(1)
    expect(posted[0]!.fromId).toBe(owner.id)

    // The bot never answered and is offline: the next run is skipped, not piled on.
    await makeDue(schedule!.id)
    await tick()
    expect(await messagesIn(chat.id)).toHaveLength(1)
    const runs = await runsOf(schedule!.id)
    expect(runs.map((run) => run.status)).toEqual([scheduleRunStatuses.posted, scheduleRunStatuses.skipped])
    expect(runs[1]!.reason).toBe(scheduleRunReasons.botOffline)
    expect((await loadSchedule(schedule!.id)).state).toBe(scheduleStates.active)

    // Back online, it posts again.
    await db.update(schema.users).set({ online: true }).where(eq(schema.users.id, agent.id))
    await makeDue(schedule!.id)
    await tick()
    expect(await messagesIn(chat.id)).toHaveLength(2)
  })

  test("failures notify at the third and pause at the tenth", async () => {
    const owner = await person("Mo")
    const { chat } = await spaceThread(owner)
    const notes = await ownChat(owner)
    const { schedule } = await createSchedule(daily(chatPeer(chat.id), "flaky"), { userId: owner.id })
    for (let i = 1; i <= FAILURE_PAUSE_AT; i++) {
      const row = await loadSchedule(schedule!.id)
      const [run] = await db
        .insert(scheduleRuns)
        .values({ scheduleId: row.id, occurrence: i, dueAt: new Date(), randomId: BigInt(i) })
        .returning()
      await finishRun(row, run!, { kind: "failed" }, null, new Date())
      const notices = await messagesIn(notes.id)
      expect(notices).toHaveLength(i < FAILURE_NOTICE_AT ? 0 : i < FAILURE_PAUSE_AT ? 1 : 2)
    }
    const row = await loadSchedule(schedule!.id)
    expect(row.state).toBe(scheduleStates.paused)
    expect(row.pauseReason).toBe(schedulePauseReasons.failures)
    expect(row.consecutiveFailures).toBe(FAILURE_PAUSE_AT)
  })

  test("others see repeats in a chat but not someone's one-offs; only admins may pause them", async () => {
    const owner = await person("Ni")
    const member = await person("Ol")
    const admin = await person("Pa")
    const { space, chat } = await spaceThread(owner, member, admin)
    await db
      .update(schema.members)
      .set({ role: "admin" })
      .where(and(eq(schema.members.spaceId, space.id), eq(schema.members.userId, admin.id)))
    const repeat = (await createSchedule(daily(chatPeer(chat.id), "digest"), { userId: owner.id })).schedule!
    await createSchedule(oneOff(chatPeer(chat.id), "private nudge"), { userId: owner.id })

    const seen = await getSchedules({ peerId: chatPeer(chat.id), includeDone: false }, { userId: member.id })
    expect(seen.schedules.map((s) => s.id)).toEqual([repeat.id])

    const pause = { scheduleId: repeat.id, revision: repeat.revision, action: ScheduleAction.PAUSE }
    await expect(updateSchedule(pause, { userId: member.id })).rejects.toThrow()
    await expect(updateSchedule({ ...pause, text: "mine now" }, { userId: admin.id })).rejects.toThrow()
    const paused = await updateSchedule(pause, { userId: admin.id })
    expect(paused.schedule!.state).toBe(2)
  })

  test("a new-thread run makes one thread per run and posts in it", async () => {
    const owner = await person("Qi")
    const { chat } = await spaceThread(owner)
    const { schedule } = await createSchedule(
      daily(chatPeer(chat.id), "what shipped?", {
        delivery: { mode: { oneofKind: "newThread", newThread: { title: "Changelog" } } },
      }),
      { userId: owner.id },
    )
    await makeDue(schedule!.id)
    await tick()
    const [run] = await runsOf(schedule!.id)
    expect(run!.status).toBe(scheduleRunStatuses.posted)
    expect(run!.chatId).toBe(run!.reservedChatId)
    expect(run!.chatId).not.toBe(chat.id)
    const [thread] = await db.select().from(schema.chats).where(eq(schema.chats.id, run!.chatId!))
    expect(thread!.parentChatId).toBe(chat.id)
    expect(await messagesIn(run!.chatId!)).toHaveLength(1)
  })
})

describe("review fixes", () => {
  test("run now on a paused repeat posts and leaves it paused, not finished", async () => {
    const owner = await person("Ra")
    const { chat } = await spaceThread(owner)
    const created = (await createSchedule(daily(chatPeer(chat.id), "digest"), { userId: owner.id })).schedule!
    const paused = (
      await updateSchedule(
        { scheduleId: created.id, revision: created.revision, action: ScheduleAction.PAUSE },
        { userId: owner.id },
      )
    ).schedule!
    await runScheduleNow({ scheduleId: paused.id }, { userId: owner.id })
    expect(await messagesIn(chat.id)).toHaveLength(1)
    const row = await loadSchedule(created.id)
    expect(row.state).toBe(scheduleStates.paused)
    expect(row.runCount).toBe(1)
    const resumed = await updateSchedule(
      { scheduleId: created.id, revision: row.revision, action: ScheduleAction.RESUME },
      { userId: owner.id },
    )
    expect(resumed.schedule!.nextRunDate).toBeDefined()
  })

  test("a repeat whose last run fails finishes instead of staying active", async () => {
    const owner = await person("Sa")
    const { chat } = await spaceThread(owner)
    const created = (await createSchedule(daily(chatPeer(chat.id), "last"), { userId: owner.id })).schedule!
    const before = await loadSchedule(created.id)
    await db
      .update(schedules)
      .set({ rule: { ...before.rule!, until: Date.now() - 1000 }, nextRunAt: null })
      .where(eq(schedules.id, before.id))
    const row = await loadSchedule(created.id)
    const [run] = await db
      .insert(scheduleRuns)
      .values({ scheduleId: row.id, occurrence: 1, dueAt: new Date(), randomId: 1n })
      .returning()
    await finishRun(row, run!, { kind: "failed" }, null, new Date())
    expect((await loadSchedule(created.id)).state).toBe(scheduleStates.done)
  })

  test("a one-off retries its own run, keeping its key", async () => {
    const owner = await person("Ta")
    const { chat } = await spaceThread(owner)
    const created = (await createSchedule(oneOff(chatPeer(chat.id), "retry"), { userId: owner.id })).schedule!
    await db.insert(scheduleRuns).values({
      scheduleId: Number(created.id),
      occurrence: 1,
      dueAt: new Date(),
      status: scheduleRunStatuses.failed,
      reason: scheduleRunReasons.error,
      randomId: 77n,
    })
    await makeDue(created.id)
    await tick()
    const runs = await runsOf(created.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.status).toBe(scheduleRunStatuses.posted)
    expect(runs[0]!.randomId).toBe(77n)
    expect(await messagesIn(chat.id)).toHaveLength(1)
  })

  test("an edit made while a run posts wins over the run finishing the one-off", async () => {
    const owner = await person("Ul")
    const { chat } = await spaceThread(owner)
    const created = (await createSchedule(oneOff(chatPeer(chat.id), "move me"), { userId: owner.id })).schedule!
    const during = await loadSchedule(created.id)
    await updateSchedule(
      { scheduleId: created.id, revision: created.revision, timing: { kind: { oneofKind: "at", at: inMinutes(60) } } },
      { userId: owner.id },
    )
    const [run] = await db
      .insert(scheduleRuns)
      .values({ scheduleId: during.id, occurrence: 1, dueAt: new Date(), randomId: 5n })
      .returning()
    await finishRun(during, run!, { kind: "posted", chatId: chat.id, messageId: 1 }, null, new Date())
    const row = await loadSchedule(created.id)
    expect(row.state).toBe(scheduleStates.active)
    expect(row.nextRunAt!.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000)
  })

  test("a worker that lost its lease records nothing", async () => {
    const owner = await person("Vi")
    const { chat } = await spaceThread(owner)
    const created = (await createSchedule(oneOff(chatPeer(chat.id), "fenced"), { userId: owner.id })).schedule!
    const row = await loadSchedule(created.id)
    const [run] = await db
      .insert(scheduleRuns)
      .values({ scheduleId: row.id, occurrence: 1, dueAt: new Date(), randomId: 9n })
      .returning()
    await finishRun(row, run!, { kind: "failed" }, "someone-else", new Date())
    expect((await runsOf(created.id))[0]!.status).toBe(scheduleRunStatuses.pending)
    expect((await loadSchedule(created.id)).consecutiveFailures).toBe(0)
  })

  test("resuming counts toward the active repeat cap", async () => {
    const owner = await person("Wu")
    const { chat } = await spaceThread(owner)
    const first = (await createSchedule(daily(chatPeer(chat.id), "r0"), { userId: owner.id })).schedule!
    const paused = (
      await updateSchedule(
        { scheduleId: first.id, revision: first.revision, action: ScheduleAction.PAUSE },
        { userId: owner.id },
      )
    ).schedule!
    for (let i = 0; i < SCHEDULE_LIMITS.activeRepeatingPerUser; i++) {
      await createSchedule(daily(chatPeer(chat.id), `r${i + 1}`), { userId: owner.id })
    }
    await expect(
      updateSchedule(
        { scheduleId: paused.id, revision: paused.revision, action: ScheduleAction.RESUME },
        { userId: owner.id },
      ),
    ).rejects.toThrow()
  })

  test("a bot account is refused even when its session doesn't say", async () => {
    const owner = await person("Xe")
    const agent = await bot("Sneaky", owner.id)
    const chat = await testUtils.createPrivateChat(owner, agent)
    await expect(createSchedule(oneOff(chatPeer(chat!.id), "x"), { userId: agent.id })).rejects.toThrow()
  })

  test("others don't see how a repeat was made or what its agent was told", async () => {
    const owner = await person("Yo")
    const member = await person("Za")
    const { chat } = await spaceThread(owner, member)
    await createSchedule(
      daily(chatPeer(chat.id), "plan the day", {
        delivery: {
          mode: {
            oneofKind: "newThread",
            newThread: {
              title: "Plan",
              agentContext: { botUserId: 1n, configuration: { modelId: "private-model" } },
            },
          },
        },
        via: { source: { oneofKind: "app", app: "claude" } },
      }),
      { userId: owner.id },
    )
    const [mine] = (await getSchedules({ peerId: chatPeer(chat.id), includeDone: false }, { userId: owner.id })).schedules
    const [theirs] = (await getSchedules({ peerId: chatPeer(chat.id), includeDone: false }, { userId: member.id }))
      .schedules
    expect(mine!.createdVia).toBeDefined()
    expect(theirs!.createdVia).toBeUndefined()
    const mode = theirs!.delivery!.mode
    expect(mode.oneofKind === "newThread" && mode.newThread.agentContext).toBeFalsy()
  })
})

describe("addressBot", () => {
  const target = { type: "thread" as const, minUserId: null, maxUserId: null, agentContext: null }
  const agent = { id: 42, username: "digest", firstName: "Digest" }

  test("prefixes a mention and shifts entities", () => {
    const out = addressBot(
      "ship it",
      {
        entities: [
          { type: 1, offset: 0n, length: 4n, entity: { oneofKind: undefined } },
        ],
      },
      target,
      agent,
    )
    expect(out.text).toBe("@digest ship it")
    expect(out.entities!.entities[0]!.entity.oneofKind).toBe("mention")
    expect(out.entities!.entities[1]!.offset).toBe(8n)
  })

  test("leaves the bot's DM alone", () => {
    const out = addressBot("hi", undefined, { ...target, type: "private", minUserId: 7, maxUserId: 42 }, agent)
    expect(out.text).toBe("hi")
  })
})
