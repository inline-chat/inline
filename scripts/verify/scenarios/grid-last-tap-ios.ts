// Grid, last tap wins, with the real iOS app: Inline Debug on the verify simulator and a second
// device of the same person (an SDK session) pick rooms at nearly the same moment, round after
// round, including Move here from either side. After each round the server says which device holds
// the call, and the app's screen must say the same.
//
// The app runs silent: it is launched with the debug-only `grid.soundsOff`, the microphone is denied
// to it, and nobody in the rooms publishes audio. Needs the server on port 8000 (the debug app always
// uses it) with GRID_CALL_TRANSFER_ENABLED=true and a LiveKit (see grid-last-tap.ts). GRID_IOS_APP
// names an InlineIOS.app to install first.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join as pathJoin } from "node:path"
import { Method } from "../../../packages/protocol/src/core.ts"
import { Actor, signIn } from "../lib/actors.ts"
import { anotherDevice, call, create, grid, home, join, leave, moveHere, ownRoom, post, title } from "../lib/grid.ts"
import { readyApp } from "../lib/iosApp.ts"
import { appBundleId, boot, drive, driveInBackground, ensureSim, install, type DriverStep } from "../lib/sim.ts"
import type { Scenario } from "../lib/scenario.ts"
import { verifyHome } from "../lib/stack.ts"

const rounds = Number(process.env.GRID_LAST_TAP_IOS_ROUNDS ?? 12)
const titles = { a: "Alpha", b: "Bravo" }
/** Launch arguments that keep the app quiet; they last while the process does. */
const quiet = ["-grid.soundsOff", "YES", "-grid.microphoneEnabled", "NO", "-grid.autoUnmuteOnJoin", "NO"]

const simctl = (args: string[]) => {
  const r = spawnSync("xcrun", ["simctl", ...args], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(`simctl ${args.join(" ")}: ${(r.stderr ?? "").trim()}`)
  return (r.stdout ?? "").trim()
}
const installed = (udid: string) =>
  spawnSync("xcrun", ["simctl", "get_app_container", udid, appBundleId], { encoding: "utf8" }).status === 0

export const scenario: Scenario = {
  name: "grid-last-tap-ios",
  title: "iOS app and another device of the same person pick Grid rooms at once: the app shows what the server holds",
  async run(proof, ctx) {
    const email = ctx.email("person")

    const udid = await proof.step("the simulator has the app, with no microphone", () => {
      const id = ctx.sim ?? boot(ensureSim())
      if (process.env.GRID_IOS_APP) install(id, process.env.GRID_IOS_APP)
      else if (!installed(id)) install(id)
      // Denied, not asked: nothing on this Mac is ever recorded.
      simctl(["privacy", id, "revoke", "microphone", appBundleId])
      return id
    })

    const other = await proof.step("the same person on a second device (SDK) holds no call", async () => {
      const device = await anotherDevice(email, "macos")
      ctx.cleanup(() => device.close())
      // A person without a name is asked for one when the app signs in, instead of seeing their chats.
      await post("updateProfile", { firstName: "Person" }, device.token)
      const me = await post<{ user: { firstName?: string; pendingSetup?: boolean } }>("getMe", {}, device.token)
      proof.expect(me.user.firstName === "Person" && me.user.pendingSetup !== true, "the person still has no name", me.user)
      // A call left from an earlier run would be resumed by the app on launch, with its sound.
      const current = (await home(device)).currentCall
      if (current) {
        const mine = current.ownedByCurrentSession ? current : (await join(device, current.roomId, "")).currentCall!
        await leave(device, mine.roomId, mine.membershipId)
      }
      proof.expect(!(await home(device)).currentCall, "the person still has a call")
      return device
    })

    const space = await proof.step("a space with Grid on, Ana in Alpha and Ben in Bravo", async () => {
      // The space is kept between runs, and so are Alpha and Bravo: a named room stays when it empties,
      // and a title can't be used twice in a space. A room is named while someone is in it, since an
      // unnamed room is deleted as soon as it is empty.
      const file = pathJoin(verifyHome, "grid-last-tap-ios.json")
      let saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { spaceId: string }) : undefined
      if (saved) {
        const shown = await grid(other, BigInt(saved.spaceId)).catch(() => undefined)
        if (!shown?.enabled) saved = undefined
      }
      const friends: Actor[] = []
      const spaceId = saved ? BigInt(saved.spaceId) : await (async () => {
        const made = await post<{ space: { id: number } }>("createSpace", { name: `Grid on iOS ${ctx.runId}` }, other.token)
        const id = BigInt(made.space.id)
        await call(other, Method.TOGGLE_SPACE_GRID, { oneofKind: "toggleSpaceGrid", toggleSpaceGrid: { spaceId: id, enabled: true } })
        return id
      })()
      for (const name of ["grid-ana", "grid-ben"]) {
        const account = await signIn(ctx.email(name), { firstName: name.slice(5) })
        if (!saved) await post("addMember", { spaceId: String(spaceId), userId: String(account.userId) }, other.token)
        friends.push(await Actor.connect(account.token, account.userId))
      }
      if (!saved) writeFileSync(file, JSON.stringify({ spaceId: String(spaceId) }, null, 2))
      const [ana, ben] = friends as [Actor, Actor]
      const fence = async (actor: Actor) => (await home(actor)).currentCall?.membershipId ?? ""
      const named = async (text: string) => {
        const kept = (await grid(other, spaceId)).rooms.find((r) => r.title === text)?.id
        if (kept !== undefined) return kept
        const made = ownRoom((await create(other, spaceId, await fence(other))).grids)!
        await title(other, made, text)
        return made
      }
      const a = await named(titles.a)
      const inA = (await join(ana, a, await fence(ana))).currentCall!
      const b = await named(titles.b)
      const inB = (await join(ben, b, await fence(ben))).currentCall!
      const mine = (await home(other)).currentCall
      if (mine) await leave(other, mine.roomId, mine.membershipId)
      proof.expect(a !== b, "the second room is the first one", { a, b })
      ctx.cleanup(() => leave(ana, a, inA.membershipId), () => ana.close())
      ctx.cleanup(() => leave(ben, b, inB.membershipId), () => ben.close())
      return { spaceId, a, b }
    })
    const roomTitle = (id?: bigint) => (id === space.a ? titles.a : id === space.b ? titles.b : `room ${id}`)
    const otherRoom = (id?: bigint) => (id === space.a ? space.b : space.a)

    await proof.step("the app is signed in as the same person", () => ({ udid: readyApp(email, pathJoin(proof.dir, "signin")).udid }))

    await proof.step("the app opens Grid, launched quiet", () => {
      const r = drive(udid, [
        { launch: appBundleId, args: quiet },
        { tap: "gridHomePill", timeout: 30 },
        { tapIfPresent: "Grid on iOS", timeout: 3 },
        { wait: `Join ${titles.a}`, timeout: 20 },
        { shot: "grid" },
      ], pathJoin(proof.dir, "open"))
      if (!r.ok) throw new Error(`opening Grid failed: ${r.failure} (${r.log})`)
      return { shots: r.shots }
    })

    type Truth = { who: "app" | "other" | "nobody"; room?: bigint; callId?: string; membershipId?: string }
    const truth = async (): Promise<Truth> => {
      const c = (await home(other)).currentCall
      if (!c) return { who: "nobody" }
      return { who: c.ownedByCurrentSession ? "other" : "app", room: c.roomId, callId: c.callId, membershipId: c.membershipId }
    }
    const shownAs = (t: Truth) =>
      t.who === "app" ? `${roomTitle(t.room)}, you're here` : t.who === "other" ? `Move Grid here, ${roomTitle(t.room)}` : `Join ${titles.a}`

    type Row = { round: number; app: string; other: string; gapMs: number; holder: string; room: string; screen: string; problems: string[] }
    const table: Row[] = []
    const problems: string[] = []
    await proof.step(`${rounds} rounds of the app and the other device picking at once`, async () => {
      for (let round = 1; round <= rounds; round++) {
        const before = await truth()
        // The app takes the call back with Move here every other round it is elsewhere.
        const appMoves = before.who === "other" && round % 2 === 0
        const appTarget = appMoves ? before.room! : before.who === "app" ? otherRoom(before.room) : before.who === "other" ? otherRoom(before.room) : space.a
        const appLabel = appMoves ? `Move Grid here, ${roomTitle(appTarget)}` : `Join ${roomTitle(appTarget)}`
        // The other device brings the call to itself every third round the app holds it.
        const otherMoves = before.who === "app" && round % 3 === 0
        const otherTarget = otherRoom(appTarget)
        const gapMs = [0, 150, 300, 500, 800][round % 5]!

        const dir = pathJoin(proof.dir, `round-${round}`)
        const steps: DriverStep[] = [
          { activate: appBundleId },
          { wait: appLabel, timeout: 15 },
          { sleep: 0.3 },
          { tap: appLabel, timeout: 5 },
          { sleep: 4 },
          { tree: "after" },
        ]
        const driver = driveInBackground(udid, steps, dir)
        let otherDid = ""
        try {
          await driver.reached(1, 60_000)
          await Bun.sleep(gapMs)
          if (otherMoves) {
            const r = await moveHere(other, before.callId!, before.membershipId!)
            otherDid = r.moved ? `move here (${roomTitle(before.room)})` : "move here: not moved"
          } else {
            await join(other, otherTarget, before.membershipId ?? "")
            otherDid = `join ${roomTitle(otherTarget)}`
          }
        } catch (error) {
          otherDid = `FAILED: ${error instanceof Error ? error.message : String(error)}`
        }
        const result = await driver.done
        const after = await truth()
        const row: Row = {
          round, app: appMoves ? `move here (${roomTitle(appTarget)})` : `join ${roomTitle(appTarget)}`, other: otherDid, gapMs,
          holder: after.who, room: roomTitle(after.room), screen: "", problems: [],
        }
        if (!result.ok) row.problems.push(`the app's tap did not run: ${result.failure}`)
        if (otherDid.startsWith("FAILED")) row.problems.push(`the other device's pick failed: ${otherDid}`)
        if (after.who === "nobody") row.problems.push("nobody holds the call")

        const expected = shownAs(after)
        const tree = existsSync(pathJoin(dir, "after-tree.txt")) ? readFileSync(pathJoin(dir, "after-tree.txt"), "utf8") : ""
        if (tree.includes(expected)) {
          row.screen = "agrees"
        } else {
          // Slow or wrong: give the screen ten more seconds.
          const again = drive(udid, [{ activate: appBundleId }, { wait: expected, timeout: 10 }, { tree: "again" }], pathJoin(dir, "again"))
          row.screen = again.ok ? "agrees after more than 4 s" : "DISAGREES"
          if (!again.ok) row.problems.push(`the app does not show "${expected}"`)
          else row.problems.push("the app took more than 4 s to show the call where it is")
        }
        problems.push(...row.problems.map((p) => `round ${round}: ${p}`))
        table.push(row)
      }
      const lines = [
        "| round | app | other device | other waited ms | holder | room | app screen | problems |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ...table.map((r) => `| ${r.round} | ${r.app} | ${r.other} | ${r.gapMs} | ${r.holder} | ${r.room} | ${r.screen} | ${r.problems.join("; ")} |`),
      ]
      proof.attach("rounds.md", lines.join("\n") + "\n")
      return {
        rounds, problems: problems.length,
        holders: { app: table.filter((r) => r.holder === "app").length, other: table.filter((r) => r.holder === "other").length },
      }
    })
    await proof.step("the app always showed the call where the server had it", () =>
      proof.expect(problems.length === 0, "problems", problems.slice(0, 10)))

    await proof.step("the app brings the call here and leaves it", async () => {
      const now = await truth()
      const steps: DriverStep[] = [{ activate: appBundleId }]
      if (now.who === "other") steps.push({ tap: `Move Grid here, ${roomTitle(now.room)}`, timeout: 10 })
      else if (now.who === "nobody") steps.push({ tap: `Join ${titles.a}`, timeout: 10 })
      const room = now.who === "nobody" ? titles.a : roomTitle(now.room)
      steps.push({ wait: `${room}, you're here`, timeout: 15 }, { tap: "Leave Grid room", timeout: 10 }, { wait: `Join ${room}`, timeout: 15 }, { shot: "left" })
      const r = drive(udid, steps, pathJoin(proof.dir, "leave"))
      if (!r.ok) throw new Error(`leaving failed: ${r.failure} (${r.log})`)
      proof.expect((await truth()).who === "nobody", "the call is still held after Leave", await truth())
    })
  },
}
