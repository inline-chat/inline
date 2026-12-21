// Stopping what `bun run check` runs. A build is a shell that starts compilers and test
// runners; a signal to the shell alone leaves those running. So a stop goes to the command
// and to everything it started, and the caller exits (freeing the heavy lock) only once all
// of them are gone.
import { isAlive } from "./lock"

/** `pid` and every process under it, deepest first. */
export function processTree(pid: number): number[] {
  const children = new Map<number, number[]>()
  for (const line of Bun.spawnSync(["ps", "-axo", "pid=,ppid="]).stdout.toString().split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number)
    if (child && parent) children.set(parent, [...(children.get(parent) ?? []), child])
  }
  const walk = (id: number): number[] => [...(children.get(id) ?? []).flatMap(walk), id]
  return walk(pid)
}

export function signalAll(pids: number[], signal: NodeJS.Signals) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
    } catch {}
  }
}

/** Resolves once none of `pids` is running. It does not give up: a stop waits for the build. */
export async function allGone(pids: number[], pollMs = 100) {
  while (pids.some(isAlive)) await Bun.sleep(pollMs)
}
