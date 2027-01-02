import { describe, expect, test } from "bun:test"
import { CoreError, type Step } from "./core"
import { core, load, scripts } from "./scripts"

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

  test("a trap breaks every account of the module, and no other", async () => {
    const shared = await load()
    const accounts = [shared.open({}, 0, 1n), shared.open({}, 0, 2n)]
    // No known step makes the core trap, so this stands in for one.
    const inner = shared as unknown as { functions: Record<string, unknown> }
    inner.functions = {
      ...inner.functions,
      inline_core_step() {
        throw new WebAssembly.RuntimeError("unreachable")
      },
    }
    for (const account of accounts) {
      let error: unknown
      try {
        account.step(0, ["Wake"])
      } catch (thrown) {
        error = thrown
      }
      expect(error).toBeInstanceOf(CoreError)
      expect((error as CoreError).isBroken).toBe(true)
      account.close()
    }
    expect(shared.isBroken).toBe(true)
    expect(() => shared.open({}, 0, 3n)).toThrow(CoreError)
    expect(core.isBroken).toBe(false)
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
