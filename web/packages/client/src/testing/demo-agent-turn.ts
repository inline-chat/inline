/**
 * The demo's agent at work: one turn that runs until somebody stops it, in
 * the chat the account names (`agentAtWork`). It waits while a question of
 * its own there has no answer. Stopping it goes as with a real
 * agent: the session says it is stopping, then that it is idle, and the agent
 * suggests what to write next.
 */
import {
  AgentAccess,
  AgentAttentionKind,
  AgentRunState,
  AgentSession,
  AgentSessionControl,
  AgentWaitingReason,
  RpcError_Code,
  Update,
  type RpcCall,
} from "@inline-chat/protocol/core"
import type { DemoAccount } from "./demo-account"
import { inputPeerChatId } from "./server-model/protocol"
import type { RpcOutcome } from "./server-model"

export const AGENT_AT_WORK = 501n

export type DemoAgentTurnHost = {
  readonly account: DemoAccount
  now(): number
  schedule(delayMs: number, run: () => void): void
  push(updates: Update[]): void
  /** The message in a chat that asks for approval and has no answer yet. */
  question?(chatId: bigint): bigint | undefined
  /** Its turn in a chat ends. */
  ended?(chatId: bigint): void
}

export class DemoAgentTurn {
  private runState = AgentRunState.WORKING
  private revision = 1n
  /** Whose the agent is, when it is not the account's. */
  private owner: bigint | undefined
  private readonly startedAt: bigint

  constructor(private readonly host: DemoAgentTurnHost) {
    this.startedAt = BigInt(host.now())
  }

  /** Give the agent to somebody who has not shared it, or back to the account. */
  setOwner(owner: bigint | undefined) {
    this.owner = owner
    const { agentUserId, selfUserId } = this.host.account
    this.revision += 1n
    this.host.push([
      Update.create({ update: { oneofKind: "agentGrant", agentGrant: { botUserId: agentUserId, userId: selfUserId, revision: this.revision } } }),
    ])
  }

  /** The agent calls; undefined for every other one. */
  handle(input: RpcCall["input"]): RpcOutcome | undefined {
    switch (input.oneofKind) {
      case "getAgentAccess": {
        const access = input.getAgentAccess.botUserIds.map((botUserId) => {
          const ownerUserId = botUserId === this.host.account.agentUserId ? this.owner : undefined
          return AgentAccess.create({
            botUserId,
            isOwner: ownerUserId === undefined,
            ownerUserId: ownerUserId ?? this.host.account.selfUserId,
            canMessage: ownerUserId === undefined,
          })
        })
        return { result: { oneofKind: "getAgentAccess", getAgentAccess: { isOwner: false, operations: [], access } } }
      }
      case "getAgentSessionStates": {
        const chatId = inputPeerChatId(input.getAgentSessionStates.peerId)
        const sessions = chatId !== undefined && chatId === this.host.account.agentAtWork ? [this.session(chatId)] : []
        return { result: { oneofKind: "getAgentSessionStates", getAgentSessionStates: { sessions } } }
      }
      case "controlAgentSession": {
        const { agentSessionId, op } = input.controlAgentSession
        const chatId = this.host.account.agentAtWork
        if (chatId === undefined || agentSessionId !== AGENT_AT_WORK || op !== AgentSessionControl.STOP) {
          return { error: { code: RpcError_Code.BAD_REQUEST, message: "session" } }
        }
        if (this.runState !== AgentRunState.STOPPING && this.runState !== AgentRunState.IDLE) {
          this.report(chatId, AgentRunState.STOPPING)
          this.host.schedule(1_500, () => {
            this.host.ended?.(chatId)
            this.report(chatId, AgentRunState.IDLE)
            this.suggest(chatId)
          })
        }
        return { result: { oneofKind: "controlAgentSession", controlAgentSession: { interactionId: 0n } } }
      }
      default:
        return undefined
    }
  }

  /** Its question got an answer: it works on. */
  answered(chatId: bigint): void {
    if (chatId === this.host.account.agentAtWork && this.runState === AgentRunState.WORKING) this.report(chatId, AgentRunState.WORKING)
  }

  private report(chatId: bigint, runState: AgentRunState) {
    this.runState = runState
    this.revision += 1n
    const agentSession = this.session(chatId)
    this.host.push([
      Update.create({ update: { oneofKind: "agentSessionState", agentSessionState: { agentSession, bucketPeerId: agentSession.peerId } } }),
    ])
  }

  private suggest(chatId: bigint) {
    const suggestion = {
      userId: this.host.account.agentUserId,
      peerId: { type: { oneofKind: "chat" as const, chat: { chatId } } },
      text: "Skip the CDN and look at the payment sheet",
    }
    this.host.push([Update.create({ update: { oneofKind: "composeSuggestion", composeSuggestion: suggestion } })])
  }

  private session(chatId: bigint): AgentSession {
    const question = this.runState === AgentRunState.WORKING ? this.host.question?.(chatId) : undefined
    const waits =
      question === undefined
        ? {}
        : {
            runState: AgentRunState.WAITING,
            waitingReason: AgentWaitingReason.APPROVAL,
            attention: { messageId: question, userIds: [], kind: AgentAttentionKind.APPROVAL },
          }
    return AgentSession.create({
      id: AGENT_AT_WORK,
      peerId: { type: { oneofKind: "chat", chat: { chatId } } },
      botUserId: this.host.account.agentUserId,
      state: { runState: this.runState, revision: this.revision, updatedAt: BigInt(this.host.now()), startedAt: this.startedAt, ...waits },
    })
  }
}
