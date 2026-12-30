import { mkdirSync } from "node:fs"
import { up, down, until } from "./stack.ts"
import { Computer } from "./people.ts"
const say = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)
try {
  await up(); say("stack up")
  const mac = new Computer("b", process.env.SOAK_CLI!)
  say("login", (await mac.login("owner-b@example.test")).out.slice(0, 300))
  say("me", JSON.stringify(await mac.json(["me"])).slice(0, 300))
  const setup = await mac.run(["setup", "claude", "--folder", mac.root + "/project", "--json"], { timeout: 120_000 })
  say("setup", setup.code, setup.out.slice(0, 1500), setup.err.slice(0, 1500))
  say("status", (await mac.run(["bridge", "status", "--json"])).out.slice(0, 1500))
} catch (error) { say("FAILED", error) } finally { await down(); process.exit() }
