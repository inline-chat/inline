import { expect, it, vi } from "vitest"
import { registerInlinePluginFull } from "./runtime-register-api.js"

const { syncInlineCatalogs } = vi.hoisted(() => ({ syncInlineCatalogs: vi.fn(async (_params: { cfg: unknown }) => {}) }))
vi.mock("./inline/catalog-sync.js", () => ({ syncInlineCatalogs }))

it("syncs the menus with the accounts in use now, not those at registration", async () => {
  const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>()
  const atRegistration = { channels: { inline: { token: "old" } } }
  const atStart = { channels: { inline: { token: "at start" } } }
  const current = { channels: { inline: { token: "rotated" } } }
  registerInlinePluginFull({
    config: atRegistration,
    runtime: { config: { current: () => current } },
    registerTool: () => {},
    on: (name: string, handler: never) => { hooks.set(name, handler) },
  } as never)

  await hooks.get("gateway_start")!({ port: 1 }, { port: 1, config: atStart })
  await hooks.get("skill_changed")!({}, {})
  expect(syncInlineCatalogs.mock.calls.map(([params]) => params.cfg)).toEqual([atStart, current])
})
