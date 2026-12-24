import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describeWait, heavyLock, isAlive, ownerlessGraceMs, processStarts } from "./lock"

// Waiters are real processes (`sleep`), so liveness is checked exactly as in a real run.
const processes: Bun.Subprocess[] = []
const dirs: string[] = []
const waiter = () => {
  const proc = Bun.spawn(["sleep", "60"])
  processes.push(proc)
  return proc
}
const die = async (proc: Bun.Subprocess) => {
  proc.kill("SIGKILL")
  await proc.exited
}
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "inline-check-lock-"))
  dirs.push(dir)
  return dir
}
const until = async (condition: () => boolean, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await Bun.sleep(20)
  }
}
afterEach(() => {
  for (const proc of processes.splice(0)) proc.kill("SIGKILL")
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Joins one waiter per process, a few ms apart so their places are distinct. */
async function line(lock: ReturnType<typeof heavyLock>, procs: Bun.Subprocess[]) {
  const tickets: string[] = []
  for (const proc of procs) {
    tickets.push(lock.join({ pid: proc.pid }))
    await Bun.sleep(2)
  }
  return tickets
}

describe("bun run check heavy lock", () => {
  it("gives turns in arrival order, even to a waiter that looks less often", async () => {
    const lock = heavyLock(tempDir())
    const [a, b, c] = [waiter(), waiter(), waiter()]
    const [ta, tb, tc] = await line(lock, [a, b, c])

    expect(lock.attempt(tc, { pid: c.pid })).toEqual({ acquired: false, ahead: 2, holder: undefined })
    expect(lock.attempt(tb, { pid: b.pid })).toEqual({ acquired: false, ahead: 1, holder: undefined })
    expect(lock.attempt(ta, { pid: a.pid })).toEqual({ acquired: true })
    expect(lock.attempt(tc, { pid: c.pid })).toMatchObject({ acquired: false, ahead: 1, holder: { pid: a.pid } })
    expect(lock.attempt(tb, { pid: b.pid })).toMatchObject({ acquired: false, ahead: 0, holder: { pid: a.pid } })

    // The lock is free, but it is b's turn: c, looking first, must not take it.
    lock.release(a.pid)
    expect(lock.attempt(tc, { pid: c.pid })).toMatchObject({ acquired: false, ahead: 1 })
    expect(lock.attempt(tb, { pid: b.pid })).toEqual({ acquired: true })
    lock.release(b.pid)
    expect(lock.attempt(tc, { pid: c.pid })).toEqual({ acquired: true })
    expect(lock.line()).toEqual([])
  })

  it("serves waiters one at a time in order when a later one polls much faster", async () => {
    const lock = heavyLock(tempDir())
    const first = waiter()
    lock.tryLock({ pid: first.pid })
    const procs = [waiter(), waiter(), waiter()]
    const tickets = await line(lock, procs)
    const order: number[] = []
    let inside = 0
    let most = 0
    const run = async (index: number, pollMs: number) => {
      await lock.waitTurn(tickets[index], { pid: procs[index].pid }, undefined, pollMs)
      most = Math.max(most, ++inside)
      order.push(index)
      await Bun.sleep(30)
      inside--
      lock.release(procs[index].pid)
    }
    const all = Promise.all([run(0, 40), run(1, 25), run(2, 1)])
    await Bun.sleep(50)
    lock.release(first.pid)
    await all
    expect(order).toEqual([0, 1, 2])
    expect(most).toBe(1)
  })

  it("skips and deletes the tickets of waiters that died", async () => {
    const lock = heavyLock(tempDir())
    const [a, b] = [waiter(), waiter()]
    const [ta, tb] = await line(lock, [a, b])
    expect(lock.attempt(tb, { pid: b.pid })).toMatchObject({ acquired: false, ahead: 1 })
    await die(a)
    expect(isAlive(a.pid)).toBe(false)
    expect(lock.attempt(tb, { pid: b.pid })).toEqual({ acquired: true })
    expect(readdirSync(lock.queueDir)).not.toContain(ta)
  })

  it("frees the lock when its holder dies", async () => {
    const lock = heavyLock(tempDir())
    const [a, b] = [waiter(), waiter()]
    const [ta, tb] = await line(lock, [a, b])
    expect(lock.attempt(ta, { pid: a.pid })).toEqual({ acquired: true })
    expect(lock.attempt(tb, { pid: b.pid })).toMatchObject({ acquired: false, ahead: 0, holder: { pid: a.pid } })
    await die(a)
    expect(lock.attempt(tb, { pid: b.pid })).toEqual({ acquired: true })
    expect(JSON.parse(readFileSync(path.join(lock.lockDir, "owner.json"), "utf8")).pid).toBe(b.pid)
  })

  it("waits for a lock still being written, and takes an old one nobody named", () => {
    const lock = heavyLock(tempDir())
    const b = waiter()
    mkdirSync(lock.lockDir, { recursive: true })
    expect(lock.tryLock({ pid: b.pid })).toEqual({ pid: 0 })
    const old = (Date.now() - ownerlessGraceMs - 1000) / 1000
    utimesSync(lock.lockDir, old, old)
    expect(lock.tryLock({ pid: b.pid })).toBeUndefined()
  })

  it("frees only its own lock", () => {
    const lock = heavyLock(tempDir())
    const [a, b] = [waiter(), waiter()]
    expect(lock.tryLock({ pid: a.pid })).toBeUndefined()
    lock.release(b.pid)
    expect(existsSync(lock.lockDir)).toBe(true)
    lock.release(a.pid)
    expect(existsSync(lock.lockDir)).toBe(false)
  })

  it("puts a deleted ticket back in its old place", async () => {
    const lock = heavyLock(tempDir())
    const [holder, a, b] = [waiter(), waiter(), waiter()]
    lock.tryLock({ pid: holder.pid })
    const [ta, tb] = await line(lock, [a, b])
    rmSync(path.join(lock.queueDir, ta))
    expect(lock.attempt(ta, { pid: a.pid })).toMatchObject({ acquired: false, ahead: 0 })
    expect(lock.attempt(tb, { pid: b.pid })).toMatchObject({ acquired: false, ahead: 1 })
    expect(lock.line()).toEqual([ta, tb])
  })

  it("drops a ticket and a lock whose pid now belongs to another process", async () => {
    const lock = heavyLock(tempDir())
    const [reused, next] = [waiter(), waiter()]
    // A waiter and a holder were killed and their pid went to a process that started at
    // another time: here the same live process, with the recorded start changed.
    const rewrite = (file: string) => {
      const owner = JSON.parse(readFileSync(file, "utf8"))
      expect(owner.procStart).toBeString()
      writeFileSync(file, JSON.stringify({ ...owner, procStart: "Thu Jan  1 00:00:00 1970" }))
    }
    const stale = lock.join({ pid: reused.pid })
    await Bun.sleep(2)
    const ticket = lock.join({ pid: next.pid })
    expect(lock.line()).toEqual([stale, ticket])
    rewrite(path.join(lock.queueDir, stale))
    expect(lock.line()).toEqual([ticket])

    expect(lock.tryLock({ pid: reused.pid })).toBeUndefined()
    expect(lock.holder()).toMatchObject({ pid: reused.pid })
    rewrite(path.join(lock.lockDir, "owner.json"))
    expect(lock.holder()).toBeUndefined()
    expect(lock.attempt(ticket, { pid: next.pid })).toEqual({ acquired: true })
  })

  it("keeps a ticket and a lock written without a start time while their pid runs", async () => {
    const lock = heavyLock(tempDir())
    const [old, holder] = [waiter(), waiter()]
    mkdirSync(lock.queueDir, { recursive: true })
    const ticket = `${String(Date.now()).padStart(15, "0")}-${old.pid}.json`
    writeFileSync(path.join(lock.queueDir, ticket), JSON.stringify({ pid: old.pid }))
    expect(lock.line()).toEqual([ticket])
    mkdirSync(lock.lockDir)
    writeFileSync(path.join(lock.lockDir, "owner.json"), JSON.stringify({ pid: holder.pid }))
    expect(lock.holder()).toEqual({ pid: holder.pid })
    await die(old)
    expect(lock.line()).toEqual([])
  })

  it("keeps a running holder and its line when ps shows no start times", async () => {
    const state = tempDir()
    const lock = heavyLock(state)
    const [holder, a, b] = [waiter(), waiter(), waiter()]
    lock.tryLock({ pid: holder.pid })
    const [ta, tb] = await line(lock, [a, b])

    // What a Mac out of memory gives: every process still runs, but `ps` lists none of them.
    const blind = heavyLock(state, isAlive, () => new Map())
    expect(blind.holder()).toMatchObject({ pid: holder.pid })
    expect(blind.attempt(ta, { pid: a.pid })).toMatchObject({ acquired: false, ahead: 0, holder: { pid: holder.pid } })
    expect(blind.attempt(tb, { pid: b.pid })).toMatchObject({ acquired: false, ahead: 1 })
    expect(blind.line()).toEqual([ta, tb])

    // A process that is really gone gives up its lock and its place all the same.
    await die(holder)
    await die(a)
    expect(blind.holder()).toBeUndefined()
    expect(blind.attempt(tb, { pid: b.pid })).toEqual({ acquired: true })
    expect(readdirSync(lock.queueDir)).toEqual([])
    expect(lock.holder()).toMatchObject({ pid: b.pid })
  })

  it("takes no start times from a ps that fails", () => {
    const own = `${process.pid} Thu Jan  1 00:00:00 1970`
    expect(processStarts().get(process.pid)).toBeString()
    expect(processStarts(["sh", "-c", `echo "${own}"`]).get(process.pid)).toBe("Thu Jan  1 00:00:00 1970")
    // Stopped halfway, so its last line may be cut short.
    expect(processStarts(["sh", "-c", `echo "${own}"; exit 1`]).size).toBe(0)
    expect(processStarts(["sh", "-c", `echo "${own}"; kill -9 $$`]).size).toBe(0)
    // Never started.
    expect(processStarts([path.join(tempDir(), "no-ps")]).size).toBe(0)
  })

  it("says where a waiter stands and what holds the lock", () => {
    expect(describeWait({ ahead: 2 })).toBe("… waiting, 2 ahead in line")
    expect(describeWait({ ahead: 0, holder: { pid: 1, ids: ["app:ios"], worktree: "/w", startedAt: "t" } })).toBe("… waiting, next in line: app:ios running for /w since t")
    expect(describeWait({ ahead: 0, holder: { pid: 0 } })).toBe("… waiting, next in line: a lock without owner.json")
  })
})

describe("bun run check --lock", () => {
  const script = path.join(import.meta.dir, "index.ts")
  // A throwaway repo and HOME, so the real lock, queue and .running are never touched.
  const sandbox = () => {
    const home = tempDir()
    const repo = tempDir()
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo })
    const state = path.join(home, ".cache", "inline-check")
    const spawn = (...command: string[]) =>
      Bun.spawn(["bun", script, "--lock", "--", ...command], { cwd: repo, env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" })
    const out = path.join(repo, "out")
    const read = () => (existsSync(out) ? readFileSync(out, "utf8") : "")
    return { state, repo, spawn, out, read, lock: heavyLock(state) }
  }

  it("runs commands one after another in arrival order and passes the exit code on", async () => {
    const box = sandbox()
    const first = box.spawn("sh", "-c", `echo first >> ${box.out}; sleep 1; echo first-done >> ${box.out}`)
    await until(() => box.read().includes("first"))
    const second = box.spawn("sh", "-c", `echo second >> ${box.out}; exit 3`)
    expect(await second.exited).toBe(3)
    expect(await first.exited).toBe(0)
    expect(box.read()).toBe("first\nfirst-done\nsecond\n")
    expect(await new Response(second.stderr).text()).toContain("… waiting, next in line: sh -c echo first")
    expect(existsSync(box.lock.lockDir)).toBe(false)
    expect(readFileSync(path.join(box.repo, ".running"), "utf8").trim()).toBe("")
  }, 20_000)

  it("on a signal, leaves the line or stops its command, and frees the lock", async () => {
    const box = sandbox()
    const holder = box.spawn("sh", "-c", `echo $$ >> ${box.out}; exec sleep 30`)
    await until(() => box.read() !== "")
    const commandPid = Number(box.read().trim())
    const waiting = box.spawn("true")
    await until(() => box.lock.line().length === 1)

    waiting.kill("SIGTERM")
    expect(await waiting.exited).toBe(143)
    expect(box.lock.line()).toEqual([])

    holder.kill("SIGTERM")
    expect(await holder.exited).toBe(143)
    expect(isAlive(commandPid)).toBe(false)
    expect(existsSync(box.lock.lockDir)).toBe(false)
  }, 20_000)

  it("on a signal, also stops what its command started before it frees the lock", async () => {
    const box = sandbox()
    // Like a build: a shell that starts the real work and waits for it. A signal to the
    // shell alone would leave the sleep running with the lock already free.
    const holder = box.spawn("sh", "-c", `sleep 30 & echo $! >> ${box.out}; wait`)
    await until(() => box.read() !== "")
    const startedPid = Number(box.read().trim())
    expect(isAlive(startedPid)).toBe(true)

    holder.kill("SIGTERM")
    await holder.exited
    expect(isAlive(startedPid)).toBe(false)
    expect(existsSync(box.lock.lockDir)).toBe(false)
  }, 20_000)
})
