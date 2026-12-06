/**
 * Writes `vectors/inline-protocol-handshake-v2.json`: the language-neutral corpus every handshake
 * v2 implementation must reproduce (docs/handshake-v2.md, section 13). Everything here runs on the
 * portable KEM backend with fixed randomness, so the output is the same on every run.
 */
import { mkdir } from "node:fs/promises"
import {
  HANDSHAKE_SUITE_1,
  HANDSHAKE_V2_VERSION,
  HandshakeV2Constructor,
  HandshakeV2ErrorCode,
  InlineHandshakeV2Client,
  InlineHandshakeV2Server,
  authKeyId,
  bytesToHex,
  concatBytes,
  decodeClientHello,
  decodeServerHello,
  deriveHandshakeV2Schedule,
  encodeClientFinished,
  encodeServerHelloHead,
  handshakeV2ClientVerifyData,
  handshakeV2DeviceKeyBinder,
  handshakeV2KeyMoveProof,
  handshakeV2NextDeviceKey,
  handshakeV2Outputs,
  handshakeV2ServerKeyId,
  handshakeV2ServerVerifyData,
  handshakeV2TranscriptHashes,
  hexToBytes,
  int32LE,
  int64LE,
  kemEncapsulate,
  kemKeyPairFromComponents,
  kemKeyPairFromSeed,
  portableKemBackend,
  setKemBackend,
  type EstablishedAuthorizationKey,
  type HandshakeV2ServerStaticKey,
} from "../src/secure/index.js"

setKemBackend(portableKemBackend)

type CfrgVector = {
  seed: string
  randomness: string
  encapsulation_key: string
  decapsulation_key_pq: string
  decapsulation_key_t: string
  ciphertext: string
  shared_secret: string
}

const cfrg = await Bun.file(new URL("./cfrg-mlkem1024-p384.json", import.meta.url)).json() as CfrgVector[]

const sequence = (length: number, start = 0): Uint8Array =>
  Uint8Array.from({ length }, (_, index) => (start + index * 7) & 0xff)

const recordingRandom = (seed: number) => {
  let call = 0
  const calls: Array<{ length: number; hex: string }> = []
  return {
    calls,
    randomBytes: (length: number): Uint8Array => {
      const bytes = sequence(length, seed + call * 29)
      call += 1
      calls.push({ length, hex: bytesToHex(bytes) })
      return bytes
    },
  }
}

const SERVER_TIME = 1_796_500_000
const SERVER_KEY_SEED = sequence(32, 0x5a)
const OTHER_SERVER_KEY_SEED = sequence(32, 0xa5)

const serverKeyPair = await kemKeyPairFromSeed(SERVER_KEY_SEED)
const serverKeyId = handshakeV2ServerKeyId(HANDSHAKE_SUITE_1, serverKeyPair.encapsulationKey)
const otherServerKeyPair = await kemKeyPairFromSeed(OTHER_SERVER_KEY_SEED)
const staticKeys: HandshakeV2ServerStaticKey[] = [
  { suite: HANDSHAKE_SUITE_1, keyId: serverKeyId, key: serverKeyPair },
  {
    suite: HANDSHAKE_SUITE_1,
    keyId: handshakeV2ServerKeyId(HANDSHAKE_SUITE_1, otherServerKeyPair.encapsulationKey),
    key: otherServerKeyPair,
  },
]

const generateTranscript = async (temporary: boolean, supportedSuites = 0b10, seed = temporary ? 0x71 : 0x11) => {
  const clientRandom = recordingRandom(seed)
  const serverRandom = recordingRandom(seed + 0x40)
  let serverEstablished: EstablishedAuthorizationKey | undefined
  const server = new InlineHandshakeV2Server({
    staticKeys,
    acceptedSuites: 0b10,
    randomBytes: serverRandom.randomBytes,
    nowSeconds: () => SERVER_TIME,
    authorizationKeys: { create: async (key) => { serverEstablished = key; return "created" } },
    deterministicKem: true,
  })
  const client = new InlineHandshakeV2Client({
    serverKey: { suite: HANDSHAKE_SUITE_1, keyId: serverKeyId, publicKey: serverKeyPair.encapsulationKey },
    randomBytes: clientRandom.randomBytes,
    deterministicKem: true,
    supportedSuites,
  })
  const clientHello = await client.begin(temporary)
  const serverHello = (await server.receive(clientHello)).response!
  const result = await client.receive(serverHello)
  const finished = await server.receive(result.request)
  if (finished.response || !serverEstablished ||
      bytesToHex(serverEstablished.key) !== bytesToHex(result.established.key) ||
      serverEstablished.serverSalt !== result.established.serverSalt) {
    throw new Error("Deterministic handshake v2 transcript did not establish one shared key")
  }
  // Recompute every intermediate from the wire bytes and the two private keys.
  const decodedHello = decodeClientHello(clientHello)
  const decodedServerHello = decodeServerHello(serverHello)
  const oneTime = await kemKeyPairFromComponents(
    hexToBytes(clientRandom.calls[0]!.hex),
    hexToBytes(clientRandom.calls[1]!.hex),
  )
  const staticSecret = await serverKeyPair.decapsulate(decodedHello.staticCiphertext)
  const oneTimeSecret = await oneTime.decapsulate(decodedServerHello.oneTimeCiphertext)
  const schedule = deriveHandshakeV2Schedule(staticSecret, oneTimeSecret)
  const hashes = handshakeV2TranscriptHashes(serverKeyPair.encapsulationKey, clientHello, serverHello, result.request)
  return {
    temporary,
    serverTime: SERVER_TIME,
    // In call order: one-time ML-KEM seed (d ‖ z), one-time P-384 scalar, client_random,
    // ML-KEM message and ephemeral P-384 scalar of the encapsulation to the server key.
    clientRandomCalls: clientRandom.calls,
    // In call order: ML-KEM message and ephemeral P-384 scalar of the encapsulation to the
    // one-time key, server_random.
    serverRandomCalls: serverRandom.calls,
    clientHelloHex: bytesToHex(clientHello),
    serverHelloHex: bytesToHex(serverHello),
    clientFinishedHex: bytesToHex(result.request),
    staticSecretHex: bytesToHex(staticSecret),
    oneTimeSecretHex: bytesToHex(oneTimeSecret),
    schedule: {
      earlyHex: bytesToHex(schedule.early),
      staticHex: bytesToHex(schedule.static),
      handshakeHex: bytesToHex(schedule.handshake),
      masterHex: bytesToHex(schedule.master),
    },
    transcriptHashes: {
      serverHelloHex: bytesToHex(hashes.serverHello),
      serverFinishedHex: bytesToHex(hashes.serverFinished),
      clientFinishedHex: bytesToHex(hashes.clientFinished!),
    },
    authKeyHex: bytesToHex(result.established.key),
    authKeyIdHex: bytesToHex(result.established.keyId),
    serverSalt: result.established.serverSalt.toString(),
    ...(result.established.expiresAt === undefined ? {} : { expiresAt: result.established.expiresAt }),
    internal: { staticSecret, oneTimeSecret, schedule, hashes, clientHello, serverHello },
  }
}

const permanent = await generateTranscript(false)
const temporary = await generateTranscript(true)
// A build that also implements suite 2, talking suite 1 to a server that accepts only suite 1.
const twoSuiteClient = await generateTranscript(false, 0b110, 0x33)
const publicTranscript = ({ internal: _internal, ...rest }: Awaited<ReturnType<typeof generateTranscript>>) => rest

/** A ServerHello with a valid MAC for a transcript's ClientHello and one field changed. */
const forgeServerHello = (
  change: { acceptedSuites?: number; serverTime?: number },
  transcript: Awaited<ReturnType<typeof generateTranscript>> = permanent,
) => {
  const original = decodeServerHello(transcript.internal.serverHello)
  const head = encodeServerHelloHead({
    version: HANDSHAKE_V2_VERSION,
    suite: HANDSHAKE_SUITE_1,
    flags: 0,
    acceptedSuites: change.acceptedSuites ?? original.acceptedSuites,
    serverRandom: original.serverRandom,
    oneTimeCiphertext: original.oneTimeCiphertext,
    serverTime: change.serverTime ?? original.serverTime,
  })
  const placeholder = concatBytes(head, new Uint8Array(48))
  const hashes = handshakeV2TranscriptHashes(
    serverKeyPair.encapsulationKey, transcript.internal.clientHello, placeholder,
  )
  return bytesToHex(concatBytes(
    head, handshakeV2ServerVerifyData(transcript.internal.schedule.handshake, hashes.serverHello),
  ))
}

type Patch = { offset: number; hex: string }
const patch = (offset: number, bytes: Uint8Array): Patch => ({ offset, hex: bytesToHex(bytes) })
const int = (value: number): Uint8Array => int32LE(value)

const offCurveOneTimeKey = (() => {
  const point = decodeClientHello(permanent.internal.clientHello).oneTimeKey.slice(1568)
  point[96]! ^= 1
  return point
})()

const implicitRejection = await (async () => {
  const vector = cfrg[0]!
  const key = await kemKeyPairFromSeed(hexToBytes(vector.seed))
  const ciphertext = hexToBytes(vector.ciphertext)
  ciphertext[100]! ^= 0x01
  return {
    seedHex: vector.seed,
    // The CFRG ciphertext with bit 0 of byte 100 flipped: decapsulation must return this secret,
    // never an error (FIPS 203 implicit rejection).
    ciphertextHex: bytesToHex(ciphertext),
    sharedSecretHex: bytesToHex(await key.decapsulate(ciphertext)),
  }
})()

// The draft's EncapsDerand randomness: the ML-KEM message, then the ephemeral P-384 scalar.
for (const vector of cfrg) {
  const randomness = hexToBytes(vector.randomness)
  const result = await kemEncapsulate(hexToBytes(vector.encapsulation_key), () => { throw new Error("unused") }, {
    mlKemMessage: randomness.slice(0, 32),
    p384Scalar: randomness.slice(32),
  })
  if (bytesToHex(result.ciphertext) !== vector.ciphertext || bytesToHex(result.sharedSecret) !== vector.shared_secret) {
    throw new Error("Encapsulation does not reproduce a CFRG vector")
  }
}

const keyMove = [
  { source: sequence(256, 0x03), destination: sequence(256, 0x91) },
  { source: sequence(256, 0xc4), destination: sequence(256, 0x2f) },
].map(({ source, destination }) => ({
  sourceAuthKeyHex: bytesToHex(source),
  destinationAuthKeyHex: bytesToHex(destination),
  sourceAuthKeyIdHex: bytesToHex(authKeyId(source)),
  destinationAuthKeyIdHex: bytesToHex(authKeyId(destination)),
  proofHex: bytesToHex(handshakeV2KeyMoveProof(source, destination)),
}))

const deviceKey = sequence(48, 0x3c)
const pskId = sequence(8, 0xd0)
const clientHelloWithPsk = (() => {
  const body = concatBytes(permanent.internal.clientHello, pskId)
  body.set(int(1), 12)
  return body
})()
const deviceSchedule = deriveHandshakeV2Schedule(
  permanent.internal.staticSecret, permanent.internal.oneTimeSecret, deviceKey,
)

const corpus = {
  formatVersion: 1,
  protocol: "Inline Protocol handshake v2",
  suite: HANDSHAKE_SUITE_1,
  constructors: Object.fromEntries(
    Object.entries(HandshakeV2Constructor).map(([name, id]) => [name, id.toString(16).padStart(8, "0")]),
  ),
  kem: {
    name: "MLKEM1024-P384",
    reference: "draft-irtf-cfrg-concrete-hybrid-kems-04, Appendix B.3",
    // seed → SHAKE256(seed, 112) → mlKemSeed (d ‖ z, 64 bytes) ‖ p384Scalar (48 bytes).
    // randomness → ML-KEM message (32 bytes) ‖ ephemeral P-384 scalar (48 bytes).
    cfrg: cfrg.map((vector) => ({
      seedHex: vector.seed,
      mlKemSeedHex: vector.decapsulation_key_pq,
      p384ScalarHex: vector.decapsulation_key_t,
      encapsulationKeyHex: vector.encapsulation_key,
      randomnessHex: vector.randomness,
      ciphertextHex: vector.ciphertext,
      sharedSecretHex: vector.shared_secret,
    })),
    // Patches apply to cfrg[0].encapsulationKey. Each result must be refused before encapsulating.
    rejectedEncapsulationKeys: [
      { name: "ML-KEM coefficient 0 is 4095, not below q", patches: [patch(0, Uint8Array.of(0xff, 0x0f))] },
      { name: "ML-KEM coefficient 1 is 3329 = q", patches: [patch(1, Uint8Array.of(0x10, 0xd0))] },
      { name: "P-384 point prefix is 02", patches: [patch(1568, Uint8Array.of(0x02))] },
      { name: "P-384 point is off the curve", patches: [patch(1664, Uint8Array.of(hexToBytes(cfrg[0]!.encapsulation_key)[1664]! ^ 1))] },
      { name: "P-384 X coordinate is not below p", patches: [patch(1569, new Uint8Array(48).fill(0xff))] },
      { name: "one byte short", patches: [], length: 1664 },
      { name: "one byte long", patches: [], length: 1666 },
    ],
    // Patches apply to cfrg[0].ciphertext. Decapsulation with cfrg[0]'s key must refuse each.
    rejectedCiphertexts: [
      { name: "ephemeral P-384 point prefix is 03", patches: [patch(1568, Uint8Array.of(0x03))] },
      { name: "ephemeral P-384 point is off the curve", patches: [patch(1664, Uint8Array.of(hexToBytes(cfrg[0]!.ciphertext)[1664]! ^ 1))] },
      { name: "one byte short", patches: [], length: 1664 },
    ],
    implicitRejection,
  },
  serverKeys: [SERVER_KEY_SEED, OTHER_SERVER_KEY_SEED].map((seed, index) => ({
    suite: HANDSHAKE_SUITE_1,
    seedHex: bytesToHex(seed),
    keyIdHex: bytesToHex(staticKeys[index]!.keyId),
    publicKeyHex: bytesToHex(staticKeys[index]!.key.encapsulationKey),
  })),
  // Both transcripts use serverKeys[0], dc 1, supported_suites 2 and accepted_suites 2.
  transcripts: { permanent: publicTranscript(permanent), temporary: publicTranscript(temporary) },
  // Patches apply to transcripts.permanent.clientHello; `length` then truncates or zero-extends.
  // A server holding both serverKeys and accepting `serverAcceptedSuites` (default 2) must answer
  // with exactly this HandshakeError code, or close without a message for "close".
  rejectedClientHellos: [
    { name: "wrong constructor", patches: [patch(0, int(0x12345678))], expect: "close" },
    { name: "shorter than constructor, version and suite", patches: [], length: 8, expect: "close" },
    { name: "version 3", patches: [patch(4, int(3))], expect: HandshakeV2ErrorCode.unsupportedVersion },
    { name: "version 1", patches: [patch(4, int(1))], expect: HandshakeV2ErrorCode.unsupportedVersion },
    { name: "version is checked before length", patches: [patch(4, int(3))], length: 12, expect: HandshakeV2ErrorCode.unsupportedVersion },
    { name: "suite 0", patches: [patch(8, int(0))], expect: HandshakeV2ErrorCode.unsupportedSuite },
    { name: "suite 2", patches: [patch(8, int(2))], expect: HandshakeV2ErrorCode.unsupportedSuite },
    { name: "suite is checked before length", patches: [patch(8, int(2))], length: 12, expect: HandshakeV2ErrorCode.unsupportedSuite },
    { name: "suite 1 is not accepted by this server", patches: [], serverAcceptedSuites: 0b100, expect: HandshakeV2ErrorCode.unsupportedSuite },
    { name: "four bytes short", patches: [], length: 3408, expect: HandshakeV2ErrorCode.malformed },
    { name: "four bytes long", patches: [], length: 3416, expect: HandshakeV2ErrorCode.malformed },
    { name: "flags bit 0 (device key, reserved)", patches: [patch(12, int(1))], expect: HandshakeV2ErrorCode.malformed },
    { name: "flags bit 0 with the reserved fields present", patches: [patch(12, int(1))], length: 3468, expect: HandshakeV2ErrorCode.malformed },
    { name: "flags bit 1", patches: [patch(12, int(2))], expect: HandshakeV2ErrorCode.malformed },
    { name: "supported_suites is empty", patches: [patch(16, int(0))], expect: HandshakeV2ErrorCode.malformed },
    { name: "supported_suites lacks the suite in use", patches: [patch(16, int(0b100))], expect: HandshakeV2ErrorCode.malformed },
    { name: "supported_suites has bit 0", patches: [patch(16, int(0b11))], expect: HandshakeV2ErrorCode.malformed },
    { name: "a higher common suite exists", patches: [patch(16, int(0b110))], serverAcceptedSuites: 0b110, expect: HandshakeV2ErrorCode.higherSuiteAvailable },
    { name: "supported_suites is checked before the bytes fields", patches: [patch(16, int(0)), patch(68, Uint8Array.of(0xfd))], expect: HandshakeV2ErrorCode.malformed },
    { name: "one_time_key header", patches: [patch(68, Uint8Array.of(0xfe, 0x82, 0x06, 0x00))], expect: HandshakeV2ErrorCode.malformed },
    { name: "one_time_key padding", patches: [patch(1739, Uint8Array.of(1))], expect: HandshakeV2ErrorCode.malformed },
    { name: "static_ciphertext header", patches: [patch(1740, Uint8Array.of(0xfe, 0x80, 0x06, 0x00))], expect: HandshakeV2ErrorCode.malformed },
    { name: "static_ciphertext padding", patches: [patch(3409, Uint8Array.of(1))], expect: HandshakeV2ErrorCode.malformed },
    { name: "dc 2", patches: [patch(20, int(2))], expect: HandshakeV2ErrorCode.malformed },
    { name: "expires_in 3600", patches: [patch(24, int(3600))], expect: HandshakeV2ErrorCode.malformed },
    { name: "expires_in -1", patches: [patch(24, int(-1))], expect: HandshakeV2ErrorCode.malformed },
    { name: "unknown server_key_id", patches: [patch(60, new Uint8Array(8).fill(0xee))], expect: HandshakeV2ErrorCode.unknownServerKey },
    { name: "dc is checked before server_key_id", patches: [patch(20, int(2)), patch(60, new Uint8Array(8).fill(0xee))], expect: HandshakeV2ErrorCode.malformed },
    { name: "server_key_id is checked before the KEM checks", patches: [patch(60, new Uint8Array(8).fill(0xee)), patch(72, Uint8Array.of(0xff, 0x0f))], expect: HandshakeV2ErrorCode.unknownServerKey },
    { name: "one_time_key ML-KEM coefficient not below q", patches: [patch(72, Uint8Array.of(0xff, 0x0f))], expect: HandshakeV2ErrorCode.malformed },
    { name: "one_time_key P-384 point is off the curve", patches: [patch(72 + 1568, offCurveOneTimeKey)], expect: HandshakeV2ErrorCode.malformed },
    { name: "one_time_key is this server's own static key", patches: [patch(72, serverKeyPair.encapsulationKey)], expect: HandshakeV2ErrorCode.malformed },
    { name: "one_time_key is this server's other static key", patches: [patch(72, otherServerKeyPair.encapsulationKey)], expect: HandshakeV2ErrorCode.malformed },
    { name: "static_ciphertext P-384 point prefix is 02", patches: [patch(1744 + 1568, Uint8Array.of(0x02))], expect: HandshakeV2ErrorCode.malformed },
  ],
  // Each is a complete ServerHello answering transcripts.permanent.clientHello with a valid MAC.
  // The client must refuse it after verifying the MAC.
  rejectedAuthenticatedServerHellos: [
    { name: "accepted_suites lacks the suite in use", serverHelloHex: forgeServerHello({ acceptedSuites: 0b100 }) },
    { name: "server_time is 0", serverHelloHex: forgeServerHello({ serverTime: 0 }) },
    { name: "server_time is negative", serverHelloHex: forgeServerHello({ serverTime: -1 }) },
    { name: "server_time + 86400 reaches 2^31", serverHelloHex: forgeServerHello({ serverTime: 2 ** 31 - 86_400 }) },
  ],
  // The same, and the client must accept: a higher suite the server accepts but this client does
  // not implement is not a downgrade.
  acceptedAuthenticatedServerHellos: [
    { name: "server also accepts suite 2, client implements only suite 1", serverHelloHex: forgeServerHello({ acceptedSuites: 0b110 }) },
    { name: "largest server_time", serverHelloHex: forgeServerHello({ serverTime: 2 ** 31 - 86_401 }) },
  ],
  // A client whose supported_suites is 6 (suites 1 and 2) runs suite 1. `serverHelloHex` is the
  // honest answer of a server that accepts only suite 1 and completes. `downgradeServerHelloHex`
  // has a valid MAC and accepted_suites 6: the client must refuse it as a downgrade.
  twoSuiteClient: {
    supportedSuites: 0b110,
    clientRandomCalls: twoSuiteClient.clientRandomCalls,
    clientHelloHex: twoSuiteClient.clientHelloHex,
    serverHelloHex: twoSuiteClient.serverHelloHex,
    clientFinishedHex: twoSuiteClient.clientFinishedHex,
    authKeyHex: twoSuiteClient.authKeyHex,
    downgradeServerHelloHex: forgeServerHello({ acceptedSuites: 0b110 }, twoSuiteClient),
  },
  // Patches apply to transcripts.permanent.serverHello. A client must refuse each.
  rejectedServerHellos: [
    { name: "wrong constructor", patches: [patch(0, int(0x05162463))] },
    { name: "version 1", patches: [patch(4, int(1))] },
    { name: "suite 2", patches: [patch(8, int(2))] },
    { name: "flags bit 0", patches: [patch(12, int(1))] },
    { name: "accepted_suites rewritten", patches: [patch(16, int(0b110))] },
    { name: "one_time_ciphertext header", patches: [patch(52, Uint8Array.of(0xfe, 0x82, 0x06, 0x00))] },
    { name: "one_time_ciphertext padding", patches: [patch(1723, Uint8Array.of(1))] },
    { name: "server_time rewritten", patches: [patch(1724, int64LE(BigInt(SERVER_TIME + 1)))] },
    { name: "verify_data last bit", patches: [patch(1779, Uint8Array.of(hexToBytes(permanent.serverHelloHex)[1779]! ^ 1))] },
    { name: "four bytes short", patches: [], length: 1776 },
    { name: "four bytes long", patches: [], length: 1784 },
  ],
  // proof = HMAC(ExpandLabel(Extract(0^48, source), "key move", "", 48),
  //   "inline v2 key move" ‖ source key ID ‖ destination key ID ‖
  //   ExpandLabel(Extract(0^48, destination), "key move binding", "", 48))
  keyMove,
  // Reserved for Step 2 (docs/handshake-v2.md, section 11). No suite 1 message carries these;
  // they pin the layout. `clientHelloWithoutBinder` is transcripts.permanent.clientHello with
  // flags 1 and psk_id appended; the schedule replaces 0^48 with the device key in `early`.
  reservedDeviceKey: {
    deviceKeyHex: bytesToHex(deviceKey),
    pskIdHex: bytesToHex(pskId),
    clientHelloWithoutBinderHex: bytesToHex(clientHelloWithPsk),
    binderHex: bytesToHex(handshakeV2DeviceKeyBinder(deviceKey, serverKeyPair.encapsulationKey, clientHelloWithPsk)),
    schedule: {
      earlyHex: bytesToHex(deviceSchedule.early),
      staticHex: bytesToHex(deviceSchedule.static),
      handshakeHex: bytesToHex(deviceSchedule.handshake),
      masterHex: bytesToHex(deviceSchedule.master),
    },
    // From transcripts.permanent's master secret and its hash through ClientFinished.
    nextDeviceKeyHex: bytesToHex(handshakeV2NextDeviceKey(
      permanent.internal.schedule.master, permanent.internal.hashes.clientFinished!,
    )),
  },
} as const

// Guard against a generator that drifted from the state machines it documents.
{
  const check = handshakeV2Outputs(permanent.internal.schedule.master, permanent.internal.hashes.serverFinished)
  const finished = encodeClientFinished(handshakeV2ClientVerifyData(
    permanent.internal.schedule.handshake,
    permanent.internal.hashes.serverHello,
    permanent.internal.hashes.serverFinished,
  ))
  if (bytesToHex(check.authKey) !== permanent.authKeyHex || bytesToHex(finished) !== permanent.clientFinishedHex) {
    throw new Error("Recomputed schedule does not match the transcript")
  }
}

const output = process.argv[2]
  ? new URL(process.argv[2], `file://${process.cwd()}/`)
  : new URL("../vectors/inline-protocol-handshake-v2.json", import.meta.url)
await mkdir(new URL(".", output), { recursive: true })
await Bun.write(output, `${JSON.stringify(corpus, null, 2)}\n`)
console.log(`wrote ${output.pathname}`)
