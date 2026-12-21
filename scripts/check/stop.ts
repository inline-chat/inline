// Stopping what `bun run check` runs. A build is a shell that starts compilers and test
// runners; a signal to the shell alone leaves those running. So a stop goes to the command
// and to everything it started, and the caller exits (freeing the heavy lock) only once all
// of them are gone.
import { isAlive } from "./lock"

/** `pids` and every process under them, deepest first. */
export function processTree(pids: number[]): number[] {
  const children = new Map<number, number[]>()
  for (const line of Bun.spawnSync(["ps", "-axo", "pid=,ppid="]).stdout.toString().split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number)
    if (child && parent) children.set(parent, [...(children.get(parent) ?? []), child])
  }
  const walk = (id: number): number[] => [...(children.get(id) ?? []).flatMap(walk), id]
  return [...new Set(pids.flatMap(walk))]
}

export function signalAll(pids: number[], signal: NodeJS.Signals) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
    } catch {}
  }
}

/**
 * Resolves once none of `pids` is running. It does not give up: a stop waits for the build.
 *
 * A build keeps starting compilers until the signal reaches it, so one look at the process
 * list misses some. While it waits, this looks again for processes the listed ones started
 * since, adds them to `pids` and sends them `signal` too.
 *
 * What it cannot find is a process whose parent was gone before the next look: nothing ties
 * it to the build any more. That is a compiler the build started in the instant before the
 * signal ended the build. It finishes the one job it has and exits, since nothing is left
 * to give it another.
 *
 * A process group would not find it either. `swift build` starts every compiler in a group
 * of its own, so a signal to the build's group reaches none of them. And a build moved into
 * its own group or session would outlive a kill of the group `bun run check` was started in.
 */
export async function allGone(pids: number[], signal: NodeJS.Signals, pollMs = 100) {
  for (;;) {
    const late = processTree(pids).filter((pid) => !pids.includes(pid))
    pids.push(...late)
    signalAll(late, signal)
    if (!pids.some(isAlive)) return
    await Bun.sleep(pollMs)
  }
}
