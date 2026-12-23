import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { DeliverySteps } from "./steps"

const message = { chatId: 1, messageId: 1 }

/** Changes people's rows as a transaction does: all of them, or none when one is locked. */
function changingRows(locked: ReadonlySet<number>) {
  const attempts: { userIds: number[]; isRepeat: boolean }[] = []
  const changed: number[] = []
  const work = async (userIds: number[], isRepeat: boolean) => {
    attempts.push({ userIds, isRepeat })
    if (userIds.some((userId) => locked.has(userId))) throw new Error("lock timeout")
    changed.push(...userIds)
  }
  return { attempts, changed, work }
}

describe("a change to several people's rows", () => {
  afterEach(() => {
    setSystemTime()
  })

  test("is one attempt when nobody's row is locked", async () => {
    const rows = changingRows(new Set())
    await new DeliverySteps(message, [0, 0]).retryForEach("open the chat", [1, 2, 3], rows.work)
    expect(rows.attempts).toEqual([{ userIds: [1, 2, 3], isRepeat: false }])
  })

  test("reaches everyone but the person whose row stays locked", async () => {
    const rows = changingRows(new Set([2]))
    await new DeliverySteps(message, [0, 0]).retryForEach("open the chat", [1, 2, 3, 4, 5, 6], rows.work)

    expect(rows.changed.toSorted()).toEqual([1, 3, 4, 5, 6])
    // Together, then each alone, then only the one still locked.
    expect(rows.attempts.map(({ userIds }) => userIds)).toEqual([[1, 2, 3, 4, 5, 6], [1], [2], [3], [4], [5], [6], [2]])
  })

  test("tries a person alone once an earlier step found them locked", async () => {
    const steps = new DeliverySteps(message, [0, 0])
    const locked = new Set([2])
    await steps.retryForEach("open the chat", [1, 2, 3], changingRows(locked).work)

    const later = changingRows(locked)
    await steps.retryForEach("unarchive the chat", [1, 2, 3], later.work)
    expect(later.attempts[0]).toEqual({ userIds: [1, 3], isRepeat: false })
    expect(later.changed).toEqual([1, 3])

    locked.clear()
    const freed = changingRows(locked)
    await steps.retryForEach("show the chat", [1, 2, 3], freed.work)
    expect(freed.attempts).toEqual([{ userIds: [1, 3], isRepeat: false }, { userIds: [2], isRepeat: true }])
    const together = changingRows(locked)
    await steps.retryForEach("show the chat", [1, 2, 3], together.work)
    expect(together.attempts).toEqual([{ userIds: [1, 2, 3], isRepeat: false }])
  })

  test("still reaches the others in a later step when the locked person used up the time", async () => {
    const steps = new DeliverySteps(message, [0, 0])
    const locked = new Set([2])
    await steps.retryForEach("follow the thread", [1, 2], changingRows(locked).work)
    setSystemTime(Date.now() + 16_000)

    const later = changingRows(locked)
    await steps.retryForEach("open the chat", [1, 2, 3], later.work)
    expect(later.attempts).toEqual([{ userIds: [1, 3], isRepeat: false }])
    expect(later.changed).toEqual([1, 3])
  })
})
