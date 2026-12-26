import {
  ConnectionError_Reason,
  type ClientMessage,
  type Method,
  type RpcCall,
  type ServerProtocolMessage,
} from "@inline-chat/protocol/core"
import {
  serverMessage,
  type ScriptedTransport,
} from "../scripted-transport"
import type { ModelPush, ModelSession, RpcOutcome, ServerModel } from "./model"

/**
 * Connects a `ServerModel` to a `ScriptedTransport`, so a real
 * `RealtimeClient` talks to the model as it would to the server:
 * `connectionInit` opens a session, RPCs are acknowledged and answered,
 * and the model's live pushes reach the session.
 *
 * Every server frame goes through `interceptor` first. It decides what
 * happens to that frame (deliver, drop, duplicate, hold for reordering), so
 * a test can inject faults frame by frame without touching the model.
 */

export type FrameKind = "open" | "ack" | "result" | "push" | "hint"

export type OutgoingFrame = {
  kind: FrameKind
  message: ServerProtocolMessage
  push?: ModelPush
}

export type FrameDecision =
  | "deliver"
  | "drop"
  | "duplicate"
  /** Deliver, then drop the connection before anything else goes out. */
  | "deliver-then-disconnect"
  /** Drop this frame and the connection with it (a socket dying mid-write). */
  | "drop-and-disconnect"

export type FrameInterceptor = (frame: OutgoingFrame) => FrameDecision

export type ModelServerEndpointOptions = {
  /** Answer `connectionInit` with `connectionOpen` automatically. Default on. */
  autoOpen?: boolean
  /** Send an `ack` before each RPC result. Default on. */
  ackRpcs?: boolean
  /** Reject handshakes with this reason instead of opening. */
  rejectWith?: ConnectionError_Reason
  interceptor?: FrameInterceptor
  /**
   * Called when an RPC reaches the server, before the model answers it. A
   * test uses it to make something happen "while the server is working",
   * for instance a message arriving between a request and its page.
   */
  beforeRpc?: (call: { method: Method; input: RpcCall["input"] }) => void
  /**
   * Awaited once the model has handled an RPC, before its result is sent. A
   * server that keeps its state saves here: what was answered is stored.
   */
  beforeResult?: () => Promise<void> | undefined
  /**
   * A turn of the event loop before each RPC is answered, as frames from a
   * socket arrive: without it a long exchange is one task, and what the page
   * sends the core waits for its end. Default none (tests drive the time).
   */
  turn?: () => Promise<void>
  /**
   * Answer the calls that are here at the same time last first. The server
   * runs a connection's calls side by side, so which of them it stores first
   * is open: a client that needs an order waits for the answer in between.
   */
  sideBySide?: boolean
}

export class ModelServerEndpoint {
  interceptor: FrameInterceptor
  beforeRpc: ((call: { method: Method; input: RpcCall["input"] }) => void) | undefined
  /** How long the server works on a call before it counts, in ms. The calls after it are answered meanwhile. */
  takes: ((input: RpcCall["input"]) => number) | undefined
  autoOpen: boolean
  ackRpcs: boolean
  rejectWith: ConnectionError_Reason | undefined
  sideBySide: boolean
  /** Frames the interceptor dropped, for reports. */
  readonly dropped: OutgoingFrame[] = []

  private session: ModelSession | undefined
  private sessionConnection = -1
  private readonly detach: () => void
  private readonly turn: (() => Promise<void>) | undefined
  private readonly beforeResult: (() => Promise<void> | undefined) | undefined
  private queue: Promise<void> = Promise.resolve()
  /** Calls here at the same time (`sideBySide`), with the connection each came on. */
  private together: { message: ClientMessage; connection: number }[] = []

  constructor(
    readonly model: ServerModel,
    readonly transport: ScriptedTransport,
    options: ModelServerEndpointOptions = {},
  ) {
    this.autoOpen = options.autoOpen ?? true
    this.ackRpcs = options.ackRpcs ?? true
    this.rejectWith = options.rejectWith
    this.interceptor = options.interceptor ?? (() => "deliver")
    this.beforeRpc = options.beforeRpc
    this.turn = options.turn
    this.beforeResult = options.beforeResult
    this.sideBySide = options.sideBySide ?? false
    const unsubscribe = transport.onClientMessage((message) => {
      if (this.sideBySide && message.body.oneofKind === "rpcCall") {
        this.together.push({ message, connection: transport.connection })
        if (this.together.length === 1) setTimeout(() => this.answerTogether(), 1)
        return
      }
      const takes = message.body.oneofKind === "rpcCall" ? (this.takes?.(message.body.rpcCall.input) ?? 0) : 0
      if (takes > 0) {
        // It is done also when the connection ends meanwhile; the answer is then lost.
        setTimeout(() => this.enqueue(() => this.handle(message)), takes)
        return
      }
      this.enqueue(() => this.handle(message))
    })
    this.detach = () => {
      unsubscribe()
      this.closeSession()
    }
  }

  /** The model session for the current connection, if one is open. */
  get sessionId() {
    return this.session?.id
  }

  /** Wait for frames already accepted from the client to be answered. */
  idle() {
    this.answerTogether()
    return this.queue
  }

  private answerTogether() {
    for (const { message, connection } of this.together.splice(0).reverse()) {
      if (connection === this.transport.connection) this.enqueue(() => this.handle(message))
    }
  }

  dispose() {
    this.detach()
  }

  /** Open the session by hand (when `autoOpen` is off). */
  async openSession() {
    this.ensureSession()
    await this.send({
      kind: "open",
      message: serverMessage({ oneofKind: "connectionOpen", connectionOpen: {} }),
    })
  }

  private enqueue(task: () => Promise<void>) {
    this.queue = this.queue.then(task, task)
  }

  private async handle(message: ClientMessage) {
    switch (message.body.oneofKind) {
      case "connectionInit":
        if (this.rejectWith != null) {
          await this.transport.rejectConnection(this.rejectWith)
          return
        }
        this.closeSession()
        if (this.autoOpen) await this.openSession()
        return
      case "rpcCall": {
        await this.turn?.()
        const session = this.ensureSession()
        if (this.ackRpcs) {
          await this.send({
            kind: "ack",
            message: serverMessage({ oneofKind: "ack", ack: { msgId: message.id } }),
          })
        }
        this.beforeRpc?.({
          method: message.body.rpcCall.method,
          input: message.body.rpcCall.input,
        })
        const outcome: RpcOutcome = this.model.handleRpc(
          session.id,
          message.body.rpcCall.method,
          message.body.rpcCall.input,
        )
        const settled = this.beforeResult?.()
        if (settled) await settled
        // Pushes the model made while answering (discovery hints) were handed
        // to the transport synchronously, so they precede the result.
        await this.send({
          kind: "result",
          message:
            "result" in outcome
              ? serverMessage({
                  oneofKind: "rpcResult",
                  rpcResult: { reqMsgId: message.id, result: outcome.result },
                })
              : serverMessage({
                  oneofKind: "rpcError",
                  rpcError: {
                    reqMsgId: message.id,
                    errorCode: outcome.error.code,
                    message: outcome.error.message,
                    code: 400,
                    retryAfterSeconds: 0,
                  },
                }),
        })
        return
      }
      default:
        return
    }
  }

  private ensureSession(): ModelSession {
    if (this.session && this.sessionConnection === this.transport.connection) {
      return this.session
    }
    this.closeSession()
    this.sessionConnection = this.transport.connection
    this.session = this.model.connect((push) => {
      const connection = this.sessionConnection
      // A push belongs to the connection that was live when it was made.
      void this.send(
        {
          kind: push.kind === "hint" ? "hint" : "push",
          push,
          message: serverMessage({
            oneofKind: "message",
            message: {
              payload: { oneofKind: "update", update: { updates: push.updates } },
            },
          }),
        },
        connection,
      )
    })
    return this.session
  }

  private closeSession() {
    this.session?.close()
    this.session = undefined
    this.sessionConnection = -1
  }

  private async send(frame: OutgoingFrame, connection = this.transport.connection) {
    if (
      connection !== this.transport.connection ||
      this.transport.state !== "connected"
    ) {
      // The socket this frame was meant for is gone; so is its session.
      this.transport.lost.push({ message: frame.message, connection })
      if (this.sessionConnection !== this.transport.connection) this.closeSession()
      return
    }
    const decision = this.interceptor(frame)
    switch (decision) {
      case "deliver":
        await this.transport.deliver(frame.message)
        return
      case "duplicate":
        await this.transport.deliver(frame.message)
        await this.transport.deliver(frame.message)
        return
      case "drop":
        this.dropped.push(frame)
        this.transport.lost.push({ message: frame.message, connection })
        return
      case "deliver-then-disconnect":
        await this.transport.deliver(frame.message)
        this.closeSession()
        await this.transport.disconnect("scripted-connection-loss")
        return
      case "drop-and-disconnect":
        this.dropped.push(frame)
        this.transport.lost.push({ message: frame.message, connection })
        this.closeSession()
        await this.transport.disconnect("scripted-connection-loss")
        return
    }
  }
}
