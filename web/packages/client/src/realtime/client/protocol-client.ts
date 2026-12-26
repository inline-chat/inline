import { ClientMessage, ConnectionInit, ServerProtocolMessage } from "@inline-chat/protocol/core"
import type { Method, RpcCall, RpcError, RpcError_Code, RpcResult } from "@inline-chat/protocol/core"
import { Log, type LogLevel } from "@inline/log"
import { AsyncChannel } from "../../utils/async-channel"
import { PingPongService } from "./ping-pong"
import type { Transport } from "../transport/transport"
import type { ClientEvent, ClientState } from "../types"

export type ProtocolClientOptions = {
  transport: Transport
  getConnectionInit: () => ConnectionInit | null
  logLevel?: LogLevel
  logger?: Log
}

type RpcContinuation = {
  resolve: (value: RpcResult["result"]) => void
  reject: (error: Error) => void
  timeout?: ReturnType<typeof setTimeout>
}

const emptyRpcInput: RpcCall["input"] = { oneofKind: undefined }

export class ProtocolClient {
  readonly events = new AsyncChannel<ClientEvent>()
  readonly transport: Transport
  readonly pingPong: PingPongService

  state: ClientState = "connecting"

  private readonly log: Log
  private readonly getConnectionInit: () => ConnectionInit | null

  private rpcContinuations = new Map<bigint, RpcContinuation>()

  private seq = 0
  private lastTimestamp = 0
  private sequence = 0
  private readonly epochSeconds = 1_735_689_600

  private listenersStarted = false

  constructor(options: ProtocolClientOptions) {
    const baseLogger = options.logger ?? new Log("RealtimeV2.ProtocolClient", options.logLevel)

    this.transport = options.transport
    this.log = baseLogger
    this.getConnectionInit = options.getConnectionInit

    this.pingPong = new PingPongService(baseLogger.withScope("PingPongService"))
    this.pingPong.configure(this, () => {
      void this.events.send({
        type: "failure",
        reason: "ping-timeout",
      })
    })

    this.startListeners()
  }

  async startTransport() {
    await this.transport.start()
  }

  async stopTransport() {
    await this.transport.stop()
  }

  async sendPing(nonce: bigint) {
    const message = this.wrapMessage({
      oneofKind: "ping",
      ping: {
        nonce,
      },
    })

    try {
      await this.transport.send(message)
    } catch (error) {
      this.log.warn("protocol.ping.interrupted", { error })
    }
  }

  async sendRpc(method: Method, input: RpcCall["input"] = emptyRpcInput): Promise<bigint> {
    const message = this.wrapMessage({
      oneofKind: "rpcCall",
      rpcCall: {
        method,
        input,
      },
    })

    await this.transport.send(message)
    return message.id
  }

  async callRpc(
    method: Method,
    input: RpcCall["input"] = emptyRpcInput,
    options?: { timeoutMs?: number },
  ): Promise<RpcResult["result"]> {
    const message = this.wrapMessage({
      oneofKind: "rpcCall",
      rpcCall: {
        method,
        input,
      },
    })

    return await new Promise<RpcResult["result"]>((resolve, reject) => {
      const continuation: RpcContinuation = { resolve, reject }
      this.rpcContinuations.set(message.id, continuation)

      void this.transport.send(message).catch((error) => {
        this.failRpcContinuation(message.id, error)
      })

      const timeoutMs = options?.timeoutMs ?? 15_000
      if (timeoutMs > 0) {
        continuation.timeout = setTimeout(() => {
          if (!this.rpcContinuations.has(message.id)) return
          this.failRpcContinuation(message.id, new ProtocolClientError("timeout"))
        }, timeoutMs)
      }
    })
  }

  /**
   * The same for sync, whose answers say how things are: such an answer comes
   * once everything the server sent before it has been handled. Pushes wait
   * for each other's writes, so one pushed before a page is read could be
   * applied after the page, and undo what the page says came after it.
   */
  async callRpcInTurn(...call: Parameters<ProtocolClient["callRpc"]>): Promise<RpcResult["result"]> {
    const result = await this.callRpc(...call)
    await new Promise<void>((came) => void this.events.send({ type: "turn", came }))
    return result
  }

  private async startListeners() {
    if (this.listenersStarted) return
    this.listenersStarted = true

    ;(async () => {
      for await (const event of this.transport.events) {
        switch (event.type) {
          case "connected":
            this.log.trace("protocol.transport.connected", {})
            await this.events.send({
              type: "transportConnected",
            })
            await this.authenticate()
            break

          case "message":
            this.log.trace("protocol.frame.received", {
              frameKind: event.message.body.oneofKind || "unknown",
            })
            this.pingPong.received()
            await this.handleTransportMessage(event.message)
            break

          case "connecting":
            await this.connecting()
            break

          case "disconnected":
            await this.disconnected(event.reason)
            break

          case "stopping":
            this.log.trace("protocol.transport.stopping", {})
            await this.reset()
            break
        }
      }
    })().catch((error) => {
      this.log.error("protocol.listener.crashed", { error })
    })
  }

  private async handleTransportMessage(message: ServerProtocolMessage) {
    switch (message.body.oneofKind) {
      case "connectionOpen":
        await this.connectionOpen()
        this.log.info("protocol.connection.established", {})
        break

      case "rpcResult":
        this.completeRpcResult(message.body.rpcResult.reqMsgId, message.body.rpcResult.result)
        await this.events.send({
          type: "rpcResult",
          msgId: message.body.rpcResult.reqMsgId,
          rpcResult: message.body.rpcResult.result,
        })
        break

      case "rpcError":
        this.completeRpcError(message.body.rpcError.reqMsgId, message.body.rpcError)
        await this.events.send({
          type: "rpcError",
          msgId: message.body.rpcError.reqMsgId,
          rpcError: message.body.rpcError,
        })
        break

      case "ack":
        this.log.trace("protocol.ack.received", {})
        await this.events.send({ type: "ack", msgId: message.body.ack.msgId })
        break

      case "message":
        this.log.trace("protocol.server_message.received", {
          payloadKind:
            message.body.message.payload.oneofKind || "unknown",
        })
        if (message.body.message.payload.oneofKind === "update") {
          await this.events.send({ type: "updates", updates: message.body.message.payload.update })
        } else {
          this.log.trace("protocol.server_message.unhandled", {})
        }
        break

      case "pong":
        this.log.trace("protocol.pong.received", {})
        this.pingPong.pong(message.body.pong.nonce)
        await this.events.send({
          type: "pong",
          nonce: message.body.pong.nonce,
        })
        break

      case "connectionError":
        this.log.error("protocol.connection.rejected", {
          reasonCode: message.body.connectionError.reason,
        })
        await this.events.send({
          type: "connectionError",
          reason: message.body.connectionError.reason,
        })
        break

      default:
        this.log.trace("protocol.frame.unhandled", {
          frameKind: message.body.oneofKind || "unknown",
        })
        break
    }
  }

  private async sendConnectionInit(
    connectionInit: ConnectionInit,
  ) {
    this.log.trace("protocol.auth.send_started", {})

    const message = this.wrapMessage({
      oneofKind: "connectionInit",
      connectionInit,
    })

    await this.transport.send(message)
    this.log.trace("protocol.auth.sent", {})
  }

  private async authenticate() {
    const connectionInit = this.getConnectionInit()
    if (!connectionInit) {
      this.log.error("protocol.auth.missing", {})
      await this.events.send({
        type: "failure",
        reason: "authentication-missing",
      })
      return
    }

    try {
      await this.sendConnectionInit(connectionInit)
      this.log.trace("protocol.auth.completed", {})
    } catch (error) {
      this.log.error("protocol.auth.send_failed", { error })
      await this.events.send({
        type: "failure",
        reason: "transport-send",
      })
    }
  }

  private async connectionOpen() {
    this.state = "open"
    await this.events.send({ type: "open" })
    this.pingPong.start()
  }

  private async connecting() {
    this.state = "connecting"
    await this.events.send({ type: "connecting" })
    this.pingPong.stop()
    this.cancelAllRpcContinuations(new ProtocolClientError("not-connected"))
  }

  private async disconnected(reason?: string) {
    this.state = "connecting"
    this.pingPong.stop()
    this.cancelAllRpcContinuations(
      new ProtocolClientError("not-connected"),
    )
    await this.events.send({ type: "disconnected", reason })
  }

  private async reset() {
    this.seq = 0
    this.lastTimestamp = 0
    this.sequence = 0
    this.pingPong.stop()
    this.cancelAllRpcContinuations(new ProtocolClientError("stopped"))
  }

  private wrapMessage(body: ClientMessage["body"]): ClientMessage {
    this.advanceSeq()
    return ClientMessage.create({
      id: this.generateId(),
      seq: this.seq,
      body,
    })
  }

  private advanceSeq() {
    this.seq = (this.seq + 1) >>> 0
  }

  private generateId(): bigint {
    // A clock that steps back would give an ID out again, and the call that has it another's answer.
    const timestamp = Math.max(this.currentTimestamp(), this.lastTimestamp)
    if (timestamp === this.lastTimestamp) {
      this.sequence = (this.sequence + 1) >>> 0
    } else {
      this.sequence = 0
      this.lastTimestamp = timestamp
    }

    return (BigInt(timestamp) << 32n) | BigInt(this.sequence)
  }

  private currentTimestamp() {
    return Math.floor(Date.now() / 1000) - this.epochSeconds
  }

  private completeRpcResult(msgId: bigint, rpcResult: RpcResult["result"]) {
    const continuation = this.getAndRemoveRpcContinuation(msgId)
    continuation?.resolve(rpcResult)
  }

  private completeRpcError(msgId: bigint, rpcError: RpcError) {
    const error = new ProtocolClientError("rpc-error", {
      code: rpcError.code,
      message: rpcError.message,
      errorCode: rpcError.errorCode,
    })
    const continuation = this.getAndRemoveRpcContinuation(msgId)
    continuation?.reject(error)
  }

  private failRpcContinuation(msgId: bigint, error: Error) {
    const continuation = this.getAndRemoveRpcContinuation(msgId)
    continuation?.reject(error)
  }

  private getAndRemoveRpcContinuation(msgId: bigint) {
    const continuation = this.rpcContinuations.get(msgId)
    if (!continuation) return null
    if (continuation.timeout) {
      clearTimeout(continuation.timeout)
    }
    this.rpcContinuations.delete(msgId)
    return continuation
  }

  private cancelAllRpcContinuations(error: Error) {
    for (const continuation of this.rpcContinuations.values()) {
      continuation.reject(error)
      if (continuation.timeout) {
        clearTimeout(continuation.timeout)
      }
    }
    this.rpcContinuations.clear()
  }
}

export class ProtocolClientError extends Error {
  /** For `rpc-error`: the server's `RpcError.Code`. */
  readonly errorCode?: RpcError_Code

  constructor(
    code:
      | "not-connected"
      | "rpc-error"
      | "stopped"
      | "timeout",
    details?: { code?: number; message?: string; errorCode?: RpcError_Code },
  ) {
    super(details?.message ?? code)
    this.name = `ProtocolClientError:${code}`
    this.errorCode = details?.errorCode
  }
}
