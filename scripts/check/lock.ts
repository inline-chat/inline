// The heavy-build lock of `bun run check`, with a queue so turns go in arrival order.
//
// - The lock is the directory `heavy.lock`; its owner.json names the process holding it.
//   It is free again once that process is gone.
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

export function heavyLock(state: string, alive: (pid: number) => boolean = isAlive) {
  const lockDir = path.join(state, "heavy.lock")
  const ownerFile = path.join(lockDir, "owner.json")
  const queueDir = path.join(state, "queue")
  const ticketPid = (name: string) => Number(name.slice(name.indexOf("-") + 1, -".json".length))

  /** The live holder of the lock; undefined when it is free or its holder died. */
  function holder(): Owner | undefined {
    if (!existsSync(lockDir)) return undefined
    let owner: Owner | undefined
    try {
      owner = JSON.parse(readFileSync(ownerFile, "utf8"))
    } catch {}
    if (owner) return alive(owner.pid) ? owner : undefined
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
    writeFileSync(ownerFile, JSON.stringify({ ...owner, startedAt: new Date().toISOString() }))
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

  /** Live tickets, oldest first; deletes the tickets of dead processes. */
  function line() {
    if (!existsSync(queueDir)) return []
    const live: string[] = []
    for (const name of readdirSync(queueDir).filter((name) => name.endsWith(".json")).sort()) {
      if (alive(ticketPid(name))) live.push(name)
      else rmSync(path.join(queueDir, name), { force: true })
    }
    return live
  }

  /** Gets in line. The ticket's name is its place: join time, then pid. */
  function join(owner: Owner) {
    mkdirSync(queueDir, { recursive: true })
    const ticket = `${String(Date.now()).padStart(15, "0")}-${owner.pid}.json`
    writeFileSync(path.join(queueDir, ticket), JSON.stringify({ ...owner, joinedAt: new Date().toISOString() }))
    return ticket
  }

  const leave = (ticket: string) => rmSync(path.join(queueDir, ticket), { force: true })

  /** One look: takes the lock if this ticket is first in line and the lock is free. */
  function attempt(ticket: string, owner: Owner): Attempt {
    const file = path.join(queueDir, ticket)
    // Someone deleted it: put it back under the same name, so it keeps its place.
    if (!existsSync(file)) {
      mkdirSync(queueDir, { recursive: true })
      writeFileSync(file, JSON.stringify(owner))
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
