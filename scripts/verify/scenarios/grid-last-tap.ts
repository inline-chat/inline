// Grid, last tap wins: one person's two devices tap different rooms at the same moment, again and
// again. Every tap must be taken, the device whose tap landed last holds the call, both devices
// agree on it, and only that device gets media. Needs GRID_CALL_TRANSFER_ENABLED=true and a LiveKit
// on the server (`livekit-server --dev` with LIVEKIT_SELF_HOSTED_URL=ws://127.0.0.1:7880,
// LIVEKIT_SELF_HOSTED_API_KEY=devkey, LIVEKIT_SELF_HOSTED_API_SECRET=secret).
import { Method, type GridCurrentCall } from "../../../packages/protocol/src/core.ts"
import { Actor, signIn } from "../lib/actors.ts"
import { anotherDevice, call, create, grid, home, join, leave, ownRoom, post, prepare, title } from "../lib/grid.ts"
import type { Scenario } from "../lib/scenario.ts"

const rounds = Number(process.env.GRID_LAST_TAP_ROUNDS ?? 40)

type Tap = { ok: true; call?: GridCurrentCall } | { ok: false; error: string }
const tap = async (actor: Actor, roomId: bigint, fence: string, delayMs: number): Promise<Tap> => {
  if (delayMs > 0) await Bun.sleep(delayMs)
  try {
    return { ok: true, call: (await join(actor, roomId, fence)).currentCall }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export const scenario: Scenario = {
  name: "grid-last-tap",
  title: "Two devices of one person tap Grid rooms at the same moment: every tap counts, the last one holds the call",
  async run(proof, ctx) {
    const devices = await proof.step("one person signs in on a Mac and a phone", async () => {
      const person = await signIn(ctx.email("person"), { firstName: "Verify" })
      const mac = await Actor.connect(person.token, person.userId)
      const phone = await anotherDevice(ctx.email("person"), "ios")
      ctx.cleanup(() => mac.close(), () => phone.close())
      proof.expect(phone.userId === mac.userId, "the phone signed in as someone else", { mac: mac.userId, phone: phone.userId })
      return { mac, phone, userId: mac.userId }
    })
    const { mac, phone } = devices

    const space = await proof.step("a space with Grid on and two friends", async () => {
      const made = await post<{ space: { id: number } }>("createSpace", { name: `Grid ${ctx.runId}` }, mac.token)
      const spaceId = BigInt(made.space.id)
      await call(mac, Method.TOGGLE_SPACE_GRID, { oneofKind: "toggleSpaceGrid", toggleSpaceGrid: { spaceId, enabled: true } })
      const friends: Actor[] = []
      for (const name of ["ana", "ben"]) {
        const account = await signIn(ctx.email(name), { firstName: name })
        await post("addMember", { spaceId: String(spaceId), userId: String(account.userId) }, mac.token)
        const actor = await Actor.connect(account.token, account.userId)
        ctx.cleanup(() => actor.close())
        friends.push(actor)
      }
      return { spaceId, ana: friends[0]!, ben: friends[1]! }
    })

    const rooms = await proof.step("rooms A and B, with Ana in A and Ben in B", async () => {
      // Earlier runs can leave anyone in a room, so each starts from the call it really has.
      const fence = async (actor: Actor) => (await home(actor)).currentCall?.membershipId ?? ""
      const a = ownRoom((await create(mac, space.spaceId, await fence(mac))).grids)!
      await title(mac, a, `A ${ctx.runId}`)
      await join(space.ana, a, await fence(space.ana))
      const b = ownRoom((await create(mac, space.spaceId, await fence(mac))).grids)!
      await title(mac, b, `B ${ctx.runId}`)
      await join(space.ben, b, await fence(space.ben))
      await leave(mac, b, await fence(mac))
      proof.expect(a !== b, "the second room is the first one", { a, b })
      return { a, b }
    })

    type Row = {
      round: number; fences: string; first: string; gap: number; mac: string; phone: string
      holder: string; room: string; prepare: string; staleLeave: string; problems: string[]
    }
    const table: Row[] = []
    let refused = 0
    const problems: string[] = []
    await proof.step(`${rounds} rounds of both devices tapping at once`, async () => {
      // What each device last heard from its own answer, as an app that hasn't heard of the other tap yet.
      let lastSeen = { mac: "", phone: "" }
      for (let round = 1; round <= rounds; round++) {
        const fresh = round % 2 === 0
        if (fresh) {
          const now = (await home(mac)).currentCall?.membershipId ?? ""
          lastSeen = { mac: now, phone: (await home(phone)).currentCall?.membershipId ?? "" }
        }
        const macRoom = Math.floor((round - 1) / 3) % 2 === 0 ? rooms.a : rooms.b
        const phoneRoom = macRoom === rooms.a ? rooms.b : rooms.a
        // Fences, rooms, who goes first and the gap each change on their own beat.
        const phoneFirst = Math.floor((round - 1) / 2) % 2 === 1
        const gap = [0, 1, 3, 8, 20, 0][Math.floor((round - 1) / 4) % 6]!
        const [m, p] = await Promise.all([
          tap(mac, macRoom, lastSeen.mac, phoneFirst ? gap : 0),
          tap(phone, phoneRoom, lastSeen.phone, phoneFirst ? 0 : gap),
        ])
        if (m.ok && m.call) lastSeen.mac = m.call.membershipId
        if (p.ok && p.call) lastSeen.phone = p.call.membershipId

        const row: Row = {
          round, fences: fresh ? "fresh" : "last answer", first: phoneFirst ? "phone" : "mac", gap,
          mac: m.ok ? "taken" : "REFUSED", phone: p.ok ? "taken" : "REFUSED",
          holder: "", room: "", prepare: "", staleLeave: "", problems: [],
        }
        refused += (m.ok ? 0 : 1) + (p.ok ? 0 : 1)
        if (!m.ok) row.problems.push(`mac refused: ${m.error}`)
        if (!p.ok) row.problems.push(`phone refused: ${p.error}`)

        const [hm, hp] = [await home(mac), await home(phone)]
        const cm = hm.currentCall, cp = hp.currentCall
        if (!cm || !cp) {
          row.problems.push("a device sees no call")
        } else {
          if (cm.callId !== cp.callId || cm.membershipId !== cp.membershipId || cm.roomId !== cp.roomId) {
            row.problems.push("the devices disagree about the call")
          }
          const owners = [cm.ownedByCurrentSession && "mac", cp.ownedByCurrentSession && "phone"].filter(Boolean) as string[]
          if (owners.length !== 1) row.problems.push(`call held by ${owners.length} devices`)
          const holder = owners[0] ?? "nobody"
          row.holder = holder
          row.room = cm.roomId === rooms.a ? "A" : cm.roomId === rooms.b ? "B" : String(cm.roomId)
          const winner = holder === "mac" ? { actor: mac, tapped: macRoom, answer: m } : { actor: phone, tapped: phoneRoom, answer: p }
          const loser = holder === "mac" ? { actor: phone, answer: p } : { actor: mac, answer: m }
          if (cm.roomId !== winner.tapped) row.problems.push("the holder is not in the room it tapped")
          if (winner.answer.ok && winner.answer.call?.membershipId !== cm.membershipId) {
            row.problems.push("the holder's own tap is not the one holding the call")
          }

          // Media: only the holder may connect, and only to its room.
          const shown = await grid(space.ana, space.spaceId)
          const generation = shown.rooms.find((r) => r.id === cm.roomId)?.connection?.generation
          const selves = shown.rooms.flatMap((r) => r.avatars).filter((a) => Number(a.user?.id) === devices.userId).length
          if (selves !== 1) row.problems.push(`Ana sees the person ${selves} times`)
          if (generation === undefined) {
            row.problems.push("the holder's room has no media connection")
          } else {
            const mine = await prepare(winner.actor, cm.roomId, generation, cm.membershipId)
            const theirs = loser.answer.ok && loser.answer.call
              ? await prepare(loser.actor, cm.roomId, generation, loser.answer.call.membershipId)
              : undefined
            const mineOk = !!mine.connection?.token && mine.connection.membershipId === cm.membershipId
            const theirsOk = theirs === undefined || !theirs.connection
            row.prepare = `${mineOk ? "holder gets media" : "HOLDER DENIED"}, ${theirsOk ? "other denied" : "OTHER GETS MEDIA"}`
            if (!mineOk) row.problems.push("the holder cannot connect")
            if (!theirsOk) row.problems.push("the other device can connect")
          }

          // An old Leave from the device that lost must not end the call.
          if (round % 4 === 1 && loser.answer.ok && loser.answer.call && loser.answer.call.membershipId !== cm.membershipId) {
            const tapped = holder === "mac" ? phoneRoom : macRoom
            await leave(loser.actor, tapped, loser.answer.call.membershipId)
            const after = (await home(winner.actor)).currentCall
            const kept = after?.membershipId === cm.membershipId && after.ownedByCurrentSession
            row.staleLeave = kept ? "no effect" : "ENDED THE CALL"
            if (!kept) row.problems.push("the other device's old Leave ended the call")
          }
        }
        problems.push(...row.problems.map((x) => `round ${round}: ${x}`))
        table.push(row)
      }
      const lines = [
        "| round | fences | first | gap ms | Mac tap | phone tap | holder | room | media | old Leave | problems |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ...table.map((r) =>
          `| ${r.round} | ${r.fences} | ${r.first} | ${r.gap} | ${r.mac} | ${r.phone} | ${r.holder} | ${r.room} | ${r.prepare} | ${r.staleLeave} | ${r.problems.join("; ")} |`),
      ]
      proof.attach("rounds.md", lines.join("\n") + "\n")
      const holders = { mac: table.filter((r) => r.holder === "mac").length, phone: table.filter((r) => r.holder === "phone").length }
      return { rounds, refusedTaps: refused, holders, problems: problems.length }
    })

    await proof.step("every tap was taken", () => proof.expect(refused === 0, `${refused} taps were refused`, problems.filter((p) => p.includes("refused")).slice(0, 6)))
    await proof.step("both devices always agreed, and only the holder got media", () =>
      proof.expect(problems.filter((p) => !p.includes("refused")).length === 0, "problems", problems.filter((p) => !p.includes("refused")).slice(0, 10)))

    await proof.step("a tap after it all settles takes the call from the other device", async () => {
      const before = (await home(phone)).currentCall
      const target = before?.ownedByCurrentSession ? phone : mac
      const other = target === phone ? mac : phone
      const room = before?.roomId === rooms.a ? rooms.b : rooms.a
      await join(other, room, (await home(other)).currentCall?.membershipId ?? "")
      const after = await home(other)
      proof.expect(after.currentCall?.ownedByCurrentSession && after.currentCall.roomId === room, "the newest tap does not hold the call", after.currentCall)
      await leave(other, room, after.currentCall!.membershipId)
      proof.expect(!(await home(mac)).currentCall && !(await home(phone)).currentCall, "Leave did not end the call")
    })
  },
}
