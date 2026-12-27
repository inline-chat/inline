/**
 * The journey (`journey-check.ts`) on a production build as it is deployed:
 * the bundled worker, the service worker and the hosting headers with the full
 * content policy. The build has the demo account in it, so it is not the one
 * that ships (`production-boot.ts` starts that one, signed out).
 *
 *   bun tooling/production-journey.ts [--port 8032]
 */

import { spawn } from "node:child_process"

const portIndex = process.argv.indexOf("--port")
const port = Number(portIndex >= 0 ? process.argv[portIndex + 1] : 8032)
const base = `http://localhost:${port}`
const cwd = new URL("..", import.meta.url).pathname
const healthy = () => fetch(`${base}/healthz`).then((response) => response.ok, () => false)

const run = (command: string[], quiet = false) =>
  new Promise<number>((resolve) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, stdio: quiet ? ["ignore", "ignore", "inherit"] : "inherit" })
    child.on("exit", (code) => resolve(code ?? 1))
  })

if (await healthy()) {
  console.error(`A server already answers on ${base}. Pass another --port.`)
  process.exit(1)
}
if ((await run(["bunx", "vite", "build", "-c", "tooling/vite.labs.config.ts"], true)) !== 0) process.exit(1)

const server = spawn("bun", ["tooling/serve.ts", "dist/labs"], { cwd, env: { ...process.env, PORT: String(port) }, stdio: "inherit" })
const stop = () => server.kill("SIGTERM")
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => (stop(), process.exit(1)))
let code = 1
try {
  const started = Date.now()
  while (!(await healthy())) {
    if (Date.now() - started > 20_000) throw new Error(`The server did not answer on ${base} within 20 s.`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  code = await run(["bun", "tooling/journey-check.ts", "--base", base, "--service-workers"])
} finally {
  stop()
}
process.exit(code)
