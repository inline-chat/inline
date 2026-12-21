import { afterEach, expect, it } from "bun:test"
import { isAlive } from "./lock"
import { allGone, processTree, signalAll } from "./stop"

const processes: Bun.Subprocess[] = []
const started: number[] = []
afterEach(() => {
  for (const proc of processes.splice(0)) proc.kill("SIGKILL")
  signalAll(started.splice(0), "SIGKILL")
})
const until = async (condition: () => boolean, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await Bun.sleep(20)
  }
}
// Like a build: a shell that starts two workers and waits for them.
const shellWithWorkers = async () => {
  const proc = Bun.spawn(["sh", "-c", "sleep 60 & sleep 60 & wait"])
  processes.push(proc)
  await until(() => processTree(proc.pid).length === 3)
  const tree = processTree(proc.pid)
  started.push(...tree)
  return { proc, tree }
}

it("lists a command after everything it started", async () => {
  const { proc, tree } = await shellWithWorkers()
  expect(tree.at(-1)).toBe(proc.pid)
  expect(tree.every(isAlive)).toBe(true)
})

it("a signal to the command alone leaves what it started running", async () => {
  const { proc, tree } = await shellWithWorkers()
  proc.kill("SIGTERM")
  await proc.exited
  expect(tree.slice(0, -1).every(isAlive)).toBe(true)
})

it("a signal to the whole list ends all of it", async () => {
  const { tree } = await shellWithWorkers()
  signalAll(tree, "SIGTERM")
  await allGone(tree)
  expect(tree.some(isAlive)).toBe(false)
})
