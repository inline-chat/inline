import {
  RpcError_Code,
  type AccountSession,
  type BotCommand,
  type RpcCall,
  type User,
} from "@inline-chat/protocol/core"
import { badRequest, fail } from "./demo-answers"
import { demoAvatarDataUrl, mixSeed } from "./demo-bytes"
import type { DemoUser } from "./demo-people"
import type { DemoServerModel } from "./demo-server-model"
import type { RpcOutcome } from "./server-model"

/**
 * What the account's own pages ask for: who it is (name, username, bio,
 * photo), the devices it is signed in on, and its bots. The rules are those of
 * `server/src/functions` (`user.*.ts`, `bot.*.ts`, `createBot.ts`).
 */

/** People as they are now, where that is not as seeded: the account's own profile, its bots, people invited by email. */
type Person = Omit<DemoUser, "id">

export type DemoPersistedAccount = {
  people?: Array<[id: string, person: Person]>
  /** Sessions signed out from here. */
  revoked?: string[]
  /** How often a bot's token was made anew. */
  rotated?: Array<[botUserId: string, times: number]>
}

const DAY = 24 * 60 * 60

/** What the agent answers to, offered while a message starts with "/". */
const AGENT_COMMANDS: BotCommand[] = [
  { command: "summary", description: "Sum up this chat", sortOrder: 1 },
  { command: "todo", description: "List what is still open", sortOrder: 2 },
  { command: "draft", description: "Write a first draft", argsHint: "[what about]", sortOrder: 3 },
  { command: "ask", description: "Ask about this chat", argsHint: "<question>", sortOrder: 4 },
]

const USERNAME = /^[A-Za-z0-9][A-Za-z0-9_]*[A-Za-z0-9]$/
const BOT_USERNAME = /bot$/i

/** `normalizeUsername`: no "@", an address up to its "@", anything else than letters and digits as one "_". */
const normalizeUsername = (value: string) =>
  value.trim().replace(/^@+/, "").split("@")[0]!.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "")

const validUsername = (username: string) => username.length >= 2 && username.length <= 64 && USERNAME.test(username)

export class DemoAccountCalls {
  private readonly people = new Map<bigint, Person>()
  private readonly revoked = new Set<string>()
  private readonly rotated = new Map<bigint, number>()
  private readonly avatars = new Map<bigint, string>()

  constructor(
    private readonly model: DemoServerModel,
    private readonly self: Person,
  ) {}

  answer(sessionId: number, input: RpcCall["input"]): RpcOutcome | undefined {
    switch (input.oneofKind) {
      case "getMe":
        return { result: { oneofKind: "getMe", getMe: { user: this.encode(this.model.selfUserId)! } } }
      case "logOut":
        // The session ends on the client; the demo server has nothing to revoke.
        return { result: { oneofKind: "logOut", logOut: { loggedOut: true } } }
      case "getSessions":
        return { result: { oneofKind: "getSessions", getSessions: { sessions: this.sessions() } } }
      case "revokeSession": {
        const id = input.revokeSession.sessionId
        const session = this.allSessions().find((entry) => entry.id === id)
        if (!session || session.current) return badRequest("session")
        const alreadyRevoked = this.revoked.has(String(id))
        this.revoked.add(String(id))
        this.model.noteChange()
        return { result: { oneofKind: "revokeSession", revokeSession: { revoked: true, alreadyRevoked } } }
      }
      case "changeUsername": {
        const username = input.changeUsername.username.trim()
        const next = normalizeUsername(username)
        if (username) {
          const refused = this.refuseUsername(next, this.model.selfUserId)
          if (refused) return refused
        }
        return { result: { oneofKind: "changeUsername", changeUsername: this.changeSelf(sessionId, { username: next || undefined }) } }
      }
      case "updateProfile": {
        const { firstName, lastName, bio } = input.updateProfile
        if (firstName !== undefined && !firstName.trim()) return fail(RpcError_Code.FIRST_NAME_INVALID, "First name is invalid")
        const change: Partial<Person> = {
          ...(firstName !== undefined ? { firstName: firstName.trim() } : {}),
          ...(lastName !== undefined ? { lastName: lastName.trim() || undefined } : {}),
          ...(bio !== undefined ? { bio: bio.trim() || undefined } : {}),
        }
        const changed = Object.keys(change).length > 0
        const updateProfile = changed ? this.changeSelf(sessionId, change) : { user: this.encode(this.model.selfUserId)!, updates: [] }
        return { result: { oneofKind: "updateProfile", updateProfile } }
      }
      case "setProfilePhoto": {
        const { fileUniqueId } = input.setProfilePhoto
        const photo = fileUniqueId ? this.photo(fileUniqueId) : undefined
        if (fileUniqueId && !photo) return badRequest("photo")
        return { result: { oneofKind: "setProfilePhoto", setProfilePhoto: this.changeSelf(sessionId, { avatar: false, photo }) } }
      }
      case "listBots":
        return { result: { oneofKind: "listBots", listBots: { bots: this.bots().flatMap((id) => this.encode(id) ?? []) } } }
      case "createBot":
        return this.createBot(input.createBot)
      case "updateBotProfile": {
        const { botUserId, name, username, photoFileUniqueId } = input.updateBotProfile
        const bot = this.ownBot(botUserId)
        if (!bot) return fail(RpcError_Code.USER_ID_INVALID, "bot")
        if (name !== undefined && !name.trim()) return badRequest("name")
        const next = username !== undefined ? normalizeUsername(username) : undefined
        const refused = next !== undefined ? (this.refuseUsername(next, botUserId) ?? (BOT_USERNAME.test(next) ? undefined : fail(RpcError_Code.USERNAME_INVALID, "Username is invalid"))) : undefined
        if (refused) return refused
        const photo = photoFileUniqueId ? this.photo(photoFileUniqueId) : undefined
        if (photoFileUniqueId && !photo) return badRequest("photo")
        this.set(botUserId, {
          ...bot,
          ...(name !== undefined ? { firstName: name.trim(), lastName: undefined } : {}),
          ...(next !== undefined ? { username: next } : {}),
          ...(photo ? { avatar: false, photo } : {}),
        })
        return { result: { oneofKind: "updateBotProfile", updateBotProfile: { bot: this.encode(botUserId)! } } }
      }
      case "deleteBot": {
        const { botUserId } = input.deleteBot
        const bot = this.ownBot(botUserId)
        if (!bot) return fail(RpcError_Code.USER_ID_INVALID, "bot")
        this.set(botUserId, { ...bot, username: undefined, deleted: true })
        return { result: { oneofKind: "deleteBot", deleteBot: { botUserId } } }
      }
      case "revealBotToken":
      case "rotateBotToken": {
        const botUserId = input.oneofKind === "revealBotToken" ? input.revealBotToken.botUserId : input.rotateBotToken.botUserId
        if (!this.ownBot(botUserId)) return fail(RpcError_Code.USER_ID_INVALID, "bot")
        if (input.oneofKind === "revealBotToken") {
          return { result: { oneofKind: "revealBotToken", revealBotToken: { token: this.token(botUserId) } } }
        }
        this.rotated.set(botUserId, (this.rotated.get(botUserId) ?? 0) + 1)
        this.model.noteChange()
        return { result: { oneofKind: "rotateBotToken", rotateBotToken: { token: this.token(botUserId) } } }
      }
      case "getPeerBotCommands": {
        const chat = this.model.chatOf(input.getPeerBotCommands.peerId)
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const agent = this.model.account.agentUserId
        const here = this.model.participantsOf(chat.id).some((entry) => entry.userId === agent) && !this.user(agent)?.deleted
        const bots = here ? [{ bot: this.encode(agent)!, commands: AGENT_COMMANDS }] : []
        return { result: { oneofKind: "getPeerBotCommands", getPeerBotCommands: { bots } } }
      }
      default:
        return undefined
    }
  }

  // ---- People ----------------------------------------------------------------------

  user(id: bigint): DemoUser | undefined {
    const person = this.people.get(id) ?? (id === this.model.selfUserId ? this.self : undefined)
    return person ? { id, ...person } : this.model.account.user(id)
  }

  /** Everybody but the account itself and those who are gone. */
  others(): DemoUser[] {
    const made = Array.from(this.people.keys()).filter((id) => id !== this.model.selfUserId && !this.model.account.user(id))
    return [...this.model.account.users.map((user) => user.id), ...made].flatMap((id) => {
      const user = this.user(id)
      return user && !user.deleted ? [user] : []
    })
  }

  /** Somebody invited by an address nobody here has: an account that is not set up yet. */
  invite(email: string): bigint {
    const known = Array.from(this.people).find(([, person]) => person.email === email)
    if (known) return known[0]
    const id = this.model.freeId()
    this.set(id, { firstName: email.split("@")[0]!, email, pending: true, avatar: false })
    return id
  }

  encode(id: bigint): User | undefined {
    const user = this.user(id)
    if (!user) return undefined
    const avatar = user.photo?.url ?? (user.avatar ? this.avatar(id) : undefined)
    return {
      id,
      firstName: user.firstName,
      ...(user.lastName ? { lastName: user.lastName } : {}),
      ...(user.username ? { username: user.username } : {}),
      ...(user.bio ? { bio: user.bio } : {}),
      ...(user.email ? { email: user.email } : {}),
      ...(user.timeZone ? { timeZone: user.timeZone } : {}),
      ...(user.pending ? { pendingSetup: true } : {}),
      min: id !== this.model.selfUserId,
      ...(user.bot ? { bot: true } : {}),
      ...(avatar
        ? { profilePhoto: { photoId: 5_000_000n + id, fileUniqueId: user.photo?.fileUniqueId ?? `avatar_${id}`, cdnUrl: avatar } }
        : {}),
    }
  }

  private avatar(id: bigint): string {
    let avatar = this.avatars.get(id)
    if (!avatar) {
      avatar = demoAvatarDataUrl(mixSeed(this.model.account.seed, 0x0a7a7a2, Number(id)))
      this.avatars.set(id, avatar)
    }
    return avatar
  }

  private set(id: bigint, person: Person | DemoUser) {
    const { id: _id, ...rest } = { id, ...person }
    this.people.set(id, rest)
    this.model.users.set(id, { id, firstName: rest.firstName })
    this.model.noteChange()
  }

  /** A change of the account's own profile, told to its other devices as `updatedUser`. */
  private changeSelf(sessionId: number, change: Partial<Person>) {
    this.set(this.model.selfUserId, { ...this.user(this.model.selfUserId)!, ...change })
    const user = this.encode(this.model.selfUserId)!
    const update = this.model.record({ oneofKind: "updatedUser", updatedUser: { user } })
    this.model.push([update], "durable", sessionId)
    return { user, updates: [update] }
  }

  /** People and spaces share one set of names. */
  private refuseUsername(username: string, owner: bigint): RpcOutcome | undefined {
    if (!validUsername(username)) return fail(RpcError_Code.USERNAME_INVALID, "Username is invalid")
    return this.taken(username, owner) ? fail(RpcError_Code.USERNAME_TAKEN, "Username is already taken") : undefined
  }

  private taken(username: string, owner?: bigint): boolean {
    const name = username.toLowerCase()
    const self = this.user(this.model.selfUserId)!
    return (
      [self, ...this.others()].some((user) => user.id !== owner && user.username?.toLowerCase() === name) ||
      this.model.spaceCalls.hasHandle(name)
    )
  }

  /** A photo the account uploaded, kept whole: its file does not outlive a reload. */
  private photo(fileUniqueId: string): Person["photo"] {
    const file = this.model.transfers.uploaded.get(fileUniqueId)
    if (!file || file.media.media.oneofKind !== "photo") return undefined
    let binary = ""
    for (let at = 0; at < file.bytes.length; at += 0x8000) binary += String.fromCharCode(...file.bytes.subarray(at, at + 0x8000))
    return { fileUniqueId, url: `data:${file.mimeType};base64,${btoa(binary)}` }
  }

  // ---- Bots ------------------------------------------------------------------------

  private bots(): bigint[] {
    return this.others().flatMap((user) => (user.mine ? [user.id] : []))
  }

  private ownBot(id: bigint): DemoUser | undefined {
    const user = this.user(id)
    return user?.bot && user.mine && !user.deleted ? user : undefined
  }

  private createBot(input: Extract<RpcCall["input"], { oneofKind: "createBot" }>["createBot"]): RpcOutcome {
    const name = input.name.trim()
    const username = normalizeUsername(input.username)
    if (!name || !validUsername(username) || !BOT_USERNAME.test(username) || this.taken(username)) return badRequest("bot")
    const id = this.model.freeId()
    this.set(id, { firstName: name, username, avatar: false, bot: true, mine: true })
    // Its direct message goes on top of the list of every device (`openBotChatForOwner`).
    const chat = this.model.startDirectChatWith(id)
    const open = { chat: this.model.encodeDemoChat(chat), dialog: this.model.encodeDemoDialog(chat), user: this.encode(id)! }
    this.model.push([this.model.record({ oneofKind: "chatOpen", chatOpen: open })], "durable")
    return { result: { oneofKind: "createBot", createBot: { bot: this.encode(id)!, token: this.token(id) } } }
  }

  private token(botUserId: bigint) {
    return `${botUserId}:demo-token-${(this.rotated.get(botUserId) ?? 0) + 1}`
  }

  // ---- Devices ---------------------------------------------------------------------

  private allSessions(): AccountSession[] {
    const now = this.model.now()
    const anchor = this.model.account.anchor
    const place = { city: "Lisbon", country: "Portugal", timezone: "Europe/Lisbon" }
    const session = (id: bigint, made: number, lastActive: number, rest: Pick<AccountSession, "clientType"> & Partial<AccountSession>): AccountSession => ({
      id,
      ...place,
      createdAt: BigInt(anchor - made * DAY),
      lastActiveAt: BigInt(lastActive),
      active: !this.revoked.has(String(id)),
      current: false,
      ...rest,
    })
    return [
      session(1n, 12, now, { clientType: "web", current: true }),
      session(2n, 210, anchor - 9 * 60, { clientType: "macos", deviceName: "MacBook Air", osVersion: "27.2", clientVersion: "0.9.4" }),
      session(3n, 180, anchor - 52 * 60, { clientType: "ios", deviceName: "iPhone", osVersion: "27.1", clientVersion: "0.9.4" }),
      session(4n, 96, anchor - 11 * DAY, { clientType: "ios", deviceName: "iPad", osVersion: "26.4", city: "Porto" }),
    ]
  }

  /** Those still signed in, the last used first. */
  private sessions(): AccountSession[] {
    return this.allSessions()
      .filter((session) => session.active)
      .sort((left, right) => Number(right.lastActiveAt - left.lastActiveAt))
  }

  // ---- Persistence -----------------------------------------------------------------

  persisted(): DemoPersistedAccount | undefined {
    if (this.people.size + this.revoked.size + this.rotated.size === 0) return undefined
    return {
      people: Array.from(this.people, ([id, person]) => [String(id), person]),
      revoked: Array.from(this.revoked),
      rotated: Array.from(this.rotated, ([id, times]) => [String(id), times]),
    }
  }

  restore(state: DemoPersistedAccount) {
    for (const [id, person] of state.people ?? []) {
      this.people.set(BigInt(id), person)
      this.model.users.set(BigInt(id), { id: BigInt(id), firstName: person.firstName })
    }
    for (const id of state.revoked ?? []) this.revoked.add(id)
    for (const [id, times] of state.rotated ?? []) this.rotated.set(BigInt(id), times)
  }
}

const isId = (value: unknown) => typeof value === "string" && /^\d+$/.test(value)

export const isDemoPersistedAccount = (value: unknown): value is DemoPersistedAccount => {
  if (value == null || typeof value !== "object") return false
  const { people, revoked, rotated } = value as Partial<DemoPersistedAccount>
  return (
    (people == null || (Array.isArray(people) && people.every((entry) => Array.isArray(entry) && isId(entry[0]) && typeof entry[1]?.firstName === "string"))) &&
    (revoked == null || (Array.isArray(revoked) && revoked.every(isId))) &&
    (rotated == null || (Array.isArray(rotated) && rotated.every((entry) => Array.isArray(entry) && isId(entry[0]) && typeof entry[1] === "number")))
  )
}
