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
  await until(() => processTree([proc.pid]).length === 3)
  const tree = processTree([proc.pid])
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
  await allGone(tree, "SIGTERM")
  expect(tree.some(isAlive)).toBe(false)
})

it("while it waits, also stops what a listed process started after the list was made", async () => {
  // Like a build in the middle of a step: the shell notes the signal and goes on to start a
  // worker. The list holds only the shell, so the wait has to find the worker and stop it.
  const proc = Bun.spawn(["sh", "-c", "trap ':' TERM; sleep 0.3; sleep 60 & wait"])
  processes.push(proc)
  await until(() => processTree([proc.pid]).length === 2)
  const list = [proc.pid]
  signalAll(list, "SIGTERM")
  await allGone(list, "SIGTERM")
  started.push(...list)
  // The shell, its first sleep, and the worker it started after the signal.
  expect(list.length).toBe(3)
  expect(list.some(isAlive)).toBe(false)
})
