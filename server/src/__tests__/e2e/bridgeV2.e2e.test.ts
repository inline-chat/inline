import { describe, expect, mock, test } from "bun:test"
import path from "node:path"
import { useLiveRealtimeHost } from "@in/server/__tests__/liveRealtimeHost"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { users } from "@in/server/db/schema"
import { eq } from "drizzle-orm"

// The bridge v2 end-to-end runs: this side creates an owner, their bot and
// their DM, serves the production realtime host, and runs the Rust side
// (`cli/src/bridge/v2/e2e.rs`), which drives the real v2 runtime and the real
// harness (`codex app-server`, or `claude`) against a local fake model.
// Discovered only with INLINE_E2E=1 (see scripts/test-discovery.ts); it needs
// Codex and Claude Code installed and builds the CLI tests.
setupTestLifecycle()

// The server makes no model calls of its own here: untitled threads (`/new`)
// keep their default titles instead of asking OpenAI for one.
mock.module("@in/server/libs/openAI", () => ({ openaiClient: undefined }))

describe("bridge v2 end to end", () => {
  const host = useLiveRealtimeHost()

  const runRustSide = (testName: string) => runCargoTest("--bin", "inline", `bridge::v2::e2e::${testName}`)

  async function runCargoTest(...target: string[]) {
    const suffix = crypto.randomUUID()
    const owner = await testUtils.createUser(`bridge-v2-owner-${suffix}@example.test`)
    const bot = await testUtils.createUser(`bridge-v2-bot-${suffix}@example.test`)
    const teammate = await testUtils.createUser(`bridge-v2-teammate-${suffix}@example.test`)
    // Another agent the owner runs, for agent-to-agent turns.
    const otherBot = await testUtils.createUser(`bridge-v2-other-bot-${suffix}@example.test`)
    if (!owner || !bot || !teammate || !otherBot) throw new Error("users missing")
    await db.update(users).set({ bot: true, botCreatorId: owner.id }).where(eq(users.id, bot.id))
    await db.update(users).set({ bot: true, botCreatorId: owner.id }).where(eq(users.id, otherBot.id))
    const { chat: dm } = await testUtils.createPrivateChatWithOptionalDialog({
      userA: owner,
      userB: bot,
      createDialogForUserA: true,
      createDialogForUserB: true,
    })
    const { token: ownerToken } = await testUtils.createSessionForUser(owner.id, { clientType: "cli" })
    const { token: botToken } = await testUtils.createSessionForUser(bot.id, { clientType: "api" })
    const { token: teammateToken } = await testUtils.createSessionForUser(teammate.id, { clientType: "cli" })
    const { token: otherBotToken } = await testUtils.createSessionForUser(otherBot.id, { clientType: "api" })

    const origin = `127.0.0.1:${host.server.port}`
    const repo = path.resolve(import.meta.dir, "../../../..")
    const cargo = Bun.spawn(
      ["cargo", "test", "-j", "2", "-p", "inline-cli", ...target, "--", "--ignored", "--exact", "--nocapture"],
      {
        cwd: repo,
        env: {
          ...process.env,
          CARGO_TARGET_DIR: process.env["INLINE_BRIDGE_V2_E2E_TARGET"] ?? path.join(repo, "target"),
          INLINE_V2_E2E_REALTIME_URL: `ws://${origin}/realtime`,
          INLINE_V2_E2E_API_URL: `http://${origin}`,
          INLINE_V2_E2E_BOT_TOKEN: botToken,
          INLINE_V2_E2E_OWNER_TOKEN: ownerToken,
          INLINE_V2_E2E_BOT_USER_ID: String(bot.id),
          INLINE_V2_E2E_OWNER_USER_ID: String(owner.id),
          INLINE_V2_E2E_DM_CHAT_ID: String(dm.id),
          INLINE_V2_E2E_TEAMMATE_TOKEN: teammateToken,
          INLINE_V2_E2E_TEAMMATE_USER_ID: String(teammate.id),
          INLINE_V2_E2E_OTHER_BOT_TOKEN: otherBotToken,
          INLINE_V2_E2E_OTHER_BOT_USER_ID: String(otherBot.id),
        },
        stdout: "inherit",
        stderr: "inherit",
      },
    )
    expect(await cargo.exited).toBe(0)
  }

  test("Codex: a DM answers, uses Inline tools, asks for approval and releases; a group work moves into a subthread", async () => {
    await runRustSide("codex_round_trip_through_inline")
  }, 30 * 60_000)

  test("Codex: a subthread opened from the DM is answered there, and its card in the DM starts no turn", async () => {
    await runRustSide("codex_subthread_card_starts_no_turn")
  }, 30 * 60_000)

  test("Codex: a session from the machine opens in a thread with its whole conversation and keeps syncing", async () => {
    await runRustSide("codex_opens_a_session_from_the_machine")
  }, 30 * 60_000)

  test("Claude Code: a session from the machine opens from its pasted resume command and keeps syncing", async () => {
    await runRustSide("claude_opens_a_session_from_the_machine")
  }, 30 * 60_000)

  // Opt-in: forks of this machine's real sessions, real models (see e2e.rs).
  test.skipIf(!process.env["INLINE_V2_E2E_REAL_OUT"])("real sessions open in Inline with their whole conversation", async () => {
    await runRustSide("real_sessions_open_in_inline")
  }, 30 * 60_000)

  test("Claude Code: a DM answers, uses Inline tools, asks for approval and releases", async () => {
    await runRustSide("claude_round_trip_through_inline")
  }, 30 * 60_000)

  // Needs the released 0.7.26 CLI, which harness-compat.yml downloads (see cli/tests/released_supervisor.rs).
  test.skipIf(!process.env["INLINE_E2E_RELEASED_CLI"])("the 0.7.26 update supervisor keeps this build through three outages, and rolls 0.7.26 back", async () => {
    await runCargoTest("--test", "released_supervisor")
  }, 30 * 60_000)
})
