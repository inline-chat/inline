/**
 * The shared client core in WebAssembly. It is only logic: see `account.ts` for a host that gives it
 * a socket, a clock and a store, and `conformance/realtime/README.md` for the steps and outputs.
 */

/** Protobuf bytes in base64. */
export type Bytes = string
/** `user`, `space:<id>`, `chat:<id>`, or `dm:<user id>`. */
export type Bucket = string
export type Cursor = [seq: number, date: number]
export type Answer = ["Ok", Bytes] | ["Error", Bytes]

export type Start = {
  config?: { bootstrap?: "Snapshot"; pageLimit?: number; syncs?: false }
  restored?: { lastSyncDate?: number; cursors?: [Bucket, seq: number, date: number][]; directChats?: [number, number][] }
}

export type StoreResult =
  | ["Done"]
  | ["Committed", seq: number, date: number, probe: boolean]
  | ["Conflict", seq: number, date: number]
  | ["Failed", permanent: boolean]

export type Step =
  | ["SignedIn" | "Foreground" | "Hold" | "Network", boolean]
  | ["RouteChanged" | "Wake" | "Timeout" | "Discover" | "SeedCurrent"]
  | ["Progress" | "Heard" | "Pong", attempt: number]
  | ["Ready", attempt: number, ordered: boolean]
  | ["Closed", attempt: number, close: "Error" | "KeyLost" | number]
  | ["Acked" | "Refused" | "CancelCall", call: number]
  | ["Answered", call: number, Answer]
  | ["Released", call: number, transmitted: boolean]
  | ["Updates", Bytes[]]
  | ["Stored", op: string, StoreResult]
  | ["Call", request: Bytes, "Direct", "Read" | "Safe" | "IfLost" | "Once", timeout: number | null]

export type Write =
  | ["Apply", Bucket, "Live" | "Fetched", expected: Cursor, through: Cursor, Bytes[], sidecars: Bytes | null]
  | ["ApplyDirect", Bytes[]]
  | ["Repair", Bucket, expected: Cursor, target: Cursor, reason: string]
  | ["Seed", Bucket, expected: Cursor, cursor: Cursor]
  | ["SaveCheckpoint", date: number]

export type Outcome =
  | ["Answered", Answer]
  | ["Unknown" | "Refused" | "Full"]
  | ["Expired" | "Cancelled", sent: boolean]

export type Link = "Idle" | "WaitingForNetwork" | "Connecting" | "Online"

export type Output =
  | ["Open" | "Ping", attempt: number]
  | ["Close", attempt: number, why: string]
  | ["Send", call: number, Bytes]
  | ["Forget", call: number]
  | ["Finished", call: number, Outcome]
  | ["Store", op: string, Write]
  | ["Status", Link, catchingUp: boolean]
  | ["Problem", Bucket | null, string]
  | ["Timeout", at: number | null]

type Functions = {
  memory: WebAssembly.Memory
  inline_core_abi_version(): number
  inline_core_alloc(length: number): number
  inline_core_dealloc(bytes: number, length: number): void
  inline_core_open(start: number, length: number): number
  inline_core_step(core: number, step: number, length: number): void
  inline_core_output(core: number): number
  inline_core_output_len(core: number): number
  inline_core_close(core: number): void
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** `isBroken` means that the core is gone. Without it, what was asked made no sense and changed nothing. */
export class CoreError extends Error {
  constructor(message: string, readonly isBroken: boolean) {
    super(message)
  }
}

/**
 * The compiled module. One serves any number of accounts.
 *
 * A bug in the core ends the whole instance, because WebAssembly cannot unwind. If this `isBroken` after
 * an error, open every account on it again from its store, on a newly loaded module.
 */
export class SharedCore {
  isBroken = false

  private constructor(private readonly functions: Functions) {}

  static async load(module: BufferSource | WebAssembly.Module): Promise<SharedCore> {
    const compiled = module instanceof WebAssembly.Module ? module : await WebAssembly.compile(module)
    const instance = await WebAssembly.instantiate(compiled, {})
    const functions = instance.exports as unknown as Functions
    if (functions.inline_core_abi_version() !== 1) throw new CoreError("another version of the core", true)
    return new SharedCore(functions)
  }

  /** A core for one account and one run. `seed` is a random number of 64 bits. */
  open(start: Start, now: number, seed: bigint): CoreInstance {
    const text = JSON.stringify({ config: {}, restored: {}, ...start, start: now, seed: seed.toString() })
    return this.guard(() => {
      const handle = this.lend(text, (bytes, length) => this.functions.inline_core_open(bytes, length))
      try {
        this.read(handle)
      } catch (error) {
        this.functions.inline_core_close(handle)
        throw error
      }
      return new CoreInstance(this, handle)
    })
  }

  /** @internal */
  step(handle: number, line: string): { id?: number; out: Output[] } {
    return this.guard(() => {
      this.lend(line, (bytes, length) => this.functions.inline_core_step(handle, bytes, length))
      return this.read(handle) as { id?: number; out: Output[] }
    })
  }

  /** @internal */
  close(handle: number) {
    if (!this.isBroken) this.guard(() => this.functions.inline_core_close(handle))
  }

  /** Runs `body`. Whatever it throws that is not the core's own answer ended the instance in the middle of a change. */
  private guard<T>(body: () => T): T {
    if (this.isBroken) throw new CoreError("the core is broken", true)
    try {
      return body()
    } catch (error) {
      if (error instanceof CoreError) throw error
      this.isBroken = true
      throw new CoreError(String(error), true)
    }
  }

  private lend<T>(text: string, body: (bytes: number, length: number) => T): T {
    const data = encoder.encode(text)
    const bytes = this.functions.inline_core_alloc(data.length)
    new Uint8Array(this.functions.memory.buffer, bytes, data.length).set(data)
    const result = body(bytes, data.length)
    this.functions.inline_core_dealloc(bytes, data.length)
    return result
  }

  private read(handle: number): object {
    // The memory may have moved while the core ran.
    const { memory, inline_core_output, inline_core_output_len } = this.functions
    const bytes = new Uint8Array(memory.buffer, inline_core_output(handle), inline_core_output_len(handle))
    const answer = JSON.parse(decoder.decode(bytes)) as { error?: string; broken?: boolean }
    if (answer.error !== undefined) throw new CoreError(answer.error, answer.broken === true)
    return answer
  }
}

/** One account's core. */
export class CoreInstance {
  private isOpen = true

  /** @internal */
  constructor(private readonly core: SharedCore, private readonly handle: number) {}

  /** Does one step. `take` leaves all outputs after the first few for the next step. */
  step(at: number, step: Step, take?: number): { id?: number; out: Output[] } {
    if (!this.isOpen) throw new CoreError("closed", true)
    return this.core.step(this.handle, JSON.stringify({ at, do: step, take }))
  }

  close() {
    if (!this.isOpen) return
    this.isOpen = false
    this.core.close(this.handle)
  }
}
