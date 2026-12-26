/**
 * The demo's agent at work: one turn that runs until somebody stops it, in
 * the chat the account names (`agentAtWork`). Stopping it goes as with a real
 * agent: the session says it is stopping, then that it is idle, and the agent
 * suggests what to write next.
 */
import {
  AgentRunState,
  AgentSession,
  AgentSessionControl,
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
}

export class DemoAgentTurn {
  private runState = AgentRunState.WORKING
  private revision = 1n
  private readonly startedAt: bigint

  constructor(private readonly host: DemoAgentTurnHost) {
    this.startedAt = BigInt(host.now())
  }

  /** The agent calls; undefined for every other one. */
  handle(input: RpcCall["input"]): RpcOutcome | undefined {
    switch (input.oneofKind) {
      case "getAgentRuntime":
        // The demo's bots have no bridge that could go away.
        return { result: { oneofKind: "getAgentRuntime", getAgentRuntime: {} } }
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
        if (this.runState === AgentRunState.WORKING) {
          this.report(chatId, AgentRunState.STOPPING)
          this.host.schedule(1_500, () => {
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
    return AgentSession.create({
      id: AGENT_AT_WORK,
      peerId: { type: { oneofKind: "chat", chat: { chatId } } },
      botUserId: this.host.account.agentUserId,
      state: { runState: this.runState, revision: this.revision, updatedAt: BigInt(this.host.now()), startedAt: this.startedAt },
    })
  }
}
