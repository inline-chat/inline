import { ClientMessage, Method, RpcCall, RpcError, RpcResult, ServerProtocolMessage, Update } from "@inline-chat/protocol/core"
import type { Answer, Bytes, Link, Output, SharedCore, Start, StoreResult, CoreInstance, Step, Write } from "./core"

/** Keeps what sync writes. Each write either happens as a whole or not at all. */
export interface Store {
  load(): Promise<Start["restored"]>
  write(write: Write, call: (request: RpcCall) => Promise<RpcResult["result"]>): Promise<StoreResult>
}

export type Options = {
  url: string
  token: string
  store: Store
  onStatus?: (link: Link, isCatchingUp: boolean) => void
  onProblem?: (bucket: string | null, problem: string) => void
}

type Socket = { attempt: number; web: WebSocket; calls: Map<bigint, number>; messages: Map<number, bigint> }

/**
 * An account that syncs, on the shared core. Everything here is carrying: what to do and when is the
 * core's. It speaks the token protocol; a product host would put the V3 session in its place.
 */
export class Account {
  private readonly core: CoreInstance
  private socket: Socket | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly callers = new Map<number, { resolve(result: RpcResult["result"]): void; reject(error: Error): void }>()
  private readonly outputs: Output[] = []
  private isCarryingOut = false
  private isStopped = false
  private messageID = BigInt(Date.now()) << 20n

  private constructor(core: SharedCore, private readonly options: Options, restored: Start["restored"]) {
    const [seed = 0n] = crypto.getRandomValues(new BigUint64Array(1))
    this.core = core.open({ restored }, now(), seed)
    this.step(["Foreground", true])
    this.step(["SignedIn", true])
  }

  static async start(core: SharedCore, options: Options): Promise<Account> {
    return new Account(core, options, await options.store.load())
  }

  stop() {
    if (this.isStopped) return
    this.isStopped = true
    clearTimeout(this.timer)
    this.socket?.web.close()
    this.core.close()
    for (const caller of this.callers.values()) caller.reject(new Error("stopped"))
    this.callers.clear()
  }

  /** Asks the server. `replay` says whether asking twice is harmless. */
  call(request: RpcCall, replay: "Read" | "Safe" | "IfLost" | "Once" = "Read", timeout: number | null = null) {
    return new Promise<RpcResult["result"]>((resolve, reject) => {
      if (this.isStopped) return reject(new Error("stopped"))
      const { id, out } = this.core.step(now(), ["Call", base64(RpcCall.toBinary(request)), "Direct", replay, timeout])
      this.callers.set(id!, { resolve, reject })
      this.carryOut(out)
    })
  }

  /** Updates that came in an answer. The server does not push those to the session that caused them. */
  received(updates: Update[]) {
    this.step(["Updates", updates.map((update) => base64(Update.toBinary(update)))])
  }

  /** The device's network came back or changed. */
  routeChanged() {
    this.step(["RouteChanged"])
  }

  /** Breaks the connection, as a tunnel does. For tests. */
  cut() {
    if (this.socket) this.closed(this.socket, "Error")
  }

  // The core

  private step(step: Step) {
    if (!this.isStopped) this.carryOut(this.core.step(now(), step).out)
  }

  /** Carrying out one output may step the core again: what that asks for comes after. */
  private carryOut(out: Output[]) {
    this.outputs.push(...out)
    if (this.isCarryingOut) return
    this.isCarryingOut = true
    try {
      for (let next = this.outputs.shift(); next; next = this.outputs.shift()) this.perform(next)
    } finally {
      this.isCarryingOut = false
    }
  }

  private perform(output: Output) {
    if (this.isStopped) return
    switch (output[0]) {
      case "Open":
        return this.open(output[1])
      case "Close":
        if (this.socket?.attempt === output[1]) this.release(this.socket)
        return
      case "Ping":
        return this.transmit({ oneofKind: "ping", ping: { nonce: BigInt(output[1]) } })
      case "Send":
        return this.send(output[1], output[2])
      case "Forget": {
        const message = this.socket?.messages.get(output[1])
        if (message !== undefined) this.socket?.calls.delete(message)
        return
      }
      case "Finished": {
        const [, call, outcome] = output
        const caller = this.callers.get(call)
        this.callers.delete(call)
        if (!caller) return
        if (outcome[0] !== "Answered") return caller.reject(new Error(outcome[0]))
        const [kind, bytes] = outcome[1]
        if (kind === "Ok") return caller.resolve(RpcResult.fromBinary(unbase64(bytes)).result)
        return caller.reject(new Error(RpcError.fromBinary(unbase64(bytes)).message))
      }
      case "Store": {
        const [, op, write] = output
        this.options.store.write(write, (request) => this.call(request)).then(
          (result) => this.step(["Stored", op, result]),
          () => this.step(["Stored", op, ["Failed", false]]),
        )
        return
      }
      case "Status":
        return this.options.onStatus?.(output[1], output[2])
      case "Problem":
        return this.options.onProblem?.(output[1], output[2])
      case "Timeout":
        clearTimeout(this.timer)
        if (output[1] !== null) this.timer = setTimeout(() => this.step(["Timeout"]), Math.max(0, output[1] - now()))
    }
  }

  // The connection

  private open(attempt: number) {
    const web = new WebSocket(this.options.url)
    web.binaryType = "arraybuffer"
    const socket: Socket = { attempt, web, calls: new Map(), messages: new Map() }
    this.socket = socket
    web.onopen = () => {
      if (this.socket !== socket) return
      this.step(["Progress", attempt])
      this.transmit({ oneofKind: "connectionInit", connectionInit: { token: this.options.token, layer: 2 } })
    }
    web.onmessage = ({ data }) => {
      if (this.socket === socket) this.receive(socket, ServerProtocolMessage.fromBinary(new Uint8Array(data as ArrayBuffer)))
    }
    web.onclose = ({ code }) => this.closed(socket, code > 4000 && code < 5000 ? code : "Error")
  }

  private closed(socket: Socket, close: "Error" | number) {
    if (this.socket !== socket) return
    this.socket = undefined
    // First the link, so that the calls are not given to it again.
    this.step(["Closed", socket.attempt, close])
    this.release(socket)
  }

  private release(socket: Socket) {
    if (this.socket === socket) this.socket = undefined
    socket.web.close()
    const isOpen = socket.web.readyState !== WebSocket.CONNECTING
    for (const call of socket.calls.values()) this.step(["Released", call, isOpen])
  }

  private send(call: number, request: Bytes) {
    const { socket } = this
    if (!socket) return this.step(["Released", call, false])
    const id = this.transmit({ oneofKind: "rpcCall", rpcCall: RpcCall.fromBinary(unbase64(request)) })
    socket.calls.set(id, call)
    socket.messages.set(call, id)
  }

  private transmit(body: ClientMessage["body"]): bigint {
    this.messageID += 1n
    this.socket?.web.send(ClientMessage.toBinary({ id: this.messageID, seq: 0, body }) as Uint8Array<ArrayBuffer>)
    return this.messageID
  }

  private receive(socket: Socket, { body }: ServerProtocolMessage) {
    this.step(["Heard", socket.attempt])
    switch (body.oneofKind) {
      case "connectionOpen":
        return this.step(["Ready", socket.attempt, false])
      case "pong":
        return this.step(["Pong", socket.attempt])
      case "rpcResult":
        return this.answered(socket, body.rpcResult.reqMsgId, ["Ok", base64(RpcResult.toBinary(body.rpcResult))])
      case "rpcError":
        return this.answered(socket, body.rpcError.reqMsgId, ["Error", base64(RpcError.toBinary(body.rpcError))])
      case "connectionError":
        return this.closed(socket, "Error")
      case "message":
        if (body.message.payload.oneofKind === "update") {
          this.received(body.message.payload.update.updates)
        }
    }
  }

  private answered(socket: Socket, message: bigint, answer: Answer) {
    const call = socket.calls.get(message)
    if (call === undefined) return
    socket.calls.delete(message)
    socket.messages.delete(call)
    this.step(["Answered", call, answer])
  }
}

function now() {
  return Math.floor(performance.now())
}

export const base64 = (bytes: Uint8Array): Bytes => (bytes as Uint8Array & { toBase64(): string }).toBase64()
export const unbase64 = (text: Bytes): Uint8Array =>
  (Uint8Array as unknown as { fromBase64(text: string): Uint8Array }).fromBase64(text)

export { Method }
