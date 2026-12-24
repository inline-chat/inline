// Grid, last tap wins: one person's two devices tap different rooms at the same moment, again and
// again. Every tap must be taken, the device whose tap landed last holds the call, both devices
// agree on it, and only that device gets media. Needs GRID_CALL_TRANSFER_ENABLED=true and a LiveKit
// on the server (`livekit-server --dev` with LIVEKIT_SELF_HOSTED_URL=ws://127.0.0.1:7880,
// LIVEKIT_SELF_HOSTED_API_KEY=devkey, LIVEKIT_SELF_HOSTED_API_SECRET=secret).
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join as pathJoin } from "node:path"
import { Method, type GridCurrentCall, type RpcResult } from "../../../packages/protocol/src/core.ts"
import { Actor, outboxCode, signIn, waitFor } from "../lib/actors.ts"
import type { Scenario } from "../lib/scenario.ts"
import { apiBaseUrl, verifyHome } from "../lib/stack.ts"

const rounds = Number(process.env.GRID_LAST_TAP_ROUNDS ?? 40)

const post = async <T>(method: string, body: Record<string, unknown>, token?: string): Promise<T> => {
  const res = await fetch(`${apiBaseUrl}/v1/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T }
  if (!json.ok) throw new Error(`${method} failed (${res.status}): ${JSON.stringify(json)}`)
  return json.result as T
}

/** A second sign-in of the same person: another device, with its own session, kept for later runs. */
const anotherDevice = async (email: string, clientType: string) => {
  const file = pathJoin(verifyHome, "grid-last-tap-devices.json")
  const saved = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as Record<string, { userId: number; token: string }>
  const known = saved[`${email} ${clientType}`]
  if (known && (await post("getMe", {}, known.token).then(() => true, () => false))) return Actor.connect(known.token, known.userId)
  const before = outboxCode(email)
  // One code per address a minute: the first device may have just asked for one.
  let sent: { challengeToken?: string } | undefined
  for (let attempt = 0; !sent; attempt++) {
    try {
      sent = await post<{ challengeToken?: string }>("sendEmailCode", { email, clientType })
    } catch (error) {
      if (!(error instanceof Error && error.message.includes("FLOOD")) || attempt >= 8) throw error
      await Bun.sleep(10_000)
    }
  }
  const code = await waitFor(`sign-in code for ${email}`, () => {
    const c = outboxCode(email)
    return c && c !== before ? c : undefined
  })
  const v = await post<{ userId: number; token: string }>("verifyEmailCode", {
    email, code, challengeToken: sent.challengeToken, clientType,
  })
  writeFileSync(file, JSON.stringify({ ...saved, [`${email} ${clientType}`]: { userId: v.userId, token: v.token } }, null, 2))
  return Actor.connect(v.token, v.userId)
}

type Result = NonNullable<RpcResult["result"]>
const call = (actor: Actor, method: Method, input: Record<string, unknown>) =>
  actor.client.invokeUncheckedRaw(method, input as never) as Promise<Result>

const join = async (actor: Actor, roomId: bigint, fence: string) => {
  const r = await call(actor, Method.JOIN_GRID_ROOM, {
    oneofKind: "joinGridRoom", joinGridRoom: { roomId, microphoneEnabled: false, expectedMembershipId: fence },
  })
  if (r.oneofKind !== "joinGridRoom") throw new Error(`join answered ${r.oneofKind}`)
  return r.joinGridRoom
}
const create = async (actor: Actor, spaceId: bigint, fence: string) => {
  const r = await call(actor, Method.CREATE_GRID_ROOM, {
    oneofKind: "createGridRoom", createGridRoom: { spaceId, microphoneEnabled: false, expectedMembershipId: fence },
  })
  if (r.oneofKind !== "createGridRoom") throw new Error(`create answered ${r.oneofKind}`)
  return r.createGridRoom
}
const home = async (actor: Actor) => {
  const r = await call(actor, Method.GET_GRID_HOME, { oneofKind: "getGridHome", getGridHome: {} })
  if (r.oneofKind !== "getGridHome") throw new Error(`home answered ${r.oneofKind}`)
  return r.getGridHome
}
const grid = async (actor: Actor, spaceId: bigint) => {
  const r = await call(actor, Method.GET_GRID, { oneofKind: "getGrid", getGrid: { spaceId } })
  if (r.oneofKind !== "getGrid") throw new Error(`grid answered ${r.oneofKind}`)
  return r.getGrid.grid!
}
const leave = (actor: Actor, roomId: bigint, fence: string) =>
  call(actor, Method.LEAVE_GRID_ROOM, { oneofKind: "leaveGridRoom", leaveGridRoom: { expectedRoomId: roomId, expectedMembershipId: fence } })
const prepare = async (actor: Actor, roomId: bigint, generation: number, fence: string) => {
  const r = await call(actor, Method.PREPARE_GRID_CONNECTION, {
    oneofKind: "prepareGridConnection", prepareGridConnection: { roomId, generation, expectedMembershipId: fence },
  })
  if (r.oneofKind !== "prepareGridConnection") throw new Error(`prepare answered ${r.oneofKind}`)
  return r.prepareGridConnection
}
const title = (actor: Actor, roomId: bigint, text: string) =>
  call(actor, Method.SET_GRID_ROOM_TITLE, { oneofKind: "setGridRoomTitle", setGridRoomTitle: { roomId, title: text } })
const ownRoom = (grids: { rooms: { id: bigint; avatars: { ownedByCurrentSession: boolean }[] }[] }[]) =>
  grids.flatMap((g) => g.rooms).find((r) => r.avatars.some((a) => a.ownedByCurrentSession))?.id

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
