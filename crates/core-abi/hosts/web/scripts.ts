/** The scripts of `conformance/realtime`: what happens to a core, and what it must ask for. */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { SharedCore, type CoreInstance, type Output, type Start, type Step } from "./core"

const root = join(import.meta.dir, "../../../..")
const directory = join(root, "conformance/realtime")

type Script = Start & { start: number; steps: { at: number; do: Step; id?: number; out: Output[] }[] }

export const load = () =>
  SharedCore.load(readFileSync(join(root, "target/wasm32-unknown-unknown/wasm/inline_core_abi.wasm")))

export const core = await load()

export const scripts = readdirSync(directory)
  .filter((name) => name.endsWith(".json"))
  .map((name) => {
    const text = readFileSync(join(directory, name), "utf8")
    const { config, restored, start, steps } = JSON.parse(text) as Script
    // A JavaScript number would round it.
    const seed = BigInt(/"seed": (\d+)/.exec(text)![1]!)
    const open = (): CoreInstance => core.open({ config, restored }, start, seed)
    return { name, open, steps }
  })
