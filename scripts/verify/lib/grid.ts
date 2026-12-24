// Grid calls made through the SDK, shared by the Grid scenarios.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join as pathJoin } from "node:path"
import { Method, type RpcResult } from "../../../packages/protocol/src/core.ts"
import { Actor, outboxCode, waitFor } from "./actors.ts"
import { apiBaseUrl, verifyHome } from "./stack.ts"

export const post = async <T>(method: string, body: Record<string, unknown>, token?: string): Promise<T> => {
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
export const anotherDevice = async (email: string, clientType: string) => {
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
export const call = (actor: Actor, method: Method, input: Record<string, unknown>) =>
  actor.client.invokeUncheckedRaw(method, input as never) as Promise<Result>

export const join = async (actor: Actor, roomId: bigint, fence: string) => {
  const r = await call(actor, Method.JOIN_GRID_ROOM, {
    oneofKind: "joinGridRoom", joinGridRoom: { roomId, microphoneEnabled: false, expectedMembershipId: fence },
  })
  if (r.oneofKind !== "joinGridRoom") throw new Error(`join answered ${r.oneofKind}`)
  return r.joinGridRoom
}
export const create = async (actor: Actor, spaceId: bigint, fence: string) => {
  const r = await call(actor, Method.CREATE_GRID_ROOM, {
    oneofKind: "createGridRoom", createGridRoom: { spaceId, microphoneEnabled: false, expectedMembershipId: fence },
  })
  if (r.oneofKind !== "createGridRoom") throw new Error(`create answered ${r.oneofKind}`)
  return r.createGridRoom
}
export const moveHere = async (actor: Actor, callId: string, fence: string) => {
  const r = await call(actor, Method.MOVE_GRID_CALL_HERE, {
    oneofKind: "moveGridCallHere", moveGridCallHere: { callId, expectedMembershipId: fence },
  })
  if (r.oneofKind !== "moveGridCallHere") throw new Error(`move answered ${r.oneofKind}`)
  return r.moveGridCallHere
}
export const home = async (actor: Actor) => {
  const r = await call(actor, Method.GET_GRID_HOME, { oneofKind: "getGridHome", getGridHome: {} })
  if (r.oneofKind !== "getGridHome") throw new Error(`home answered ${r.oneofKind}`)
  return r.getGridHome
}
export const grid = async (actor: Actor, spaceId: bigint) => {
  const r = await call(actor, Method.GET_GRID, { oneofKind: "getGrid", getGrid: { spaceId } })
  if (r.oneofKind !== "getGrid") throw new Error(`grid answered ${r.oneofKind}`)
  return r.getGrid.grid!
}
export const leave = (actor: Actor, roomId: bigint, fence: string) =>
  call(actor, Method.LEAVE_GRID_ROOM, { oneofKind: "leaveGridRoom", leaveGridRoom: { expectedRoomId: roomId, expectedMembershipId: fence } })
export const prepare = async (actor: Actor, roomId: bigint, generation: number, fence: string) => {
  const r = await call(actor, Method.PREPARE_GRID_CONNECTION, {
    oneofKind: "prepareGridConnection", prepareGridConnection: { roomId, generation, expectedMembershipId: fence },
  })
  if (r.oneofKind !== "prepareGridConnection") throw new Error(`prepare answered ${r.oneofKind}`)
  return r.prepareGridConnection
}
export const title = (actor: Actor, roomId: bigint, text: string) =>
  call(actor, Method.SET_GRID_ROOM_TITLE, { oneofKind: "setGridRoomTitle", setGridRoomTitle: { roomId, title: text } })
export const ownRoom = (grids: { rooms: { id: bigint; avatars: { ownedByCurrentSession: boolean }[] }[] }[]) =>
  grids.flatMap((g) => g.rooms).find((r) => r.avatars.some((a) => a.ownedByCurrentSession))?.id
