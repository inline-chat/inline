// The heavy-build lock of `bun run check`, with a queue so turns go in arrival order.
//
// - The lock is the directory `heavy.lock`; its owner.json names the process holding it.
//   It is free again once that process is gone.
// - A process is named by its pid and the time it started. The pid alone is not enough: after
//   a waiter is killed, another program can get its pid, and a ticket that only names the pid
//   would hold up the line for as long as that program runs. Only a known, different start
//   says so: when `ps` can't tell (it fails on a Mac out of memory), a live pid still counts.
// - Waiters line up as ticket files in `queue/`, named by the time they joined. Only the
//   oldest ticket whose process is alive may take the lock, so a waiter that polls more
//   often can't pass one that came first. Tickets of dead processes are deleted.
// - Scripts that only `mkdir heavy.lock` still work, but skip the line; they should use
//   `bun run check --lock -- <command>` instead.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

export interface Owner {
  pid: number
  worktree?: string
  /** Checks being built, e.g. `package:InlineKit`. */
  ids?: string[]
  hashes?: Record<string, string>
  /** The command a `--lock` run holds the lock for. */
  command?: string
  startedAt?: string
  /** When the process `pid` started, as `ps` prints it. Recorded when it joins or locks. */
  procStart?: string
}

export type Attempt = { acquired: true } | { acquired: false; ahead: number; holder?: Owner }

/** A lock without owner.json is younger than this only while its owner is still writing it. */
export const ownerlessGraceMs = 10_000

export function isAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * When each running process started, by pid. All of them in one look: asking `ps` for a list of
 * pids fails as a whole on one bad pid. Empty when `ps` can't start or fails: one that was
 * stopped halfway can end in half a line, which would read as a different start.
 */
export function processStarts(ps = ["ps", "-axo", "pid=,lstart="]) {
  const starts = new Map<number, string>()
  let out: string
  try {
    const run = Bun.spawnSync(ps, { env: { ...process.env, LC_ALL: "C" } })
    if (!run.success) return starts
    out = run.stdout.toString()
  } catch {
    return starts
  }
  for (const line of out.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/)
    if (match) starts.set(Number(match[1]), match[2].trim())
  }
  return starts
}

export function heavyLock(state: string, alive: (pid: number) => boolean = isAlive, starts: () => Map<number, string> = processStarts) {
  const lockDir = path.join(state, "heavy.lock")
  const ownerFile = path.join(lockDir, "owner.json")
  const queueDir = path.join(state, "queue")
  const ticketPid = (name: string) => Number(name.slice(name.indexOf("-") + 1, -".json".length))
  /** Adds when the owner's process started, so it can be told from a later one with its pid. */
  const stamped = (owner: Owner): Owner => ({ ...owner, procStart: owner.procStart ?? starts().get(owner.pid) })
  /** Whether the process that wrote `owner` still runs. Without a recorded or a current start, the pid decides. */
  const running = (owner: Owner, started = starts()) => {
    if (!alive(owner.pid)) return false
    const start = started.get(owner.pid)
    return !owner.procStart || !start || start === owner.procStart
  }

  /** The live holder of the lock; undefined when it is free or its holder died. */
  function holder(): Owner | undefined {
    if (!existsSync(lockDir)) return undefined
    let owner: Owner | undefined
    try {
      owner = JSON.parse(readFileSync(ownerFile, "utf8"))
    } catch {}
    if (owner) return running(owner) ? owner : undefined
    try {
      // Between its mkdir and its owner.json a new holder has no name yet.
      return Date.now() - statSync(lockDir).mtimeMs < ownerlessGraceMs ? { pid: 0 } : undefined
    } catch {
      return undefined
    }
  }

  /** Takes the lock when it is free (or its holder died); otherwise returns the holder. */
  function tryLock(owner: Owner): Owner | undefined {
    mkdirSync(state, { recursive: true })
    try {
      mkdirSync(lockDir)
    } catch {
      const current = holder()
      if (current) return current
      rmSync(lockDir, { recursive: true, force: true })
      return tryLock(owner)
    }
    writeFileSync(ownerFile, JSON.stringify({ ...stamped(owner), startedAt: new Date().toISOString() }))
    return undefined
  }

  /** Frees the lock if `pid` holds it, never someone else's. */
  function release(pid: number) {
    try {
      if (JSON.parse(readFileSync(ownerFile, "utf8")).pid !== pid) return
    } catch {
      return
    }
    rmSync(lockDir, { recursive: true, force: true })
  }

  /** Live tickets, oldest first; deletes the tickets of processes that are gone. */
  function line() {
    if (!existsSync(queueDir)) return []
    const names = readdirSync(queueDir).filter((name) => name.endsWith(".json")).sort()
    const started = starts()
    const live: string[] = []
    for (const name of names) {
      let ticket: Owner = { pid: ticketPid(name) }
      try {
        ticket = { ...JSON.parse(readFileSync(path.join(queueDir, name), "utf8")), pid: ticketPid(name) }
      } catch {}
      if (running(ticket, started)) live.push(name)
      else rmSync(path.join(queueDir, name), { force: true })
    }
    return live
  }

  /** Gets in line. The ticket's name is its place: join time, then pid. */
  function join(owner: Owner) {
    mkdirSync(queueDir, { recursive: true })
    const ticket = `${String(Date.now()).padStart(15, "0")}-${owner.pid}.json`
    writeFileSync(path.join(queueDir, ticket), JSON.stringify({ ...stamped(owner), joinedAt: new Date().toISOString() }))
    return ticket
  }

  const leave = (ticket: string) => rmSync(path.join(queueDir, ticket), { force: true })

  /** One look: takes the lock if this ticket is first in line and the lock is free. */
  function attempt(ticket: string, owner: Owner): Attempt {
    const file = path.join(queueDir, ticket)
    // Someone deleted it: put it back under the same name, so it keeps its place.
    if (!existsSync(file)) {
      mkdirSync(queueDir, { recursive: true })
      writeFileSync(file, JSON.stringify(stamped(owner)))
    }
    const ahead = line().indexOf(ticket)
    if (ahead > 0) return { acquired: false, ahead, holder: holder() }
    const current = tryLock(owner)
    if (current) return { acquired: false, ahead: 0, holder: current }
    leave(ticket)
    return { acquired: true }
  }

  /** Waits for this ticket's turn and takes the lock; calls `onWait` whenever the wait changes. */
  async function waitTurn(ticket: string, owner: Owner, onWait: (wait: Extract<Attempt, { acquired: false }>) => void = () => {}, pollMs = 1000) {
    let last = ""
    for (;;) {
      const result = attempt(ticket, owner)
      if (result.acquired) return
      const key = `${result.ahead} ${result.holder?.pid} ${result.holder?.startedAt}`
      if (key !== last) onWait(result)
      last = key
      await Bun.sleep(pollMs)
    }
  }

  return { lockDir, queueDir, holder, tryLock, release, line, join, leave, attempt, waitTurn }
}

/** One line for a waiter: its place and what holds the lock. */
export function describeWait(wait: { ahead: number; holder?: Owner }) {
  const place = wait.ahead === 0 ? "next in line" : `${wait.ahead} ahead in line`
  const holder = wait.holder
  if (!holder) return `… waiting, ${place}`
  const what = holder.command ?? holder.ids?.join(", ") ?? "a lock without owner.json"
  return `… waiting, ${place}: ${what}${holder.worktree ? ` running for ${holder.worktree}` : ""}${holder.startedAt ? ` since ${holder.startedAt}` : ""}`
}
