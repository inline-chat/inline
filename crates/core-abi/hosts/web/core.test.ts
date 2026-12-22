import { describe, expect, test } from "bun:test"
import { CoreError, type Step } from "./core"
import { core, scripts } from "./scripts"

describe("the shared core in WebAssembly", () => {
  test("gives every script's outputs", () => {
    expect(scripts.length).toBeGreaterThan(70)
    for (const { name, open, steps } of scripts) {
      const account = open()
      for (const [index, step] of steps.entries()) {
        const answer = account.step(step.at, step.do, step.out.length)
        if (!Bun.deepEquals(answer.out, step.out) || answer.id !== step.id) {
          expect({ name, index, ...answer }).toEqual({ name, index, id: step.id, out: step.out })
        }
      }
      account.close()
    }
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
