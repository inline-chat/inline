import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { CoreError, SharedCore, type Output, type Start, type Step } from "./core"

const root = join(import.meta.dir, "../../../..")
const module = join(root, "target/wasm32-unknown-unknown/wasm/inline_core_abi.wasm")
const scripts = join(root, "conformance/realtime")
const core = await SharedCore.load(readFileSync(module))

type Script = Start & { start: number; steps: { at: number; do: Step; id?: number; out: Output[] }[] }

describe("the shared core in WebAssembly", () => {
  test("gives every script's outputs", () => {
    const names = readdirSync(scripts).filter((name) => name.endsWith(".json"))
    expect(names.length).toBeGreaterThan(70)
    let steps = 0
    for (const name of names) {
      const text = readFileSync(join(scripts, name), "utf8")
      const script = JSON.parse(text) as Script
      // A JavaScript number would round it.
      const seed = BigInt(/"seed": (\d+)/.exec(text)![1]!)
      const account = core.open({ config: script.config, restored: script.restored }, script.start, seed)
      for (const [index, step] of script.steps.entries()) {
        const answer = account.step(step.at, step.do, step.out.length)
        if (!Bun.deepEquals(answer.out, step.out) || answer.id !== step.id) {
          expect({ name, index, ...answer }).toEqual({ name, index, id: step.id, out: step.out })
        }
        steps += 1
      }
      account.close()
    }
    expect(steps).toBeGreaterThan(10_000)
  })

  test("a step that makes no sense changes nothing", () => {
    const account = core.open({}, 0, 1n)
    expect(() => account.step(0, ["Dance"] as unknown as Step)).toThrow(CoreError)
    expect(account.step(0, ["SignedIn", true]).out[0]).toEqual(["Open", 1])
    account.close()
    expect(() => account.step(0, ["Wake"])).toThrow("closed")
  })

  test("many accounts share one module, and leave its memory as it was", () => {
    const { memory } = (core as unknown as { functions: { memory: WebAssembly.Memory } }).functions
    const run = (count: number) => {
      const accounts = Array.from({ length: count }, (_, index) => core.open({}, 0, BigInt(index)))
      for (const account of accounts) account.step(0, ["SignedIn", true])
      for (const account of accounts) account.close()
    }
    run(200)
    const before = memory.buffer.byteLength
    for (let round = 0; round < 50; round += 1) run(200)
    expect(memory.buffer.byteLength).toBe(before)
  })
})
