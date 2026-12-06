/**
 * Handshake v2 messages (docs/handshake-v2.md, section 5). Every message has exactly one valid
 * encoding and a fixed size; both sides hash the bytes as they appeared on the wire.
 *
 *   inline.v2.clientHello#7930a862 version:int suite:int flags:# supported_suites:int dc:int
 *       expires_in:int client_random:int256 server_key_id:long one_time_key:bytes
 *       static_ciphertext:bytes psk_id:flags.0?long binder:flags.0?int384 = inline.v2.ClientHello;
 *   inline.v2.serverHello#2c3fc797 version:int suite:int flags:# accepted_suites:int
 *       server_random:int256 one_time_ciphertext:bytes server_time:long
 *       verify_data:int384 = inline.v2.ServerHello;
 *   inline.v2.clientFinished#17ff01fb verify_data:int384 = inline.v2.ClientFinished;
 *   inline.v2.handshakeError#c6044e38 code:int = inline.v2.HandshakeError;
 */
import { concatBytes, int32LE, int64LE, readInt32LE, readInt64LE, uint32LE } from "./bytes.js"

export const HandshakeV2Constructor = {
  clientHello: 0x7930a862,
  serverHello: 0x2c3fc797,
  clientFinished: 0x17ff01fb,
  handshakeError: 0xc6044e38,
} as const

export const HANDSHAKE_V2_VERSION = 2

/** Unauthenticated and advisory: a client never falls back to v1 or shows an update notice because of one. */
export const HandshakeV2ErrorCode = {
  unsupportedVersion: 1,
  unsupportedSuite: 2,
  unknownServerKey: 3,
  malformed: 4,
  unavailable: 5,
  higherSuiteAvailable: 6,
} as const
export type HandshakeV2ErrorCode = typeof HandshakeV2ErrorCode[keyof typeof HandshakeV2ErrorCode]

export const HANDSHAKE_V2_MAC_BYTES = 48
export const HANDSHAKE_V2_KEM_VALUE_BYTES = 1665
/** `fe 81 06 00`, 1665 bytes, three zero bytes. */
export const HANDSHAKE_V2_KEM_FIELD_BYTES = 1672
export const CLIENT_HELLO_BYTES = 3412
export const SERVER_HELLO_BYTES = 1780
export const SERVER_HELLO_HEAD_BYTES = SERVER_HELLO_BYTES - HANDSHAKE_V2_MAC_BYTES
export const CLIENT_FINISHED_BYTES = 52
export const HANDSHAKE_ERROR_BYTES = 8

export const ClientHelloOffset = {
  version: 4,
  suite: 8,
  flags: 12,
  supportedSuites: 16,
  dc: 20,
  expiresIn: 24,
  clientRandom: 28,
  serverKeyId: 60,
  oneTimeKey: 68,
  staticCiphertext: 1740,
} as const

const ServerHelloOffset = {
  version: 4,
  suite: 8,
  flags: 12,
  acceptedSuites: 16,
  serverRandom: 20,
  oneTimeCiphertext: 52,
  serverTime: 1724,
  verifyData: SERVER_HELLO_HEAD_BYTES,
} as const

const fixed = (name: string, value: Uint8Array, length: number): Uint8Array => {
  if (value.length !== length) throw new RangeError(`${name} must be ${length} bytes`)
  return value
}

const constructorOf = (body: Uint8Array): number | undefined =>
  body.length < 4 ? undefined : readInt32LE(body, 0) >>> 0

export const handshakeV2Constructor = constructorOf

const encodeKemField = (name: string, value: Uint8Array): Uint8Array =>
  concatBytes(Uint8Array.of(0xfe, 0x81, 0x06, 0x00), fixed(name, value, HANDSHAKE_V2_KEM_VALUE_BYTES), new Uint8Array(3))

/** The 1665-byte value of a `bytes` field at `offset`, or undefined unless its header and padding are exact. */
export const readHandshakeV2KemField = (body: Uint8Array, offset: number): Uint8Array | undefined => {
  if (body.length < offset + HANDSHAKE_V2_KEM_FIELD_BYTES) return undefined
  if (body[offset] !== 0xfe || body[offset + 1] !== 0x81 || body[offset + 2] !== 0x06 || body[offset + 3] !== 0x00) {
    return undefined
  }
  const end = offset + 4 + HANDSHAKE_V2_KEM_VALUE_BYTES
  if (body[end] !== 0 || body[end + 1] !== 0 || body[end + 2] !== 0) return undefined
  return body.slice(offset + 4, end)
}

export interface ClientHello {
  version: number
  suite: number
  flags: number
  /** Bit n is suite n. */
  supportedSuites: number
  dc: number
  /** 0 for a permanent key, 86400 for a temporary key. */
  expiresIn: number
  clientRandom: Uint8Array
  serverKeyId: Uint8Array
  oneTimeKey: Uint8Array
  staticCiphertext: Uint8Array
}

export const encodeClientHello = (value: ClientHello): Uint8Array => concatBytes(
  uint32LE(HandshakeV2Constructor.clientHello),
  int32LE(value.version),
  int32LE(value.suite),
  int32LE(value.flags),
  int32LE(value.supportedSuites),
  int32LE(value.dc),
  int32LE(value.expiresIn),
  fixed("client_random", value.clientRandom, 32),
  fixed("server_key_id", value.serverKeyId, 8),
  encodeKemField("one_time_key", value.oneTimeKey),
  encodeKemField("static_ciphertext", value.staticCiphertext),
)

/**
 * Strict decode of a suite 1 ClientHello without the reserved device-key fields. A server reports
 * a specific error for each failed check and so reads the fields in its own order
 * (`InlineHandshakeV2Server`); this is for tools and tests.
 */
export const decodeClientHello = (body: Uint8Array): ClientHello => {
  if (body.length !== CLIENT_HELLO_BYTES || constructorOf(body) !== HandshakeV2Constructor.clientHello) {
    throw new RangeError("Invalid ClientHello")
  }
  const oneTimeKey = readHandshakeV2KemField(body, ClientHelloOffset.oneTimeKey)
  const staticCiphertext = readHandshakeV2KemField(body, ClientHelloOffset.staticCiphertext)
  if (!oneTimeKey || !staticCiphertext) throw new RangeError("Invalid ClientHello bytes field")
  return {
    version: readInt32LE(body, ClientHelloOffset.version),
    suite: readInt32LE(body, ClientHelloOffset.suite),
    flags: readInt32LE(body, ClientHelloOffset.flags),
    supportedSuites: readInt32LE(body, ClientHelloOffset.supportedSuites),
    dc: readInt32LE(body, ClientHelloOffset.dc),
    expiresIn: readInt32LE(body, ClientHelloOffset.expiresIn),
    clientRandom: body.slice(ClientHelloOffset.clientRandom, ClientHelloOffset.clientRandom + 32),
    serverKeyId: body.slice(ClientHelloOffset.serverKeyId, ClientHelloOffset.serverKeyId + 8),
    oneTimeKey,
    staticCiphertext,
  }
}

export interface ServerHelloHead {
  version: number
  suite: number
  flags: number
  /** Bit n is suite n. */
  acceptedSuites: number
  serverRandom: Uint8Array
  oneTimeCiphertext: Uint8Array
  /** Unix seconds. */
  serverTime: number
}

/** ServerHello without its final `verify_data`: the part the server's Finished MAC covers. */
export const encodeServerHelloHead = (value: ServerHelloHead): Uint8Array => {
  if (!Number.isSafeInteger(value.serverTime)) throw new RangeError("Invalid server_time")
  return concatBytes(
    uint32LE(HandshakeV2Constructor.serverHello),
    int32LE(value.version),
    int32LE(value.suite),
    int32LE(value.flags),
    int32LE(value.acceptedSuites),
    fixed("server_random", value.serverRandom, 32),
    encodeKemField("one_time_ciphertext", value.oneTimeCiphertext),
    int64LE(BigInt(value.serverTime)),
  )
}

export const decodeServerHello = (body: Uint8Array): ServerHelloHead & { head: Uint8Array; verifyData: Uint8Array } => {
  if (body.length !== SERVER_HELLO_BYTES || constructorOf(body) !== HandshakeV2Constructor.serverHello) {
    throw new RangeError("Invalid ServerHello")
  }
  const oneTimeCiphertext = readHandshakeV2KemField(body, ServerHelloOffset.oneTimeCiphertext)
  if (!oneTimeCiphertext) throw new RangeError("Invalid ServerHello bytes field")
  const serverTime = readInt64LE(body, ServerHelloOffset.serverTime)
  if (serverTime < BigInt(Number.MIN_SAFE_INTEGER) || serverTime > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("Invalid server_time")
  }
  return {
    version: readInt32LE(body, ServerHelloOffset.version),
    suite: readInt32LE(body, ServerHelloOffset.suite),
    flags: readInt32LE(body, ServerHelloOffset.flags),
    acceptedSuites: readInt32LE(body, ServerHelloOffset.acceptedSuites),
    serverRandom: body.slice(ServerHelloOffset.serverRandom, ServerHelloOffset.serverRandom + 32),
    oneTimeCiphertext,
    serverTime: Number(serverTime),
    head: body.slice(0, SERVER_HELLO_HEAD_BYTES),
    verifyData: body.slice(ServerHelloOffset.verifyData),
  }
}

export const encodeClientFinished = (verifyData: Uint8Array): Uint8Array =>
  concatBytes(uint32LE(HandshakeV2Constructor.clientFinished), fixed("verify_data", verifyData, HANDSHAKE_V2_MAC_BYTES))

export const decodeClientFinished = (body: Uint8Array): { verifyData: Uint8Array } => {
  if (body.length !== CLIENT_FINISHED_BYTES || constructorOf(body) !== HandshakeV2Constructor.clientFinished) {
    throw new RangeError("Invalid ClientFinished")
  }
  return { verifyData: body.slice(4) }
}

export const encodeHandshakeError = (code: HandshakeV2ErrorCode): Uint8Array =>
  concatBytes(uint32LE(HandshakeV2Constructor.handshakeError), int32LE(code))

export const decodeHandshakeError = (body: Uint8Array): { code: number } => {
  if (body.length !== HANDSHAKE_ERROR_BYTES || constructorOf(body) !== HandshakeV2Constructor.handshakeError) {
    throw new RangeError("Invalid HandshakeError")
  }
  return { code: readInt32LE(body, 4) }
}
