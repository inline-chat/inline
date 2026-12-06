/**
 * Handshake v2, suite 1 (docs/handshake-v2.md): three messages, MLKEM1024-P384 for the client's
 * one-time key and for the server's pinned key, HKDF-SHA-384 over a transcript that covers every
 * byte and the full pinned key. It produces the same 256-byte authorization key, 8-byte key ID and
 * server salt the record layer already uses.
 */
import { concatBytes, equalBytes, int32LE, readInt32LE, readInt64LE, uint32LE } from "./bytes.js"
import { authKeyId, constantTimeEqual } from "./crypto.js"
import { digest } from "./digest.js"
import type { EstablishedAuthorizationKey, ServerAuthorizationKeyStore } from "./handshakeState.js"
import {
  CLIENT_HELLO_BYTES,
  ClientHelloOffset,
  HANDSHAKE_V2_MAC_BYTES,
  HANDSHAKE_V2_VERSION,
  HandshakeV2Constructor,
  HandshakeV2ErrorCode,
  decodeClientFinished,
  decodeHandshakeError,
  decodeServerHello,
  encodeClientFinished,
  encodeClientHello,
  encodeHandshakeError,
  encodeServerHelloHead,
  handshakeV2Constructor,
  readHandshakeV2KemField,
} from "./handshakeV2Schema.js"
import {
  KEM_ENCAPSULATION_KEY_BYTES,
  kemEncapsulate,
  kemGenerateOneTimeKeyPair,
  validateKemEncapsulationKey,
  validateP384Point,
  type KemDecapsulationKey,
  type KemRandomBytes,
} from "./kem.js"

const L = HANDSHAKE_V2_MAC_BYTES
const SHA384_BLOCK_BYTES = 128
const EMPTY = new Uint8Array(0)
const ZERO = new Uint8Array(L)
const TEMPORARY_KEY_SECONDS = 86_400

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (character) => character.charCodeAt(0))
const sha384 = (...parts: readonly Uint8Array[]): Uint8Array => digest("sha384", parts)

export const HANDSHAKE_SUITE_V1 = 0
export const HANDSHAKE_SUITE_1 = 1
/** Bit n is suite n. The v2 suites this implementation can run; bit 0 (v1) is never set. */
export const HANDSHAKE_V2_IMPLEMENTED_SUITES = 1 << HANDSHAKE_SUITE_1

export const hmacSha384 = (key: Uint8Array, ...message: readonly Uint8Array[]): Uint8Array => {
  const block = new Uint8Array(SHA384_BLOCK_BYTES)
  block.set(key.length > SHA384_BLOCK_BYTES ? sha384(key) : key)
  const inner = block.map((byte) => byte ^ 0x36)
  const outer = block.map((byte) => byte ^ 0x5c)
  try {
    return sha384(outer, sha384(inner, ...message))
  } finally {
    block.fill(0)
    inner.fill(0)
    outer.fill(0)
  }
}

/** HKDF-Extract (RFC 5869) with SHA-384. */
export const hkdfExtractSha384 = (salt: Uint8Array, inputKeyMaterial: Uint8Array): Uint8Array =>
  hmacSha384(salt, inputKeyMaterial)

/** HKDF-Expand (RFC 5869) with SHA-384. */
export const hkdfExpandSha384 = (pseudorandomKey: Uint8Array, info: Uint8Array, length: number): Uint8Array => {
  if (!Number.isSafeInteger(length) || length < 1 || length > 255 * L) throw new RangeError("Invalid HKDF output length")
  const output = new Uint8Array(length)
  let previous: Uint8Array = EMPTY
  for (let counter = 1, offset = 0; offset < length; counter += 1) {
    previous = hmacSha384(pseudorandomKey, previous, info, Uint8Array.of(counter))
    output.set(previous.subarray(0, Math.min(L, length - offset)), offset)
    offset += L
  }
  return output
}

/** TLS 1.3's HkdfLabel layout with the prefix "inline v2 ". */
export const handshakeV2ExpandLabel = (
  secret: Uint8Array,
  label: string,
  context: Uint8Array,
  length: number,
): Uint8Array => {
  const full = ascii(`inline v2 ${label}`)
  if (full.length > 255 || context.length > 255 || length > 0xffff) throw new RangeError("Invalid HKDF label")
  return hkdfExpandSha384(
    secret,
    concatBytes(Uint8Array.of(length >> 8, length & 0xff, full.length), full, Uint8Array.of(context.length), context),
    length,
  )
}

const EMPTY_HASH = sha384()
const derived = (secret: Uint8Array): Uint8Array => handshakeV2ExpandLabel(secret, "derived", EMPTY_HASH, L)

/** `H("inline v2 server key" ‖ int32_le(suite) ‖ ek)[0..8]`: eight bytes in order, never an integer. */
export const handshakeV2ServerKeyId = (suite: number, encapsulationKey: Uint8Array): Uint8Array =>
  sha384(ascii("inline v2 server key"), int32LE(suite), encapsulationKey).slice(0, 8)

export interface HandshakeV2Schedule {
  early: Uint8Array
  static: Uint8Array
  handshake: Uint8Array
  master: Uint8Array
}

/** `deviceKey` is reserved for Step 2 and is all zero in suite 1. */
export const deriveHandshakeV2Schedule = (
  staticSecret: Uint8Array,
  oneTimeSecret: Uint8Array,
  deviceKey: Uint8Array = ZERO,
): HandshakeV2Schedule => {
  if (staticSecret.length !== 32 || oneTimeSecret.length !== 32 || deviceKey.length !== L) {
    throw new RangeError("Invalid handshake secret length")
  }
  const early = hkdfExtractSha384(ZERO, deviceKey)
  const staticStage = hkdfExtractSha384(derived(early), staticSecret)
  const handshake = hkdfExtractSha384(derived(staticStage), oneTimeSecret)
  const master = hkdfExtractSha384(derived(handshake), ZERO)
  return { early, static: staticStage, handshake, master }
}

const eraseSchedule = (schedule: HandshakeV2Schedule): void => {
  schedule.early.fill(0)
  schedule.static.fill(0)
  schedule.handshake.fill(0)
  schedule.master.fill(0)
}

const T0_LABEL = ascii("inline protocol handshake v2")
const lengthPrefixed = (value: Uint8Array): Uint8Array[] => [uint32LE(value.length), value]

export interface HandshakeV2TranscriptHashes {
  /** Through ServerHello without its `verify_data`. */
  serverHello: Uint8Array
  /** Through the whole ServerHello. */
  serverFinished: Uint8Array
  /** Through ClientFinished; only the reserved device-key output uses it. */
  clientFinished?: Uint8Array
}

export const handshakeV2TranscriptHashes = (
  serverKey: Uint8Array,
  clientHello: Uint8Array,
  serverHello: Uint8Array,
  clientFinished?: Uint8Array,
): HandshakeV2TranscriptHashes => {
  if (serverKey.length !== KEM_ENCAPSULATION_KEY_BYTES || serverHello.length <= L) {
    throw new RangeError("Invalid transcript input")
  }
  const base = [...lengthPrefixed(T0_LABEL), ...lengthPrefixed(serverKey), ...lengthPrefixed(clientHello)]
  return {
    serverHello: sha384(...base, ...lengthPrefixed(serverHello.subarray(0, serverHello.length - L))),
    serverFinished: sha384(...base, ...lengthPrefixed(serverHello)),
    ...(clientFinished
      ? { clientFinished: sha384(...base, ...lengthPrefixed(serverHello), ...lengthPrefixed(clientFinished)) }
      : {}),
  }
}

export const handshakeV2ServerVerifyData = (handshakeSecret: Uint8Array, serverHelloHash: Uint8Array): Uint8Array =>
  hmacSha384(handshakeV2ExpandLabel(handshakeSecret, "s finished", serverHelloHash, L), serverHelloHash)

export const handshakeV2ClientVerifyData = (
  handshakeSecret: Uint8Array,
  serverHelloHash: Uint8Array,
  serverFinishedHash: Uint8Array,
): Uint8Array =>
  hmacSha384(handshakeV2ExpandLabel(handshakeSecret, "c finished", serverHelloHash, L), serverFinishedHash)

export const handshakeV2Outputs = (
  masterSecret: Uint8Array,
  serverFinishedHash: Uint8Array,
): { authKey: Uint8Array; serverSalt: bigint } => {
  const salt = handshakeV2ExpandLabel(masterSecret, "server salt", serverFinishedHash, 8)
  return {
    authKey: handshakeV2ExpandLabel(masterSecret, "auth key", serverFinishedHash, 256),
    serverSalt: readInt64LE(salt, 0),
  }
}

/** Reserved for Step 2 (section 11). No suite 1 message carries a binder. */
export const handshakeV2DeviceKeyBinder = (
  deviceKey: Uint8Array,
  serverKey: Uint8Array,
  clientHelloWithoutBinder: Uint8Array,
): Uint8Array => {
  const early = hkdfExtractSha384(ZERO, deviceKey)
  const key = handshakeV2ExpandLabel(handshakeV2ExpandLabel(early, "binder", EMPTY_HASH, L), "finished", EMPTY, L)
  return hmacSha384(key, sha384(
    ...lengthPrefixed(T0_LABEL), ...lengthPrefixed(serverKey), ...lengthPrefixed(clientHelloWithoutBinder),
  ))
}

/** Reserved for Step 2 (section 11). */
export const handshakeV2NextDeviceKey = (masterSecret: Uint8Array, clientFinishedHash: Uint8Array): Uint8Array =>
  handshakeV2ExpandLabel(masterSecret, "device next", clientFinishedHash, L)

/**
 * Proof that the caller holds `sourceAuthKey`, bound to one destination key (section 10.1). The
 * server computes the same value from its copies of both keys.
 */
export const handshakeV2KeyMoveProof = (sourceAuthKey: Uint8Array, destinationAuthKey: Uint8Array): Uint8Array => {
  const source = hkdfExtractSha384(ZERO, sourceAuthKey)
  const destination = hkdfExtractSha384(ZERO, destinationAuthKey)
  const key = handshakeV2ExpandLabel(source, "key move", EMPTY, L)
  const binding = handshakeV2ExpandLabel(destination, "key move binding", EMPTY, L)
  try {
    return hmacSha384(
      key, ascii("inline v2 key move"), authKeyId(sourceAuthKey), authKeyId(destinationAuthKey), binding,
    )
  } finally {
    source.fill(0)
    destination.fill(0)
    key.fill(0)
    binding.fill(0)
  }
}

const temporaryKeyFields = (expiresIn: number, serverTime: number): { temporary: boolean; expiresAt?: number } =>
  expiresIn === 0 ? { temporary: false } : { temporary: true, expiresAt: serverTime + TEMPORARY_KEY_SECONDS }

/** A server static key a client pins: suite, the 8-byte ID and the 1665-byte encapsulation key. */
export interface HandshakeV2ServerPin {
  suite: number
  keyId: Uint8Array
  publicKey: Uint8Array
}

/** The server answered with an (unauthenticated) HandshakeError. */
export class HandshakeV2Rejected extends Error {
  constructor(readonly code: number) { super(`Handshake v2 rejected with error ${code}`) }
}

/** The authenticated suite lists show a higher suite both sides run. Use that suite. */
export class HandshakeV2Downgrade extends Error {
  constructor(readonly acceptedSuites: number) { super("Handshake v2 below the highest common suite") }
}

type ClientV2Phase =
  | { kind: "idle" }
  | {
    kind: "hello"
    clientHello: Uint8Array
    oneTime: KemDecapsulationKey
    staticSecret: Uint8Array
    expiresIn: number
  }
  | { kind: "complete" }

export type ClientHandshakeV2Result = {
  /** ClientFinished. Send it; the key is established. */
  request: Uint8Array
  established: EstablishedAuthorizationKey
  /** Authenticated. Take the clock offset from it. */
  serverTime: number
}

export class InlineHandshakeV2Client {
  #phase: ClientV2Phase = { kind: "idle" }

  constructor(private readonly configuration: {
    serverKey: HandshakeV2ServerPin
    randomBytes: KemRandomBytes
    dc?: number
    /** Bit n is suite n: every suite this build implements and holds pins for. */
    supportedSuites?: number
    /** Test vectors only: draw the KEM's randomness from `randomBytes`, on the portable backend. */
    deterministicKem?: boolean
  }) {}

  async begin(temporary: boolean): Promise<Uint8Array> {
    if (this.#phase.kind !== "idle") throw new RangeError("Handshake already started")
    this.#phase = { kind: "complete" }
    const { serverKey, randomBytes } = this.configuration
    const supportedSuites = this.configuration.supportedSuites ?? HANDSHAKE_V2_IMPLEMENTED_SUITES
    if (serverKey.suite !== HANDSHAKE_SUITE_1 || (supportedSuites & (1 << HANDSHAKE_SUITE_1)) === 0 ||
        (supportedSuites & 1) !== 0) {
      throw new RangeError("Unsupported handshake suite")
    }
    validateKemEncapsulationKey(serverKey.publicKey)
    if (!equalBytes(serverKey.keyId, handshakeV2ServerKeyId(serverKey.suite, serverKey.publicKey))) {
      throw new RangeError("Pinned server key ID does not match its key")
    }
    const expiresIn = temporary ? TEMPORARY_KEY_SECONDS : 0
    const oneTime = await kemGenerateOneTimeKeyPair(randomBytes)
    const clientRandom = randomBytes(32)
    const encapsulation = await kemEncapsulate(serverKey.publicKey, randomBytes, this.#deterministic())
    const clientHello = encodeClientHello({
      version: HANDSHAKE_V2_VERSION,
      suite: HANDSHAKE_SUITE_1,
      flags: 0,
      supportedSuites,
      dc: this.configuration.dc ?? 1,
      expiresIn,
      clientRandom,
      serverKeyId: serverKey.keyId,
      oneTimeKey: oneTime.encapsulationKey,
      staticCiphertext: encapsulation.ciphertext,
    })
    this.#phase = { kind: "hello", clientHello, oneTime, staticSecret: encapsulation.sharedSecret, expiresIn }
    return clientHello
  }

  /**
   * Accepts ServerHello or HandshakeError and nothing else; a v1 message in answer to a ClientHello
   * fails here. Throws `HandshakeV2Rejected`, `HandshakeV2Downgrade` or a `RangeError`; in every
   * case the attempt is over and the one-time key is erased.
   */
  async receive(body: Uint8Array): Promise<ClientHandshakeV2Result> {
    const phase = this.#phase
    this.#phase = { kind: "complete" }
    if (phase.kind !== "hello") throw new RangeError("Handshake is not waiting for ServerHello")
    try {
      if (handshakeV2Constructor(body) === HandshakeV2Constructor.handshakeError) {
        throw new HandshakeV2Rejected(decodeHandshakeError(body).code)
      }
      const serverHello = decodeServerHello(body)
      if (serverHello.version !== HANDSHAKE_V2_VERSION || serverHello.suite !== HANDSHAKE_SUITE_1 ||
          serverHello.flags !== 0) {
        throw new RangeError("ServerHello changed the version, suite or flags")
      }
      const oneTimeSecret = await phase.oneTime.decapsulate(serverHello.oneTimeCiphertext)
      const schedule = deriveHandshakeV2Schedule(phase.staticSecret, oneTimeSecret)
      oneTimeSecret.fill(0)
      try {
        const hashes = handshakeV2TranscriptHashes(this.configuration.serverKey.publicKey, phase.clientHello, body)
        if (!constantTimeEqual(
          serverHello.verifyData,
          handshakeV2ServerVerifyData(schedule.handshake, hashes.serverHello),
        )) throw new RangeError("Server Finished does not verify")
        // Everything read from ServerHello below this line is authenticated.
        const supportedSuites = this.configuration.supportedSuites ?? HANDSHAKE_V2_IMPLEMENTED_SUITES
        const accepted = serverHello.acceptedSuites >>> 0
        if ((accepted & (1 << HANDSHAKE_SUITE_1)) === 0) throw new RangeError("Server does not accept the suite in use")
        if (((accepted & supportedSuites) >>> (HANDSHAKE_SUITE_1 + 1)) !== 0) throw new HandshakeV2Downgrade(accepted)
        // Key expiry and the binding message still carry 32-bit times.
        if (serverHello.serverTime <= 0 || serverHello.serverTime + TEMPORARY_KEY_SECONDS >= 2 ** 31) {
          throw new RangeError("Server time is out of range")
        }
        const outputs = handshakeV2Outputs(schedule.master, hashes.serverFinished)
        return {
          request: encodeClientFinished(
            handshakeV2ClientVerifyData(schedule.handshake, hashes.serverHello, hashes.serverFinished),
          ),
          established: {
            key: outputs.authKey,
            keyId: authKeyId(outputs.authKey),
            ...temporaryKeyFields(phase.expiresIn, serverHello.serverTime),
            serverSalt: outputs.serverSalt,
            suite: HANDSHAKE_SUITE_1,
          },
          serverTime: serverHello.serverTime,
        }
      } finally {
        eraseSchedule(schedule)
      }
    } finally {
      phase.oneTime.erase()
      phase.staticSecret.fill(0)
    }
  }

  /** Abandon an attempt that will get no answer. */
  erase(): void {
    const phase = this.#phase
    this.#phase = { kind: "complete" }
    if (phase.kind !== "hello") return
    phase.oneTime.erase()
    phase.staticSecret.fill(0)
  }

  #deterministic(): { mlKemMessage: Uint8Array; p384Scalar: Uint8Array } | undefined {
    if (!this.configuration.deterministicKem) return undefined
    return { mlKemMessage: this.configuration.randomBytes(32), p384Scalar: this.configuration.randomBytes(48) }
  }
}

/** A server static key: the pinned public half and the means to decapsulate with the private half. */
export interface HandshakeV2ServerStaticKey {
  suite: number
  keyId: Uint8Array
  key: KemDecapsulationKey
}

export type HandshakeV2ServerEvent =
  | { kind: "client_hello"; serverKeyId: Uint8Array; supportedSuites: number; temporary: boolean }
  | { kind: "rejected"; code: HandshakeV2ErrorCode }
  | { kind: "client_finished"; outcome: "established" | "mac_mismatch" | "store_failed"; error?: unknown }

export type ServerHandshakeV2Result = {
  /** ServerHello or HandshakeError. A verified ClientFinished is answered with nothing. */
  response?: Uint8Array
  established?: EstablishedAuthorizationKey
  /** Close the connection after sending `response`. */
  close?: boolean
}

type ServerV2Phase =
  | { kind: "hello" }
  | {
    kind: "finished"
    handshakeSecret: Uint8Array
    masterSecret: Uint8Array
    serverHelloHash: Uint8Array
    serverFinishedHash: Uint8Array
    serverTime: number
    expiresIn: number
  }
  | { kind: "complete" }

class Rejection extends Error {
  constructor(readonly code: HandshakeV2ErrorCode) { super("Handshake v2 rejected") }
}

export class InlineHandshakeV2Server {
  #phase: ServerV2Phase = { kind: "hello" }

  constructor(private readonly configuration: {
    staticKeys: readonly HandshakeV2ServerStaticKey[]
    /** Bit n is suite n: the suites this server accepts for new handshakes right now. */
    acceptedSuites: number
    randomBytes: KemRandomBytes
    nowSeconds: () => number
    authorizationKeys: ServerAuthorizationKeyStore
    dc?: number
    onEvent?: (event: HandshakeV2ServerEvent) => void
    /** Test vectors only: draw the KEM's randomness from `randomBytes`, on the portable backend. */
    deterministicKem?: boolean
  }) {}

  /**
   * Throws for input that gets no answer (a wrong message for the state, a ClientFinished that
   * does not verify); the caller closes the connection.
   */
  async receive(body: Uint8Array): Promise<ServerHandshakeV2Result> {
    const phase = this.#phase
    this.#phase = { kind: "complete" }
    switch (phase.kind) {
      case "hello":
        try {
          return await this.#receiveClientHello(body)
        } catch (error) {
          if (!(error instanceof Rejection)) throw error
          this.configuration.onEvent?.({ kind: "rejected", code: error.code })
          return { response: encodeHandshakeError(error.code), close: true }
        }
      case "finished": return this.#receiveClientFinished(body, phase)
      case "complete": throw new RangeError("Handshake v2 is already complete")
    }
  }

  async #receiveClientHello(body: Uint8Array): Promise<ServerHandshakeV2Result> {
    const { configuration } = this
    // This order is part of the protocol: every implementation reports the same error.
    if (body.length < 12 || handshakeV2Constructor(body) !== HandshakeV2Constructor.clientHello) {
      throw new RangeError("Expected ClientHello")
    }
    if (readInt32LE(body, ClientHelloOffset.version) !== HANDSHAKE_V2_VERSION) {
      throw new Rejection(HandshakeV2ErrorCode.unsupportedVersion)
    }
    const accepted = configuration.acceptedSuites >>> 0
    const suite = readInt32LE(body, ClientHelloOffset.suite)
    if (suite !== HANDSHAKE_SUITE_1 || (accepted & (1 << suite)) === 0) {
      throw new Rejection(HandshakeV2ErrorCode.unsupportedSuite)
    }
    if (body.length !== CLIENT_HELLO_BYTES || readInt32LE(body, ClientHelloOffset.flags) !== 0) {
      throw new Rejection(HandshakeV2ErrorCode.malformed)
    }
    const supported = readInt32LE(body, ClientHelloOffset.supportedSuites) >>> 0
    if ((supported & (1 << suite)) === 0 || (supported & 1) !== 0) throw new Rejection(HandshakeV2ErrorCode.malformed)
    if (((supported & accepted) >>> (suite + 1)) !== 0) throw new Rejection(HandshakeV2ErrorCode.higherSuiteAvailable)
    const oneTimeKey = readHandshakeV2KemField(body, ClientHelloOffset.oneTimeKey)
    const staticCiphertext = readHandshakeV2KemField(body, ClientHelloOffset.staticCiphertext)
    if (!oneTimeKey || !staticCiphertext) throw new Rejection(HandshakeV2ErrorCode.malformed)
    const expiresIn = readInt32LE(body, ClientHelloOffset.expiresIn)
    if (readInt32LE(body, ClientHelloOffset.dc) !== (configuration.dc ?? 1) ||
        (expiresIn !== 0 && expiresIn !== TEMPORARY_KEY_SECONDS)) {
      throw new Rejection(HandshakeV2ErrorCode.malformed)
    }
    const serverKeyId = body.slice(ClientHelloOffset.serverKeyId, ClientHelloOffset.serverKeyId + 8)
    const staticKey = configuration.staticKeys.find((candidate) =>
      candidate.suite === suite && equalBytes(candidate.keyId, serverKeyId))
    if (!staticKey) throw new Rejection(HandshakeV2ErrorCode.unknownServerKey)
    try {
      validateKemEncapsulationKey(oneTimeKey)
      validateP384Point(staticCiphertext.subarray(staticCiphertext.length - 97))
    } catch {
      throw new Rejection(HandshakeV2ErrorCode.malformed)
    }
    // The server never encapsulates to one of its own long-term keys.
    if (configuration.staticKeys.some((own) => equalBytes(own.key.encapsulationKey, oneTimeKey))) {
      throw new Rejection(HandshakeV2ErrorCode.malformed)
    }
    configuration.onEvent?.({
      kind: "client_hello", serverKeyId, supportedSuites: supported, temporary: expiresIn !== 0,
    })

    // From here on nothing branches on a secret: a well-formed ClientHello always gets a ServerHello.
    const staticSecret = await staticKey.key.decapsulate(staticCiphertext)
    const deterministic = configuration.deterministicKem
      ? { mlKemMessage: configuration.randomBytes(32), p384Scalar: configuration.randomBytes(48) }
      : undefined
    const oneTime = await kemEncapsulate(oneTimeKey, configuration.randomBytes, deterministic)
    const serverRandom = configuration.randomBytes(32)
    const serverTime = configuration.nowSeconds()
    const head = encodeServerHelloHead({
      version: HANDSHAKE_V2_VERSION,
      suite,
      flags: 0,
      acceptedSuites: accepted,
      serverRandom,
      oneTimeCiphertext: oneTime.ciphertext,
      serverTime,
    })
    const schedule = deriveHandshakeV2Schedule(staticSecret, oneTime.sharedSecret)
    staticSecret.fill(0)
    oneTime.sharedSecret.fill(0)
    const serverKey = staticKey.key.encapsulationKey
    const base = [...lengthPrefixed(T0_LABEL), ...lengthPrefixed(serverKey), ...lengthPrefixed(body)]
    const serverHelloHash = sha384(...base, ...lengthPrefixed(head))
    const serverHello = concatBytes(head, handshakeV2ServerVerifyData(schedule.handshake, serverHelloHash))
    const serverFinishedHash = sha384(...base, ...lengthPrefixed(serverHello))
    schedule.early.fill(0)
    schedule.static.fill(0)
    this.#phase = {
      kind: "finished",
      handshakeSecret: schedule.handshake,
      masterSecret: schedule.master,
      serverHelloHash,
      serverFinishedHash,
      serverTime,
      expiresIn,
    }
    return { response: serverHello }
  }

  async #receiveClientFinished(
    body: Uint8Array,
    phase: Extract<ServerV2Phase, { kind: "finished" }>,
  ): Promise<ServerHandshakeV2Result> {
    try {
      const { verifyData } = decodeClientFinished(body)
      if (!constantTimeEqual(
        verifyData,
        handshakeV2ClientVerifyData(phase.handshakeSecret, phase.serverHelloHash, phase.serverFinishedHash),
      )) {
        this.configuration.onEvent?.({ kind: "client_finished", outcome: "mac_mismatch" })
        throw new RangeError("Client Finished does not verify")
      }
      const outputs = handshakeV2Outputs(phase.masterSecret, phase.serverFinishedHash)
      const established: EstablishedAuthorizationKey = {
        key: outputs.authKey,
        keyId: authKeyId(outputs.authKey),
        ...temporaryKeyFields(phase.expiresIn, phase.serverTime),
        serverSalt: outputs.serverSalt,
        suite: HANDSHAKE_SUITE_1,
      }
      let failure: unknown
      try {
        if ((await this.configuration.authorizationKeys.create(established)) === "created") {
          this.configuration.onEvent?.({ kind: "client_finished", outcome: "established" })
          return { established }
        }
      } catch (error) {
        failure = error
      }
      // The client cannot tell whether the key was stored; it discards the key on this error.
      established.key.fill(0)
      this.configuration.onEvent?.({ kind: "client_finished", outcome: "store_failed", error: failure })
      return { response: encodeHandshakeError(HandshakeV2ErrorCode.unavailable), close: true }
    } finally {
      phase.handshakeSecret.fill(0)
      phase.masterSecret.fill(0)
    }
  }
}
