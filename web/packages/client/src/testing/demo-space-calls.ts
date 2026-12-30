import {
  Member_Role,
  RpcError_Code,
  type Member,
  type RpcCall,
  type RpcResult,
  type Space,
  type SpaceMemberRole,
  type Update,
  type UserGroup,
} from "@inline-chat/protocol/core"
import type { DemoAccount } from "./demo-account"
import { badRequest, fail } from "./demo-answers"
import type { DemoMember } from "./demo-people"
import type { DemoServerModel } from "./demo-server-model"
import type { RpcOutcome } from "./server-model"

/**
 * Spaces: who is in them and with which role, joining, inviting and leaving,
 * and user groups. The rules are those of `server/src/functions/space.*.ts`
 * and its user groups.
 */

type SpaceRecord = {
  id: bigint
  name: string
  handle?: string
  isPublic?: boolean
  /** The account made it. */
  creator: boolean
  date: number
  /** The token of its invite link, while there is one. */
  invite?: string
  /** Everybody in it, in the order they joined. */
  members: Map<bigint, DemoMember>
  deleted?: boolean
}

type GroupRecord = {
  id: bigint
  spaceId: bigint
  name: string
  description?: string
  userIds: bigint[]
  date: number
  /** Private threads it is part of, and since when. */
  threads: Map<bigint, number>
  deleted?: boolean
}

type PersistedMember = { userId: string; role: Member_Role; date: number; id?: string; limited?: boolean }

export type DemoPersistedSpaces = {
  spaces: Array<
    Omit<SpaceRecord, "id" | "members"> & { id: string; members: PersistedMember[]; seq: number }
  >
  groups: Array<Omit<GroupRecord, "id" | "spaceId" | "userIds" | "threads"> & { id: string; spaceId: string; userIds: string[]; threads: Array<[string, number]> }>
}

const DAY = 24 * 60 * 60
const INVITE_DAYS = 30
const MAX_GROUP_MEMBERS = 25

const adminRequired = () => fail(RpcError_Code.SPACE_ADMIN_REQUIRED, "Space admin is required for this action")
const ownerRequired = () => fail(RpcError_Code.SPACE_OWNER_REQUIRED, "Space owner is required for this action")
const noSpace = () => fail(RpcError_Code.SPACE_ID_INVALID, "Space ID is invalid")

export class DemoSpaceCalls {
  private readonly records = new Map<bigint, SpaceRecord>()
  private readonly groups = new Map<bigint, GroupRecord>()
  /** Spaces that are not as seeded any more. */
  private readonly touched = new Set<bigint>()

  constructor(
    private readonly model: DemoServerModel,
    account: DemoAccount,
  ) {
    account.spaces.forEach((space, index) => {
      this.records.set(space.id, {
        id: space.id,
        name: space.name,
        ...(space.handle ? { handle: space.handle, isPublic: true } : {}),
        ...(space.invite ? { invite: space.invite } : {}),
        creator: index === 0,
        date: account.anchor - 400 * DAY,
        members: new Map(space.members.map((member) => [member.userId, { ...member }])),
      })
    })
    for (const group of account.groups ?? []) {
      this.groups.set(group.id, { ...group, date: account.anchor - 100 * DAY, threads: new Map(group.threads.map((chatId) => [chatId, account.anchor - 100 * DAY])) })
    }
    for (const space of this.joined()) model.addSpace(space.id, space.name)
  }

  // ---- What the rest of the model asks ------------------------------------------------

  /** The spaces the account is in. */
  joined(): SpaceRecord[] {
    return Array.from(this.records.values()).filter((space) => !space.deleted && space.members.has(this.model.selfUserId))
  }

  roster(spaceId: bigint): ReadonlyMap<bigint, DemoMember> {
    return this.records.get(spaceId)?.members ?? new Map()
  }

  hasHandle(handle: string): boolean {
    return Array.from(this.records.values()).some((space) => !space.deleted && space.handle?.toLowerCase() === handle)
  }

  /** The account is an owner or an admin of the space. */
  manages(spaceId: bigint | undefined): boolean {
    const role = spaceId != null ? this.records.get(spaceId)?.members.get(this.model.selfUserId)?.role : undefined
    return role === Member_Role.OWNER || role === Member_Role.ADMIN
  }

  encodeSpaces(): Space[] {
    return this.joined().map((space) => this.encodeSpace(space))
  }

  groupsIn(chatId: bigint): Array<{ group: GroupRecord; date: number }> {
    return Array.from(this.groups.values()).flatMap((group) => {
      const date = group.deleted ? undefined : group.threads.get(chatId)
      return date != null ? [{ group, date }] : []
    })
  }

  group(id: bigint): GroupRecord | undefined {
    const group = this.groups.get(id)
    return group && !group.deleted && this.isMember(group.spaceId) ? group : undefined
  }

  encodeGroup(group: GroupRecord): UserGroup {
    return {
      id: group.id,
      spaceId: group.spaceId,
      name: group.name,
      ...(group.description ? { description: group.description } : {}),
      memberCount: group.userIds.length,
      userIds: group.userIds,
      currentUserIsMember: group.userIds.includes(this.model.selfUserId),
      date: BigInt(group.date),
    }
  }

  setGroupInThread(group: GroupRecord, chatId: bigint, date: number | undefined) {
    if (date == null) group.threads.delete(chatId)
    else group.threads.set(chatId, date)
    this.changed(group.spaceId)
  }

  // ---- Calls -------------------------------------------------------------------------

  answer(sessionId: number, input: RpcCall["input"]): RpcOutcome | undefined {
    const self = this.model.selfUserId
    switch (input.oneofKind) {
      case "getSpaces":
        return { result: { oneofKind: "getSpaces", getSpaces: { spaces: this.encodeSpaces() } } }
      case "getSpace": {
        const space = this.mine(input.getSpace.spaceId)
        if (!space) return noSpace()
        const membership = this.encodeMember(space, space.members.get(self)!)
        return { result: { oneofKind: "getSpace", getSpace: { space: this.encodeSpace(space), membership } } }
      }
      case "getSpaceMembers": {
        const space = this.mine(input.getSpaceMembers.spaceId)
        if (!space) return noSpace()
        const members = Array.from(space.members.values())
        return {
          result: {
            oneofKind: "getSpaceMembers",
            getSpaceMembers: {
              members: members.map((member) => this.encodeMember(space, member)),
              users: members.flatMap((member) => this.model.encodeDemoUser(member.userId) ?? []),
              seq: this.model.bucketSeq(`space:${space.id}`),
            },
          },
        }
      }
      case "createSpace":
        return this.create(sessionId, input.createSpace.name.trim())
      case "leaveSpace": {
        const space = this.mine(input.leaveSpace.spaceId)
        if (!space) return noSpace()
        const owners = Array.from(space.members.values()).filter((member) => member.role === Member_Role.OWNER)
        if (owners.length === 1 && owners[0]!.userId === self) {
          return badRequest("You are the only owner of this space. Delete the space instead of leaving it.")
        }
        const memberId = this.memberId(space, space.members.get(self)!)
        const lost = this.model.chatsOfSpace(space.id)
        this.remove(space, self)
        this.model.spaces.delete(space.id)
        this.model.record({ oneofKind: "spaceMemberDelete", spaceMemberDelete: { spaceId: space.id, userId: self, memberId } })
        this.model.push([live({ oneofKind: "spaceMemberDelete", spaceMemberDelete: { spaceId: space.id, userId: self, memberId } })], "durable", sessionId)
        this.removedFrom(lost, sessionId)
        this.changed(space.id)
        return { result: { oneofKind: "leaveSpace", leaveSpace: {} } }
      }
      case "deleteSpace": {
        const space = this.mine(input.deleteSpace.spaceId)
        if (!space) return noSpace()
        if (space.members.get(self)?.role !== Member_Role.OWNER) return badRequest("You must be the creator of space for this action")
        const lost = this.model.chatsOfSpace(space.id)
        space.deleted = true
        this.model.spaces.delete(space.id)
        this.model.record({ oneofKind: "spaceMemberDelete", spaceMemberDelete: { spaceId: space.id, userId: self } })
        this.model.push([live({ oneofKind: "spaceMemberDelete", spaceMemberDelete: { spaceId: space.id, userId: self } })], "durable", sessionId)
        for (const chatId of lost) this.model.dropChat(chatId)
        this.changed(space.id)
        return { result: { oneofKind: "deleteSpace", deleteSpace: {} } }
      }
      case "joinSpaceByInviteToken": {
        const token = input.joinSpaceByInviteToken.token.trim()
        const space = Array.from(this.records.values()).find((entry) => !entry.deleted && token !== "" && entry.invite === token)
        if (!space) return fail(RpcError_Code.SPACE_INVITE_INVALID, "Space invite is invalid or expired")
        return { result: { oneofKind: "joinSpaceByInviteToken", joinSpaceByInviteToken: this.join(space) } }
      }
      case "joinPublicSpace": {
        const handle = input.joinPublicSpace.handle.trim().replace(/^@/, "").toLowerCase()
        if (!/^[a-z0-9][a-z0-9_-]+$/.test(handle)) return badRequest("handle")
        const space = Array.from(this.records.values()).find((entry) => !entry.deleted && entry.isPublic && entry.handle?.toLowerCase() === handle)
        if (!space) return noSpace()
        return { result: { oneofKind: "joinPublicSpace", joinPublicSpace: this.join(space) } }
      }
      case "getSpaceInviteLink": {
        const space = this.mine(input.getSpaceInviteLink.spaceId)
        if (!this.manages(space?.id)) return adminRequired()
        return { result: { oneofKind: "getSpaceInviteLink", getSpaceInviteLink: { ...this.inviteLink(space!) } } }
      }
      case "setSpaceInviteLinkEnabled": {
        const { spaceId, enabled } = input.setSpaceInviteLinkEnabled
        const space = this.mine(spaceId)
        if (!space || !this.manages(space.id)) return adminRequired()
        if (!enabled) delete space.invite
        else space.invite ??= `demo-${this.model.freeId().toString(36)}`
        this.changed(space.id)
        return { result: { oneofKind: "setSpaceInviteLinkEnabled", setSpaceInviteLinkEnabled: { ...this.inviteLink(space) } } }
      }
      case "inviteToSpace":
        return this.invite(sessionId, input.inviteToSpace)
      case "updateMemberAccess": {
        const { spaceId, userId, role } = input.updateMemberAccess
        const space = this.mine(spaceId)
        if (!space || !this.manages(spaceId)) return adminRequired()
        const member = space.members.get(userId)
        if (!member) return fail(RpcError_Code.USER_ID_INVALID, "User ID is invalid")
        if (member.role === Member_Role.OWNER) return ownerRequired()
        this.setRole(member, role)
        const encoded = this.encodeMember(space, member)
        const update = this.model.recordInSpace(spaceId, { oneofKind: "spaceMemberUpdate", spaceMemberUpdate: { member: encoded } })
        this.model.push([update], "durable", sessionId)
        this.changed(spaceId)
        return { result: { oneofKind: "updateMemberAccess", updateMemberAccess: { updates: [update] } } }
      }
      case "deleteMember": {
        const { spaceId, userId } = input.deleteMember
        const space = this.mine(spaceId)
        if (!space) return noSpace()
        if (!this.manages(spaceId)) return adminRequired()
        const member = space.members.get(userId)
        if (!member) return badRequest("User is not a member of the space")
        if (member.role === Member_Role.OWNER && space.members.get(self)?.role !== Member_Role.OWNER) return ownerRequired()
        const memberId = this.memberId(space, member)
        this.remove(space, userId)
        const update = this.model.recordInSpace(spaceId, { oneofKind: "spaceMemberDelete", spaceMemberDelete: { spaceId, userId, memberId } })
        this.model.push([update], "durable", sessionId)
        this.changed(spaceId)
        return { result: { oneofKind: "deleteMember", deleteMember: { updates: [update] } } }
      }
      case "getUserGroups": {
        const space = this.mine(input.getUserGroups.spaceId)
        if (!space) return noSpace()
        const ownOnly = space.isPublic === true && !this.manages(space.id)
        const groups = Array.from(this.groups.values())
          .filter((group) => !group.deleted && group.spaceId === space.id && (!ownOnly || group.userIds.includes(self)))
          .sort((left, right) => left.name.localeCompare(right.name))
        const users = [...new Set(groups.flatMap((group) => group.userIds))].flatMap((userId) => this.model.encodeDemoUser(userId) ?? [])
        return { result: { oneofKind: "getUserGroups", getUserGroups: { groups: groups.map((group) => this.encodeGroup(group)), users } } }
      }
      case "createUserGroup":
      case "updateUserGroup":
        return this.saveGroup(input)
      case "deleteUserGroup": {
        const group = this.group(input.deleteUserGroup.groupId)
        if (!group) return badRequest("User group not found")
        if (!this.manages(group.spaceId)) return adminRequired()
        if (group.threads.size > 0) return badRequest("User group is used by one or more threads")
        group.deleted = true
        this.changed(group.spaceId)
        return { result: { oneofKind: "deleteUserGroup", deleteUserGroup: {} } }
      }
      default:
        return undefined
    }
  }

  // ---- Steps -------------------------------------------------------------------------

  private isMember(spaceId: bigint) {
    return this.mine(spaceId) != null
  }

  private mine(spaceId: bigint): SpaceRecord | undefined {
    const space = this.records.get(spaceId)
    return space && !space.deleted && space.members.has(this.model.selfUserId) ? space : undefined
  }

  private create(sessionId: number, name: string): RpcOutcome {
    if (!name) return badRequest("name")
    const { model } = this
    const id = model.freeId()
    const member: DemoMember = { userId: model.selfUserId, role: Member_Role.OWNER, date: model.now(), id: model.freeId() }
    const space: SpaceRecord = { id, name, creator: true, date: model.now(), members: new Map([[member.userId, member]]) }
    this.records.set(id, space)
    model.addSpace(id, name)
    this.changed(id)
    // Everybody in the space shares one thread named after it.
    const chat = model.makeThread({ title: name, spaceId: id, isPublic: true, participants: [], dialog: { open: true, order: model.nextOrder() } })
    const value = { space: this.encodeSpace(space), member: this.encodeMember(space, member), chat: model.encodeDemoChat(chat), dialog: model.encodeDemoDialog(chat) }
    model.push(
      [
        model.record({ oneofKind: "joinSpace", joinSpace: { space: value.space, member: value.member } }),
        model.record({ oneofKind: "userAddedToChat", userAddedToChat: { chatId: chat.id } }),
        model.record({ oneofKind: "chatOpen", chatOpen: { chat: value.chat, dialog: value.dialog } }),
      ],
      "durable",
      sessionId,
    )
    return { result: { oneofKind: "createSpace", createSpace: value } }
  }

  /** The account joins: the space and its threads reach every device of it. */
  private join(space: SpaceRecord) {
    const { model } = this
    const existing = space.members.get(model.selfUserId)
    if (existing) return { space: this.encodeSpace(space), member: this.encodeMember(space, existing), alreadyMember: true }
    const member: DemoMember = { userId: model.selfUserId, role: Member_Role.MEMBER, date: model.now(), id: model.freeId() }
    space.members.set(member.userId, member)
    model.addSpace(space.id, space.name)
    const encoded = this.encodeMember(space, member)
    const added = model.recordInSpace(space.id, { oneofKind: "spaceMemberAdd", spaceMemberAdd: { member: encoded, user: model.encodeDemoUser(member.userId)! } })
    model.push(
      [
        model.record({ oneofKind: "joinSpace", joinSpace: { space: this.encodeSpace(space), member: encoded } }),
        ...model.chatsOfSpace(space.id).map((chatId) => model.record({ oneofKind: "userAddedToChat", userAddedToChat: { chatId } })),
        added,
      ],
      "durable",
    )
    this.changed(space.id)
    return { space: this.encodeSpace(space), member: encoded, alreadyMember: false }
  }

  private invite(sessionId: number, input: Extract<RpcCall["input"], { oneofKind: "inviteToSpace" }>["inviteToSpace"]): RpcOutcome {
    const { model } = this
    const space = this.mine(input.spaceId)
    if (!space) return noSpace()
    const admin = input.role?.role.oneofKind === "admin"
    if (!this.manages(space.id) && (!space.isPublic || admin)) return adminRequired()
    let userId: bigint
    if (input.via.oneofKind === "userId") {
      userId = input.via.userId
      if (!model.demoUser(userId)) return fail(RpcError_Code.USER_ID_INVALID, "User ID is invalid")
    } else if (input.via.oneofKind === "email") {
      const email = input.via.email.trim().toLowerCase()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(RpcError_Code.EMAIL_INVALID, "Email is invalid")
      userId = model.accountCalls.invite(email)
    } else {
      return badRequest("invite")
    }
    if (space.members.has(userId)) return fail(RpcError_Code.USER_ALREADY_MEMBER, "User is already a member")
    const member: DemoMember = { userId, role: Member_Role.MEMBER, date: model.now(), id: model.freeId() }
    this.setRole(member, input.role)
    space.members.set(userId, member)
    const encoded = this.encodeMember(space, member)
    const user = model.encodeDemoUser(userId)!
    const update = model.recordInSpace(space.id, { oneofKind: "spaceMemberAdd", spaceMemberAdd: { member: encoded, user } })
    model.push([update], "durable", sessionId)
    this.changed(space.id)
    return { result: { oneofKind: "inviteToSpace", inviteToSpace: { user, member: encoded } } }
  }

  private saveGroup(input: Extract<RpcCall["input"], { oneofKind: "createUserGroup" | "updateUserGroup" }>): RpcOutcome {
    const { model } = this
    const value = input.oneofKind === "createUserGroup" ? input.createUserGroup : input.updateUserGroup
    const existing = input.oneofKind === "updateUserGroup" ? this.group(input.updateUserGroup.groupId) : undefined
    const spaceId = input.oneofKind === "createUserGroup" ? input.createUserGroup.spaceId : existing?.spaceId
    if (spaceId == null) return badRequest("User group not found")
    if (!this.manages(spaceId)) return adminRequired()
    const name = value.name.trim()
    const description = value.description?.trim()
    const userIds = Array.from(new Set(value.userIds))
    if (!name || name.length > 80 || (description?.length ?? 0) > 500 || userIds.length > MAX_GROUP_MEMBERS) return badRequest("User group")
    const roster = this.roster(spaceId)
    if (!userIds.every((userId) => roster.has(userId))) return fail(RpcError_Code.USER_ID_INVALID, "User ID is invalid")
    const group: GroupRecord = {
      id: existing?.id ?? model.freeId(),
      spaceId,
      name,
      ...(description ? { description } : {}),
      userIds,
      date: existing?.date ?? model.now(),
      threads: existing?.threads ?? new Map(),
    }
    this.groups.set(group.id, group)
    this.changed(spaceId)
    const answer = { group: this.encodeGroup(group), users: userIds.flatMap((userId) => model.encodeDemoUser(userId) ?? []) }
    return input.oneofKind === "createUserGroup"
      ? { result: { oneofKind: "createUserGroup", createUserGroup: answer } }
      : { result: { oneofKind: "updateUserGroup", updateUserGroup: answer } }
  }

  /** Somebody is out of a space: out of its groups as well, and so of its private threads. */
  private remove(space: SpaceRecord, userId: bigint) {
    space.members.delete(userId)
    for (const group of this.groups.values()) {
      if (group.spaceId === space.id) group.userIds = group.userIds.filter((id) => id !== userId)
    }
    this.model.leaveThreadsOf(space.id, userId)
  }

  private removedFrom(chatIds: bigint[], sessionId: number) {
    this.model.push(chatIds.map((chatId) => this.model.record({ oneofKind: "userRemovedFromChat", userRemovedFromChat: { chatId } })), "durable", sessionId)
  }

  private setRole(member: DemoMember, role: SpaceMemberRole | undefined) {
    const value = role?.role
    member.role = value?.oneofKind === "admin" ? Member_Role.ADMIN : Member_Role.MEMBER
    // Admins see every public thread.
    if (value?.oneofKind === "member" && !value.member.canAccessPublicChats) member.limited = true
    else delete member.limited
  }

  private inviteLink(space: SpaceRecord): { link?: { url: string; expiresAt?: bigint } } {
    if (!space.invite) return {}
    if (space.isPublic) return { link: { url: `https://inline.chat/s/${space.handle}` } }
    return { link: { url: `https://inline.chat/invite/${space.invite}`, expiresAt: BigInt(this.model.now() + INVITE_DAYS * DAY) } }
  }

  private encodeSpace(space: SpaceRecord): Space {
    return {
      id: space.id,
      name: space.name,
      creator: space.creator,
      date: BigInt(space.date),
      ...(space.isPublic ? { isPublic: true } : {}),
      ...(space.handle ? { handle: space.handle } : {}),
      seq: this.model.bucketSeq(`space:${space.id}`),
    }
  }

  /** A member's ID is one membership: who comes back has a later one. */
  private memberId(space: SpaceRecord, member: DemoMember) {
    return member.id ?? space.id * 100_000n + member.userId
  }

  private encodeMember(space: SpaceRecord, member: DemoMember): Member {
    return {
      id: this.memberId(space, member),
      spaceId: space.id,
      userId: member.userId,
      role: member.role,
      date: BigInt(member.date),
      canAccessPublicChats: !member.limited,
    }
  }

  // ---- Persistence -------------------------------------------------------------------

  private changed(spaceId: bigint) {
    this.touched.add(spaceId)
    this.model.noteChange()
  }

  persisted(): DemoPersistedSpaces | undefined {
    if (this.touched.size === 0) return undefined
    const touched = <T extends { spaceId: bigint } | { id: bigint }>(entry: T) => this.touched.has("spaceId" in entry ? entry.spaceId : entry.id)
    return {
      spaces: Array.from(this.records.values())
        .filter(touched)
        .map(({ id, members, ...space }) => ({
          ...space,
          id: String(id),
          seq: this.model.bucketSeq(`space:${id}`),
          members: Array.from(members.values(), ({ userId, id: memberId, ...member }) => ({
            ...member,
            userId: String(userId),
            ...(memberId != null ? { id: String(memberId) } : {}),
          })),
        })),
      groups: Array.from(this.groups.values())
        .filter(touched)
        .map(({ id, spaceId, userIds, threads, ...group }) => ({
          ...group,
          id: String(id),
          spaceId: String(spaceId),
          userIds: userIds.map(String),
          threads: Array.from(threads, ([chatId, date]) => [String(chatId), date] as [string, number]),
        })),
    }
  }

  restore(state: DemoPersistedSpaces) {
    for (const { id: savedId, members, seq, ...space } of state.spaces) {
      const id = BigInt(savedId)
      this.touched.add(id)
      this.records.set(id, {
        ...space,
        id,
        members: new Map(
          members.map(({ userId, id: memberId, ...member }) => [
            BigInt(userId),
            { ...member, userId: BigInt(userId), ...(memberId != null ? { id: BigInt(memberId) } : {}) },
          ]),
        ),
      })
      this.model.spaces.delete(id)
      if (this.isMember(id)) this.model.addSpace(id, space.name)
      if (seq > 0) this.model.setBucketHead(`space:${id}`, seq, this.model.now())
    }
    for (const { id, spaceId, userIds, threads, ...group } of state.groups) {
      this.groups.set(BigInt(id), {
        ...group,
        id: BigInt(id),
        spaceId: BigInt(spaceId),
        userIds: userIds.map(BigInt),
        threads: new Map(threads.map(([chatId, date]) => [BigInt(chatId), date])),
      })
    }
  }
}

const live = (update: Update["update"]): Update => ({ update })

export type DemoGroupParticipants = Pick<NonNullable<Extract<RpcResult["result"], { oneofKind: "getChatParticipants" }>["getChatParticipants"]>, "groupParticipants" | "groups">

const isId = (value: unknown) => typeof value === "string" && /^\d+$/.test(value)

export const isDemoPersistedSpaces = (value: unknown): value is DemoPersistedSpaces => {
  if (value == null || typeof value !== "object") return false
  const { spaces, groups } = value as Partial<DemoPersistedSpaces>
  return (
    Array.isArray(spaces) &&
    spaces.every((space) => space != null && isId(space.id) && typeof space.name === "string" && typeof space.seq === "number" && Array.isArray(space.members) && space.members.every((member) => isId(member?.userId))) &&
    Array.isArray(groups) &&
    groups.every((group) => group != null && isId(group.id) && isId(group.spaceId) && Array.isArray(group.userIds) && group.userIds.every(isId) && Array.isArray(group.threads))
  )
}
