import type {
  MessageActionResponseUi,
  RpcResult,
} from "@inline-chat/protocol/core"
import type {
  ChatID,
  MessageID,
  SpaceID,
  UserID,
} from "@inline/ids"
import type { Transaction } from "./transactions"
import type { RealtimeConnectionState } from "./types"

/**
 * View-facing realtime boundary. The direct RealtimeClient and the
 * SharedWorker renderer client both implement this contract.
 */
export interface RealtimeService {
  readonly connectionState: RealtimeConnectionState
  start(): Promise<void>
  stop(): Promise<void>
  execute(
    transaction: Transaction,
  ): Promise<RpcResult["result"] | undefined>
  query(
    transaction: Transaction,
  ): Promise<RpcResult["result"] | undefined>
  mutate(
    transaction: Transaction,
  ): Promise<RpcResult["result"] | undefined>
  /** Resolve after a replay-safe mutation's local outbox commit, not its RPC. */
  /** Resolves when it is in the outbox, with the server's answer still to come. */
  mutateAccepted(transaction: Transaction): Promise<{ readonly answer: Promise<RpcResult["result"] | undefined> }>
  /** InlineKit createThreadLocally semantics, owned by the account core. */
  createThread(input: CreateThreadInput): Promise<ChatID>
  resendMessage(
    chatId: ChatID,
    messageId: MessageID,
  ): Promise<RpcResult["result"] | undefined>
  /** Cancel a queued or failed durable send before it is server-confirmed. */
  cancelPendingMessage?(
    chatId: ChatID,
    messageId: MessageID,
  ): Promise<boolean>
  onConnectionState(
    listener: (state: RealtimeConnectionState) => void,
  ): () => void
  /** Await the bot's asynchronous UI response after invoking a message action. */
  waitForMessageActionAnswer?(
    interactionId: bigint,
    options?: { timeoutMs?: number },
  ): Promise<MessageActionAnswer | undefined>
}

export type MessageActionAnswer = {
  interactionId: bigint
  ui?: MessageActionResponseUi
}

export type CreateThreadInput = {
  title?: string
  /** What an untitled thread is called until the server names it (`CreateChatInput.placeholderTitle`). */
  placeholderTitle?: string
  emoji?: string
  isPublic: boolean
  spaceId?: SpaceID
  participants: UserID[]
}
