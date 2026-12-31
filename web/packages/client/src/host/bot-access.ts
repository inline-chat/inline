/**
 * Whether the viewer may message a bot (`GET_AGENT_ACCESS`), after the Mac's
 * `AgentGrants.swift` and `BotAccessPresentation.swift`. The server says, for
 * the bot of a direct chat that is on screen: each time the chat is opened, on
 * each connection, and when an update says that somebody's access changed (who
 * is in a space or a group that has access is the server's to know).
 *
 * Only a clear no is kept, on the bot's own row, so that the chat's first
 * frame has it. A bot that is open to everyone comes with no operations and
 * may be messaged; one that the answer leaves out was deleted.
 */
import { AgentGrantOperation, type AgentAccess, type Update } from "@inline-chat/protocol/core"
import { userId as makeUserId, type UserID } from "@inline/ids"
import type { User } from "../database/models"

/** The server takes this many bots at once. */
export const MAX_BOTS_ASKED = 200

export type BotAccessOptions = {
  ask: (botUserIds: readonly UserID[]) => Promise<readonly AgentAccess[]>
  /** The server answered: undefined when the bot may be messaged. */
  onAnswer: (botUserId: UserID, noAccess: User["noAccess"]) => void
  online: () => boolean
}

export class BotAccessStore {
  /** The bots of the chats that were on screen, with how often each was asked about. */
  private readonly rounds = new Map<UserID, number>()
  /** Those the next `want` asks about, though it did before. */
  private readonly due = new Set<UserID>()
  private stopped = false

  constructor(private readonly options: BotAccessOptions) {}

  /** The bot's direct chat is shown. */
  want(botUserId: UserID) {
    if (this.stopped || (this.rounds.has(botUserId) && !this.due.has(botUserId))) return
    this.read([botUserId])
  }

  /** Its chat is opened again. */
  reopen(botUserId: UserID) {
    if (this.rounds.has(botUserId)) this.due.add(botUserId)
  }

  reconnected() {
    this.read([...this.rounds.keys()])
  }

  observe(updates: readonly Update[]) {
    const changed = new Set<UserID>()
    for (const { update } of updates) {
      if (update.oneofKind !== "agentGrant") continue
      const botUserId = makeUserId(update.agentGrant.botUserId)
      if (this.rounds.has(botUserId)) changed.add(botUserId)
    }
    this.read([...changed])
  }

  stop() {
    this.stopped = true
  }

  private read(all: readonly UserID[]) {
    if (this.stopped || all.length === 0) return
    const botUserIds = all.slice(0, MAX_BOTS_ASKED)
    this.read(all.slice(MAX_BOTS_ASKED))
    const asked = new Map<UserID, number>()
    for (const botUserId of botUserIds) {
      const round = (this.rounds.get(botUserId) ?? 0) + 1
      this.rounds.set(botUserId, round)
      this.due.delete(botUserId)
      asked.set(botUserId, round)
    }
    // `reconnected` has them asked about.
    if (!this.options.online()) return
    this.options.ask(botUserIds).then(
      (answers) => {
        if (this.stopped) return
        const byBot = new Map(answers.map((access) => [makeUserId(access.botUserId), access]))
        for (const [botUserId, round] of asked) {
          // Asked again since: that answer is the newer one.
          if (this.rounds.get(botUserId) === round) this.options.onAnswer(botUserId, noAccessOf(byBot.get(botUserId)))
        }
      },
      // Unknown stays what it was: nothing is taken away for that.
      () => undefined,
    )
  }
}

/** The Mac's `isUnreachable`, with whom to ask. */
const noAccessOf = (access: AgentAccess | undefined): User["noAccess"] => {
  if (!access) return { deleted: true }
  if (access.isOwner || access.canMessage || access.canReply) return undefined
  if (access.operations.some((operation) => operation !== AgentGrantOperation.UNSPECIFIED)) return undefined
  return access.ownerUserId > 0n ? { ownerUserId: makeUserId(access.ownerUserId) } : {}
}
