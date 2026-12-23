import { Log } from "@inline/log"
import { AsyncChannel } from "../../utils/async-channel"
import { Lanes, placeOf, sendPlace, type OutgoingSend } from "./lanes"
import type {
  Transaction,
  TransactionBlocker,
  TransactionBlockerState,
} from "./transaction"
import type { TransactionId } from "./transaction-id"
import { TransactionId as TransactionIdFactory } from "./transaction-id"
import type { TransactionWrapper } from "./transaction-wrapper"
import { wrapTransaction } from "./transaction-wrapper"

/**
 * How long a call that went out holds up the next one in its lane without an
 * answer. The server may have lost it: the rest goes then, in order as far as
 * anyone can tell.
 */
export const LANE_ANSWER_WAIT_MS = 10_000

export class Transactions {
  readonly queueStream = new AsyncChannel<void>()

  private queue = new Map<TransactionId, TransactionWrapper>()
  private inFlight = new Map<TransactionId, TransactionWrapper>()
  private sent = new Map<TransactionId, TransactionWrapper>()
  private rpcMap = new Map<bigint, TransactionId>()
  private satisfiedBlockers = new Set<string>()
  private heldQueueIds = new Set<TransactionId>()
  /** In flight, with nobody waiting for the answer (`abandon`). */
  private abandoned = new Set<TransactionId>()
  /**
   * Enqueue order. A transaction that goes back to the queue (its write
   * failed, or the connection dropped) returns to its place, ahead of work
   * queued after it.
   */
  private order = new Map<TransactionId, number>()
  private nextOrder = 0
  /** The messages of a chat, and the changes of one thing, go out one after the other. */
  private readonly lanes = new Lanes()
  /** Handed to the transport at least once: the server may have them. */
  private readonly wentOut = new Set<TransactionId>()
  private readonly answerTimers = new Map<TransactionId, ReturnType<typeof setTimeout>>()

  private readonly log: Log

  constructor(log?: Log) {
    this.log = log ?? new Log("RealtimeV2.Transactions")
  }

  enqueue(
    transaction: Transaction,
    options: { id?: TransactionId; date?: Date; acceptedAt?: number | undefined } = {},
  ): TransactionId {
    const id = options.id ?? TransactionIdFactory.generate()
    const wrapper = wrapTransaction(transaction, id, options.date)
    this.order.set(id, this.nextOrder++)
    this.admit(id, transaction, options.acceptedAt)
    this.queue.set(id, wrapper)
    void this.queueStream.send(undefined)
    return id
  }

  /** Take its place in its lane, if it goes in one: when it is accepted, before it is queued. */
  admit(id: TransactionId, transaction: Transaction, acceptedAt?: number) {
    const place = placeOf(id, transaction)
    if (place) this.lanes.admit(place, acceptedAt)
  }

  /** The same for a message whose transaction comes later (media, once uploaded). */
  admitSend(send: OutgoingSend, acceptedAt?: number) {
    this.lanes.admit(sendPlace(send), acceptedAt)
  }

  /** The message will not go out, or has been answered: the next one in its chat may go. */
  settleSend(send: OutgoingSend) {
    this.leaveLane(sendPlace(send).holder)
  }

  /** It will not go out, or has been answered: the next one in its lane may go. */
  settle(id: TransactionId, transaction: Transaction) {
    const place = placeOf(id, transaction)
    if (place) this.leaveLane(place.holder)
  }

  private leaveLane(holder: string) {
    if (this.lanes.settle(holder)) this.pump()
  }

  /** A transaction left for good. */
  private forget(id: TransactionId, transaction: Transaction | undefined) {
    this.order.delete(id)
    this.wentOut.delete(id)
    this.stopWaitingForAnswer(id)
    if (transaction) this.settle(id, transaction)
  }

  private stopWaitingForAnswer(id: TransactionId) {
    clearTimeout(this.answerTimers.get(id))
    this.answerTimers.delete(id)
  }

  /** It is to go out again, in its place: ahead of what was queued after it. */
  private takeBack(id: TransactionId, wrapper: TransactionWrapper) {
    this.stopWaitingForAnswer(id)
    const place = placeOf(id, wrapper.transaction)
    if (place) this.lanes.setPassed(place.holder, false)
    this.queue.set(id, wrapper)
  }

  dequeue(
    resolveBlocker: (
      blocker: TransactionBlocker,
    ) => TransactionBlockerState = () => "blocked",
  ):
    | { state: "ready"; wrapper: TransactionWrapper }
    | { state: "failed"; wrapper: TransactionWrapper }
    | null {
    for (const wrapper of this.queue.values()) {
      if (this.heldQueueIds.has(wrapper.id)) continue
      const place = placeOf(wrapper.id, wrapper.transaction)
      if (place && !this.lanes.isNext(place.holder)) continue
      const state = this.blockerState(
        wrapper.transaction,
        resolveBlocker,
      )
      if (state === "blocked") continue
      this.queue.delete(wrapper.id)
      if (state === "failed") {
        this.forget(wrapper.id, wrapper.transaction)
        return { state, wrapper }
      }
      this.inFlight.set(wrapper.id, wrapper)
      return { state: "ready", wrapper }
    }
    return null
  }

  satisfy(blockers: readonly TransactionBlocker[]) {
    let changed = false
    for (const blocker of blockers) {
      const key = this.blockerKey(blocker)
      if (this.satisfiedBlockers.has(key)) continue
      this.satisfiedBlockers.add(key)
      changed = true
    }
    if (changed) void this.queueStream.send(undefined)
  }

  running(transactionId: TransactionId, rpcMsgId: bigint) {
    const wrapper = this.inFlight.get(transactionId)
    if (!wrapper) {
      this.log.trace("transactions.running.missing", {})
      return
    }
    this.rpcMap.set(rpcMsgId, transactionId)
    const place = placeOf(transactionId, wrapper.transaction)
    if (!place) return
    this.wentOut.add(transactionId)
    this.stopWaitingForAnswer(transactionId)
    this.answerTimers.set(
      transactionId,
      setTimeout(() => {
        this.answerTimers.delete(transactionId)
        this.lanes.setPassed(place.holder, true)
        this.pump()
      }, LANE_ANSWER_WAIT_MS),
    )
  }

  ack(rpcMsgId: bigint) {
    const transactionId = this.rpcMap.get(rpcMsgId)
    if (!transactionId) return
    const wrapper = this.inFlight.get(transactionId)
    if (!wrapper) return
    this.inFlight.delete(transactionId)
    this.sent.set(transactionId, wrapper)
  }

  /** Calls sent and not answered. One whose caller stopped waiting holds nobody up. */
  get unanswered(): number {
    let count = 0
    for (const calls of [this.inFlight, this.sent]) {
      for (const id of calls.keys()) if (!this.abandoned.has(id)) count += 1
    }
    return count
  }

  complete(rpcMsgId: bigint): TransactionWrapper | null {
    const transactionId = this.rpcMap.get(rpcMsgId)
    if (!transactionId) return null

    const wrapper = this.sent.get(transactionId) ?? this.inFlight.get(transactionId)
    this.sent.delete(transactionId)
    this.inFlight.delete(transactionId)
    this.rpcMap.delete(rpcMsgId)
    this.forget(transactionId, wrapper?.transaction)
    this.abandoned.delete(transactionId)
    this.pump()

    return wrapper ?? null
  }

  requeue(transactionId: TransactionId) {
    const wrapper = this.inFlight.get(transactionId) ?? this.sent.get(transactionId)
    if (!wrapper) return
    this.inFlight.delete(transactionId)
    this.sent.delete(transactionId)
    this.takeBack(transactionId, wrapper)
    this.restoreOrder()
    void this.queueStream.send(undefined)
  }

  /** Put the queue back in enqueue order after work returned to it. */
  private restoreOrder() {
    const rank = (id: TransactionId) => this.order.get(id) ?? Number.MAX_SAFE_INTEGER
    const sorted = [...this.queue.entries()].sort(([left], [right]) => rank(left) - rank(right))
    this.queue = new Map(sorted)
  }

  /**
   * Its caller was told there is no answer and may have asked again: it is not
   * sent again after a lost connection. An answer on this one is still taken.
   */
  abandon(transaction: Transaction) {
    for (const wrapper of [...this.inFlight.values(), ...this.sent.values()]) {
      if (wrapper.transaction === transaction) this.abandoned.add(wrapper.id)
    }
    this.pump()
  }

  /** A call ended: queued work that waited for room may go. */
  private pump() {
    if (this.queue.size > 0) void this.queueStream.send(undefined)
  }

  /**
   * Requeue work after a new protocol session opens.
   *
   * Queued work was never handed to transport and is always safe to retain.
   * In-flight and ACKed work crossed an ambiguity boundary and is retried only
   * when its transaction contract explicitly allows it.
   */
  requeueAll(): TransactionWrapper[] {
    const dropped: TransactionWrapper[] = []
    const affectedIds = new Set<TransactionId>()

    for (const [id, wrapper] of this.inFlight) {
      affectedIds.add(id)
      if (!this.abandoned.has(id) && this.shouldRetryAfterTransportLoss(wrapper.transaction)) {
        this.takeBack(id, wrapper)
      } else {
        dropped.push(wrapper)
        this.forget(id, wrapper.transaction)
      }
    }
    for (const [id, wrapper] of this.sent) {
      affectedIds.add(id)
      if (!this.abandoned.has(id) && this.shouldRetryAfterAck(wrapper.transaction)) {
        this.takeBack(id, wrapper)
      } else {
        dropped.push(wrapper)
        this.forget(id, wrapper.transaction)
      }
    }
    this.inFlight.clear()
    this.sent.clear()
    this.abandoned.clear()
    this.restoreOrder()
    if (affectedIds.size > 0) {
      for (const [rpcId, transactionId] of this.rpcMap) {
        if (affectedIds.has(transactionId)) {
          this.rpcMap.delete(rpcId)
        }
      }
    }
    if (this.queue.size > 0) {
      void this.queueStream.send(undefined)
    }
    return dropped
  }

  cancel(where: (wrapper: TransactionWrapper) => boolean): TransactionWrapper[] {
    const cancelled: TransactionWrapper[] = []
    const cancelledIds = new Set<TransactionId>()
    for (const [id, wrapper] of this.queue) {
      if (!where(wrapper)) continue
      cancelled.push(wrapper)
      cancelledIds.add(id)
      this.queue.delete(id)
      this.heldQueueIds.delete(id)
    }
    for (const [id, wrapper] of this.inFlight) {
      if (!where(wrapper)) continue
      cancelled.push(wrapper)
      cancelledIds.add(id)
      this.inFlight.delete(id)
    }
    for (const [id, wrapper] of this.sent) {
      if (!where(wrapper)) continue
      cancelled.push(wrapper)
      cancelledIds.add(id)
      this.sent.delete(id)
    }
    for (const wrapper of cancelled) this.forget(wrapper.id, wrapper.transaction)
    if (cancelledIds.size > 0) {
      for (const [rpcId, transactionId] of this.rpcMap) {
        if (cancelledIds.has(transactionId)) {
          this.rpcMap.delete(rpcId)
        }
      }
    }
    return cancelled
  }

  /** Cancel only work that has not crossed the transport boundary. */
  cancelQueued(
    where: (wrapper: TransactionWrapper) => boolean,
  ): TransactionWrapper[] {
    const cancelled: TransactionWrapper[] = []
    for (const [id, wrapper] of this.queue) {
      if (!where(wrapper)) continue
      cancelled.push(wrapper)
      this.queue.delete(id)
      this.heldQueueIds.delete(id)
      this.forget(id, wrapper.transaction)
    }
    return cancelled
  }

  /** Cancel a message that never went out; nothing once the server may have it. */
  cancelUnsent(send: OutgoingSend): TransactionWrapper | undefined {
    return this.cancelQueued(
      ({ id, transaction }) => transaction.outgoing?.randomId === send.randomId && !this.wentOut.has(id),
    )[0]
  }

  /** Reserve queued work while its durable cancellation is committing. */
  holdQueued(
    where: (wrapper: TransactionWrapper) => boolean,
  ): TransactionWrapper[] {
    const held: TransactionWrapper[] = []
    for (const [id, wrapper] of this.queue) {
      if (this.heldQueueIds.has(id) || !where(wrapper)) continue
      this.heldQueueIds.add(id)
      held.push(wrapper)
    }
    return held
  }

  removeHeldQueued(id: TransactionId): TransactionWrapper | null {
    if (!this.heldQueueIds.delete(id)) return null
    const wrapper = this.queue.get(id)
    if (!wrapper) return null
    this.queue.delete(id)
    this.forget(id, wrapper.transaction)
    return wrapper
  }

  releaseHeldQueued(ids: readonly TransactionId[]) {
    let released = false
    for (const id of ids) {
      released = this.heldQueueIds.delete(id) || released
    }
    if (released) void this.queueStream.send(undefined)
  }

  reset(): TransactionWrapper[] {
    const wrappers = [...this.queue.values(), ...this.inFlight.values(), ...this.sent.values()]
    this.queue.clear()
    this.inFlight.clear()
    this.sent.clear()
    this.rpcMap.clear()
    this.satisfiedBlockers.clear()
    this.heldQueueIds.clear()
    this.order.clear()
    this.lanes.clear()
    this.wentOut.clear()
    for (const timer of this.answerTimers.values()) clearTimeout(timer)
    this.answerTimers.clear()
    return wrappers
  }

  private shouldRetryAfterTransportLoss(transaction: Transaction) {
    if (transaction.kind.kind === "query") return true
    return transaction.kind.config.retryAfterTransportLoss === true
  }

  private blockerState(
    transaction: Transaction,
    resolveBlocker: (
      blocker: TransactionBlocker,
    ) => TransactionBlockerState,
  ): TransactionBlockerState {
    for (const blocker of transaction.blockers ?? []) {
      if (this.satisfiedBlockers.has(this.blockerKey(blocker))) {
        continue
      }
      const state = resolveBlocker(blocker)
      if (state === "satisfied") {
        this.satisfiedBlockers.add(this.blockerKey(blocker))
        continue
      }
      return state
    }
    return "satisfied"
  }

  private blockerKey(blocker: TransactionBlocker) {
    switch (blocker.type) {
      case "chatCreated":
        return `chatCreated:${blocker.chatId}`
    }
  }

  private shouldRetryAfterAck(transaction: Transaction) {
    if (transaction.kind.kind === "query") return true
    return transaction.kind.config.retryAfterAck === true
  }
}
