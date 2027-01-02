/** How long a step takes through WebAssembly, with its JSON, over every script. */
import { scripts } from "./scripts"

const rounds = 20
let count = 0
const start = performance.now()
for (let round = 0; round < rounds; round += 1) {
  for (const { open, steps } of scripts) {
    const account = open()
    for (const step of steps) account.step(step.at, step.do, step.out.length)
    count += steps.length
    account.close()
  }
}
console.log(`web: ${(((performance.now() - start) * 1000) / count).toFixed(1)} µs a step`)
