import { Method, RpcError_Code, type UserGroup as ProtocolUserGroup } from "@inline-chat/protocol/core"
import type { RosterResource, UserGroupRow } from "@inline/core-protocol"
import { chatId, spaceId } from "@inline/ids"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DbObjectKind } from "../../database/models"
import { ModelHost } from "./model-host"

/**
 * A space's groups are the server's to say: nothing tells a device that one
 * was made, renamed or deleted, so they are asked for each time they are
 * needed, with what the device has shown meanwhile.
 */

const SPACE = 50n
const space = spaceId(SPACE)
const plan = chatId(10)

let mh: ModelHost
/** What the server has. */
let groups: ProtocolUserGroup[]
let inPlan: bigint[]
beforeEach(() => {
  groups = [group(900n, "Design", [2n]), group(901n, "Support", [3n])]
  inPlan = []
})
afterEach(() => mh.dispose())

const group = (id: bigint, name: string, userIds: bigint[]): ProtocolUserGroup => ({
  id,
  spaceId: SPACE,
  name,
  memberCount: userIds.length,
  userIds,
  currentUserIsMember: false,
  date: 7n,
})

const boot = async (options: { online?: boolean; isPublic?: boolean } = {}) => {
  mh = new ModelHost()
  mh.model.addUser(2n, "Ada")
  mh.model.addUser(3n, "Bo")
  mh.model.addSpace(SPACE, "Work")
  mh.model.addChat({ id: 10n, title: "Plan", participants: [2n], spaceId: SPACE })
  mh.respond = (_method, input) => {
    switch (input.oneofKind) {
      case "getUserGroups":
        return { result: { oneofKind: "getUserGroups", getUserGroups: { groups: [...groups], users: [] } } }
      case "getChatParticipants":
        return {
          result: {
            oneofKind: "getChatParticipants",
            getChatParticipants: {
              participants: [{ userId: 1n, date: 5n }],
              users: [],
              groupParticipants: inPlan.map((groupId) => ({ groupId, date: 7n })),
              groups: [group(900n, "Design", [2n]), group(901n, "Support", [3n])].filter(({ id }) => inPlan.includes(id)),
            },
          },
        }
      case "createUserGroup": {
        const made = group(902n, input.createUserGroup.name, input.createUserGroup.userIds)
        groups = [...groups, made]
        return { result: { oneofKind: "createUserGroup", createUserGroup: { group: made, users: [] } } }
      }
      default:
        return undefined
    }
  }
  await mh.seedDisk([{ kind: DbObjectKind.Space, id: space, name: "Work", creator: true, date: 1, isPublic: options.isPublic ?? false }])
  await mh.start(options)
}

const open = (sub: number) => mh.ui.subscribeTo(sub, { kind: "userGroups", spaceId: space })
const names = (sub: number) => (mh.ui.rows(sub) as UserGroupRow[]).map((row) => row.name)
const state = (sub: number) => mh.ui.state.resources.get(sub) as RosterResource | undefined
const answered = (sub: number) => mh.until(() => state(sub)?.complete === true && !state(sub)!.loading, "the groups")
const asked = () => mh.model.rpcLog.filter(({ method }) => method === Method.GET_USER_GROUPS).length

describe("a space's groups", () => {
  it("are asked for when they are listed, and not said to be all before the answer", async () => {
    await boot()
    const answer = mh.late("getUserGroups")
    open(2)
    await mh.until(answer.held, "asked")
    expect(state(2)).toMatchObject({ complete: false, loading: true })
    await answer.arrive()
    await answered(2)
    expect(names(2)).toEqual(["Design", "Support"])
  })

  it("are whole when there is none", async () => {
    groups = []
    await boot()
    open(2)
    await answered(2)
    expect(names(2)).toEqual([])
  })

  it("show from the device the next time, offline too, and are asked for again when it is back", async () => {
    await boot()
    open(2)
    await answered(2)
    await mh.stop()
    groups = [group(901n, "Support", [3n])]
    await mh.start({ online: false })
    open(2)
    await mh.until(() => names(2).length > 0, "from the device")
    expect(names(2)).toEqual(["Design", "Support"])
    expect(state(2)!.complete).toBe(true)
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.until(() => names(2).length === 1, "the deleted one gone")
    expect(names(2)).toEqual(["Support"])
  })

  it("are asked for again each time they are opened, once for two lists that open together", async () => {
    await boot()
    open(2)
    open(3)
    await answered(3)
    expect(asked()).toBe(1)
    groups = [group(900n, "Designers", [2n, 3n])]
    open(4)
    await mh.until(() => names(4).join() === "Designers", "renamed, and one gone")
    expect(names(2)).toEqual(["Designers"])
    expect(asked()).toBe(2)
  })

  it("could not be had: said, with what the device has, and asked for again by the next list", async () => {
    await boot()
    let failing = true
    mh.fail = (input) => (failing && input.oneofKind === "getUserGroups" ? RpcError_Code.INTERNAL_ERROR : undefined)
    open(2)
    await mh.until(() => state(2)?.failed === true, "failed")
    expect(state(2)!.complete).toBe(false)
    failing = false
    open(3)
    await answered(3)
    expect(names(2)).toEqual(["Design", "Support"])
  })

  it("keep one made here while an older answer was on its way", async () => {
    await boot()
    const answer = mh.late("getUserGroups")
    open(2)
    await mh.until(answer.held, "asked")
    mh.intent("tx", { kind: "createUserGroup", spaceId: space, name: "Writers", userIds: [] })
    await mh.final("tx")
    await answer.arrive()
    await answered(2)
    expect(names(2)).toEqual(["Design", "Support", "Writers"])
  })

  it("leave a chat's group in the chat when the server does not list it (a public space shows only one's own)", async () => {
    inPlan = [900n]
    groups = [group(901n, "Support", [3n])]
    await boot({ isPublic: true })
    // Whichever comes first: the chat's groups, or the space's.
    mh.ui.subscribeTo(3, { kind: "chatParticipants", chatId: plan })
    await mh.until(() => state(3)?.complete === true, "people")
    open(2)
    await answered(2)
    expect(names(2)).toEqual(["Support"])
    expect(mh.ui.rows(3)[0]).toMatchObject({ kind: "userGroup", name: "Design" })
  })

  it("do not take in one that comes with a chat of a public space after them", async () => {
    inPlan = [900n]
    groups = [group(901n, "Support", [3n])]
    await boot({ isPublic: true })
    open(2)
    await answered(2)
    mh.ui.subscribeTo(3, { kind: "chatParticipants", chatId: plan })
    await mh.until(() => state(3)?.complete === true, "people")
    expect(mh.ui.rows(3)[0]).toMatchObject({ kind: "userGroup", name: "Design" })
    expect(names(2)).toEqual(["Support"])
  })
})
