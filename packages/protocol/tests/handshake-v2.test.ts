import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHmac, hkdfSync, randomBytes as nodeRandomBytes } from "node:crypto"
import {
  CLIENT_FINISHED_BYTES,
  CLIENT_HELLO_BYTES,
  HANDSHAKE_SUITE_1,
  HandshakeV2Downgrade,
  HandshakeV2ErrorCode,
  HandshakeV2Rejected,
  InlineHandshakeV2Client,
  InlineHandshakeV2Server,
  SERVER_HELLO_BYTES,
  authKeyId,
  bytesToHex,
  decodeClientHello,
  decodeHandshakeError,
  decodeServerHello,
  deriveHandshakeV2Schedule,
  encodeReqPqMulti,
  encodeResPq,
  getKemBackend,
  handshakeV2DeviceKeyBinder,
  handshakeV2ExpandLabel,
  handshakeV2KeyMoveProof,
  handshakeV2NextDeviceKey,
  handshakeV2ServerKeyId,
  handshakeV2TranscriptHashes,
  hexToBytes,
  hkdfExpandSha384,
  hkdfExtractSha384,
  hmacSha384,
  kemEncapsulate,
  kemGenerateOneTimeKeyPair,
  kemKeyPairFromComponents,
  kemKeyPairFromSeed,
  portableKemBackend,
  setKemBackend,
  validateKemEncapsulationKey,
  type EstablishedAuthorizationKey,
  type HandshakeV2ServerEvent,
  type HandshakeV2ServerStaticKey,
  type HybridKemBackend,
} from "../src/secure/index.js"
import { installNodeKemBackend, nodeKemBackend } from "../src/secure/node.js"

type Patch = { offset: number; hex: string }
type Patched = { name: string; patches: Patch[]; length?: number }
type Transcript = {
  temporary: boolean
  serverTime: number
  clientRandomCalls: Array<{ length: number; hex: string }>
  serverRandomCalls: Array<{ length: number; hex: string }>
  clientHelloHex: string
  serverHelloHex: string
  clientFinishedHex: string
  staticSecretHex: string
  oneTimeSecretHex: string
  schedule: { earlyHex: string; staticHex: string; handshakeHex: string; masterHex: string }
  transcriptHashes: { serverHelloHex: string; serverFinishedHex: string; clientFinishedHex: string }
  authKeyHex: string
  authKeyIdHex: string
  serverSalt: string
  expiresAt?: number
}
type Corpus = {
  constructors: Record<string, string>
  kem: {
    cfrg: Array<{
      seedHex: string; mlKemSeedHex: string; p384ScalarHex: string; encapsulationKeyHex: string
      randomnessHex: string; ciphertextHex: string; sharedSecretHex: string
    }>
    rejectedEncapsulationKeys: Patched[]
    rejectedCiphertexts: Patched[]
    implicitRejection: { seedHex: string; ciphertextHex: string; sharedSecretHex: string }
  }
  serverKeys: Array<{ suite: number; seedHex: string; keyIdHex: string; publicKeyHex: string }>
  transcripts: { permanent: Transcript; temporary: Transcript }
  rejectedClientHellos: Array<Patched & { serverAcceptedSuites?: number; expect: number | "close" }>
  rejectedAuthenticatedServerHellos: Array<{ name: string; serverHelloHex: string }>
  acceptedAuthenticatedServerHellos: Array<{ name: string; serverHelloHex: string }>
  twoSuiteClient: {
    supportedSuites: number
    clientRandomCalls: Array<{ length: number; hex: string }>
    clientHelloHex: string
    serverHelloHex: string
    clientFinishedHex: string
    authKeyHex: string
    downgradeServerHelloHex: string
  }
  rejectedServerHellos: Patched[]
  keyMove: Array<{
    sourceAuthKeyHex: string; destinationAuthKeyHex: string
    sourceAuthKeyIdHex: string; destinationAuthKeyIdHex: string; proofHex: string
  }>
  reservedDeviceKey: {
    deviceKeyHex: string; pskIdHex: string; clientHelloWithoutBinderHex: string; binderHex: string
    schedule: Transcript["schedule"]; nextDeviceKeyHex: string
  }
}

const corpusFile = Bun.file(new URL("../vectors/inline-protocol-handshake-v2.json", import.meta.url))
const corpus = await corpusFile.json() as Corpus

const applyPatches = (baseHex: string, entry: Patched): Uint8Array => {
  const base = hexToBytes(baseHex)
  const output = new Uint8Array(entry.length ?? base.length)
  output.set(base.subarray(0, output.length))
  for (const patch of entry.patches) output.set(hexToBytes(patch.hex), patch.offset)
  return output
}

const replayRandom = (calls: ReadonlyArray<{ length: number; hex: string }>) => {
  let index = 0
  return (length: number): Uint8Array => {
    const call = calls[index]
    index += 1
    if (!call || call.length !== length) throw new Error(`Unexpected randomness request ${index} of ${length} bytes`)
    return hexToBytes(call.hex)
  }
}

const systemRandom = (length: number): Uint8Array => Uint8Array.from(nodeRandomBytes(length))

let nativeAvailable = false
const original = getKemBackend()
beforeAll(async () => {
  nativeAvailable = await installNodeKemBackend()
  setKemBackend(portableKemBackend)
})
afterAll(() => { setKemBackend(original) })

const backends = (): Array<[string, HybridKemBackend]> => [
  ["portable", portableKemBackend],
  ...(nativeAvailable ? [["native", nodeKemBackend] as [string, HybridKemBackend]] : []),
]

/** Runs `body` once per backend, with that backend installed. */
const onEachBackend = async (body: (name: string) => Promise<void>): Promise<void> => {
  for (const [name, backend] of backends()) {
    const previous = setKemBackend(backend)
    try {
      await body(name)
    } finally {
      setKemBackend(previous)
    }
  }
}

const loadStaticKeys = async (): Promise<HandshakeV2ServerStaticKey[]> => Promise.all(
  corpus.serverKeys.map(async (entry) => ({
    suite: entry.suite,
    keyId: hexToBytes(entry.keyIdHex),
    key: await kemKeyPairFromSeed(hexToBytes(entry.seedHex)),
  })),
)

const pin = () => ({
  suite: HANDSHAKE_SUITE_1,
  keyId: hexToBytes(corpus.serverKeys[0]!.keyIdHex),
  publicKey: hexToBytes(corpus.serverKeys[0]!.publicKeyHex),
})

const makeServer = async (options: {
  acceptedSuites?: number
  randomBytes?: (length: number) => Uint8Array
  deterministicKem?: boolean
  nowSeconds?: number
  create?: (key: EstablishedAuthorizationKey) => Promise<"created" | "collision">
  events?: HandshakeV2ServerEvent[]
} = {}) => {
  const stored: EstablishedAuthorizationKey[] = []
  const server = new InlineHandshakeV2Server({
    staticKeys: await loadStaticKeys(),
    acceptedSuites: options.acceptedSuites ?? 0b10,
    randomBytes: options.randomBytes ?? systemRandom,
    nowSeconds: () => options.nowSeconds ?? corpus.transcripts.permanent.serverTime,
    authorizationKeys: {
      create: options.create ?? (async (key) => { stored.push(key); return "created" }),
    },
    deterministicKem: options.deterministicKem,
    onEvent: (event) => options.events?.push(event),
  })
  return { server, stored }
}

/** A client that has sent a corpus ClientHello and waits for its ServerHello. */
const clientAfterHello = async (
  transcript: Pick<Transcript, "clientRandomCalls" | "clientHelloHex"> & { temporary?: boolean },
  supportedSuites?: number,
) => {
  const client = new InlineHandshakeV2Client({
    serverKey: pin(),
    randomBytes: replayRandom(transcript.clientRandomCalls),
    deterministicKem: true,
    supportedSuites,
  })
  expect(bytesToHex(await client.begin(transcript.temporary === true))).toBe(transcript.clientHelloHex)
  return client
}

describe("handshake v2 conformance corpus", () => {
  test("is the frozen corpus", async () => {
    expect(new Bun.CryptoHasher("sha256").update(await corpusFile.bytes()).digest("hex")).toBe(
      "0f32162a7eecf614fdc2e55e46ac450ad11456740ed2c189faf850635d0b850c",
    )
    expect(corpus.constructors).toEqual({
      clientHello: "7930a862",
      serverHello: "2c3fc797",
      clientFinished: "17ff01fb",
      handshakeError: "c6044e38",
    })
  })
})

describe("MLKEM1024-P384", () => {
  test("the native backend is available on this runtime", () => {
    // The server refuses to start without it; a silent fallback here would hide that in CI.
    expect(nativeAvailable).toBeTrue()
  })

  test("reproduces the CFRG vectors on every backend", async () => {
    expect(corpus.kem.cfrg).toHaveLength(10)
    await onEachBackend(async () => {
      for (const vector of corpus.kem.cfrg) {
        const key = await kemKeyPairFromSeed(hexToBytes(vector.seedHex))
        expect(bytesToHex(key.encapsulationKey)).toBe(vector.encapsulationKeyHex)
        const components = await kemKeyPairFromComponents(
          hexToBytes(vector.mlKemSeedHex), hexToBytes(vector.p384ScalarHex),
        )
        expect(bytesToHex(components.encapsulationKey)).toBe(vector.encapsulationKeyHex)
        expect(bytesToHex(await key.decapsulate(hexToBytes(vector.ciphertextHex)))).toBe(vector.sharedSecretHex)
        const randomness = hexToBytes(vector.randomnessHex)
        const encapsulated = await kemEncapsulate(hexToBytes(vector.encapsulationKeyHex), systemRandom, {
          mlKemMessage: randomness.slice(0, 32),
          p384Scalar: randomness.slice(32),
        })
        expect(bytesToHex(encapsulated.ciphertext)).toBe(vector.ciphertextHex)
        expect(bytesToHex(encapsulated.sharedSecret)).toBe(vector.sharedSecretHex)
      }
    })
  })

  test("every backend opens what every backend encapsulates", async () => {
    for (const [, sender] of backends()) {
      for (const [, receiver] of backends()) {
        setKemBackend(receiver)
        const key = await kemGenerateOneTimeKeyPair(systemRandom)
        setKemBackend(sender)
        const encapsulated = await kemEncapsulate(key.encapsulationKey, systemRandom)
        setKemBackend(receiver)
        expect(bytesToHex(await key.decapsulate(encapsulated.ciphertext))).toBe(bytesToHex(encapsulated.sharedSecret))
      }
    }
    setKemBackend(portableKemBackend)
  })

  test("refuses invalid encapsulation keys before encapsulating", async () => {
    const base = corpus.kem.cfrg[0]!.encapsulationKeyHex
    expect(() => validateKemEncapsulationKey(hexToBytes(base))).not.toThrow()
    await onEachBackend(async () => {
      for (const entry of corpus.kem.rejectedEncapsulationKeys) {
        const key = applyPatches(base, entry)
        expect(() => validateKemEncapsulationKey(key)).toThrow()
        await expect(kemEncapsulate(key, systemRandom)).rejects.toThrow()
      }
    })
  })

  test("refuses ciphertexts with an invalid point and never reports a wrong ML-KEM ciphertext", async () => {
    await onEachBackend(async () => {
      const key = await kemKeyPairFromSeed(hexToBytes(corpus.kem.cfrg[0]!.seedHex))
      for (const entry of corpus.kem.rejectedCiphertexts) {
        await expect(key.decapsulate(applyPatches(corpus.kem.cfrg[0]!.ciphertextHex, entry))).rejects.toThrow()
      }
      const rejection = corpus.kem.implicitRejection
      const rejected = await key.decapsulate(hexToBytes(rejection.ciphertextHex))
      expect(bytesToHex(rejected)).toBe(rejection.sharedSecretHex)
      expect(bytesToHex(rejected)).not.toBe(corpus.kem.cfrg[0]!.sharedSecretHex)
    })
  })

  test("an erased key refuses to decapsulate", async () => {
    const key = await kemGenerateOneTimeKeyPair(systemRandom)
    const encapsulated = await kemEncapsulate(key.encapsulationKey, systemRandom)
    key.erase()
    await expect(key.decapsulate(encapsulated.ciphertext)).rejects.toThrow()
  })
})

describe("handshake v2 key schedule", () => {
  test("HMAC and HKDF match node:crypto", () => {
    for (const keyLength of [0, 1, 48, 128, 129, 300]) {
      const key = systemRandom(keyLength)
      const message = systemRandom(77)
      expect(bytesToHex(hmacSha384(key, message.slice(0, 30), message.slice(30)))).toBe(
        createHmac("sha384", key).update(message).digest("hex"),
      )
    }
    const salt = systemRandom(48)
    const input = systemRandom(32)
    const info = systemRandom(19)
    for (const length of [1, 8, 48, 49, 256]) {
      expect(bytesToHex(hkdfExpandSha384(hkdfExtractSha384(salt, input), info, length))).toBe(
        Buffer.from(hkdfSync("sha384", input, salt, info, length)).toString("hex"),
      )
    }
    expect(() => handshakeV2ExpandLabel(new Uint8Array(48), "x", new Uint8Array(256), 48)).toThrow()
  })

  test("reproduces every intermediate value of both transcripts", () => {
    for (const transcript of [corpus.transcripts.permanent, corpus.transcripts.temporary]) {
      const schedule = deriveHandshakeV2Schedule(
        hexToBytes(transcript.staticSecretHex), hexToBytes(transcript.oneTimeSecretHex),
      )
      expect({
        earlyHex: bytesToHex(schedule.early),
        staticHex: bytesToHex(schedule.static),
        handshakeHex: bytesToHex(schedule.handshake),
        masterHex: bytesToHex(schedule.master),
      }).toEqual(transcript.schedule)
      const hashes = handshakeV2TranscriptHashes(
        pin().publicKey,
        hexToBytes(transcript.clientHelloHex),
        hexToBytes(transcript.serverHelloHex),
        hexToBytes(transcript.clientFinishedHex),
      )
      expect({
        serverHelloHex: bytesToHex(hashes.serverHello),
        serverFinishedHex: bytesToHex(hashes.serverFinished),
        clientFinishedHex: bytesToHex(hashes.clientFinished!),
      }).toEqual(transcript.transcriptHashes)
    }
  })

  test("server key IDs are the first eight hash bytes, in order", () => {
    for (const key of corpus.serverKeys) {
      expect(bytesToHex(handshakeV2ServerKeyId(key.suite, hexToBytes(key.publicKeyHex)))).toBe(key.keyIdHex)
      expect(bytesToHex(handshakeV2ServerKeyId(2, hexToBytes(key.publicKeyHex)))).not.toBe(key.keyIdHex)
    }
  })

  test("key-move proofs", () => {
    for (const vector of corpus.keyMove) {
      const source = hexToBytes(vector.sourceAuthKeyHex)
      const destination = hexToBytes(vector.destinationAuthKeyHex)
      expect(bytesToHex(authKeyId(source))).toBe(vector.sourceAuthKeyIdHex)
      expect(bytesToHex(authKeyId(destination))).toBe(vector.destinationAuthKeyIdHex)
      expect(bytesToHex(handshakeV2KeyMoveProof(source, destination))).toBe(vector.proofHex)
      expect(bytesToHex(handshakeV2KeyMoveProof(destination, source))).not.toBe(vector.proofHex)
    }
  })

  test("reserved device-key layout", () => {
    const reserved = corpus.reservedDeviceKey
    const transcript = corpus.transcripts.permanent
    expect(bytesToHex(handshakeV2DeviceKeyBinder(
      hexToBytes(reserved.deviceKeyHex), pin().publicKey, hexToBytes(reserved.clientHelloWithoutBinderHex),
    ))).toBe(reserved.binderHex)
    const schedule = deriveHandshakeV2Schedule(
      hexToBytes(transcript.staticSecretHex), hexToBytes(transcript.oneTimeSecretHex), hexToBytes(reserved.deviceKeyHex),
    )
    expect(bytesToHex(schedule.master)).toBe(reserved.schedule.masterHex)
    expect(bytesToHex(schedule.early)).toBe(reserved.schedule.earlyHex)
    expect(bytesToHex(handshakeV2NextDeviceKey(
      hexToBytes(transcript.schedule.masterHex), hexToBytes(transcript.transcriptHashes.clientFinishedHex),
    ))).toBe(reserved.nextDeviceKeyHex)
  })
})

describe("handshake v2 state machines", () => {
  test("reproduce both transcripts on every backend", async () => {
    await onEachBackend(async () => {
      for (const transcript of [corpus.transcripts.permanent, corpus.transcripts.temporary]) {
        const events: HandshakeV2ServerEvent[] = []
        const { server, stored } = await makeServer({
          randomBytes: replayRandom(transcript.serverRandomCalls), deterministicKem: true, events,
        })
        const client = await clientAfterHello(transcript)
        const hello = await server.receive(hexToBytes(transcript.clientHelloHex))
        expect(bytesToHex(hello.response!)).toBe(transcript.serverHelloHex)
        expect(hello.established).toBeUndefined()
        expect(stored).toHaveLength(0)
        const result = await client.receive(hello.response!)
        expect(bytesToHex(result.request)).toBe(transcript.clientFinishedHex)
        expect(result.serverTime).toBe(transcript.serverTime)
        const finished = await server.receive(result.request)
        expect(finished.response).toBeUndefined()
        expect(finished.close).toBeUndefined()
        for (const established of [result.established, finished.established!, stored[0]!]) {
          expect(bytesToHex(established.key)).toBe(transcript.authKeyHex)
          expect(bytesToHex(established.keyId)).toBe(transcript.authKeyIdHex)
          expect(established.serverSalt.toString()).toBe(transcript.serverSalt)
          expect(established.temporary).toBe(transcript.temporary)
          expect(established.expiresAt).toBe(transcript.expiresAt)
          expect(established.suite).toBe(1)
        }
        expect(events.map((event) => event.kind)).toEqual(["client_hello", "client_finished"])
        await expect(server.receive(result.request)).rejects.toThrow()
      }
    })
  })

  test("message sizes are fixed", () => {
    const transcript = corpus.transcripts.permanent
    expect(hexToBytes(transcript.clientHelloHex)).toHaveLength(CLIENT_HELLO_BYTES)
    expect(hexToBytes(transcript.serverHelloHex)).toHaveLength(SERVER_HELLO_BYTES)
    expect(hexToBytes(transcript.clientFinishedHex)).toHaveLength(CLIENT_FINISHED_BYTES)
    const hello = decodeClientHello(hexToBytes(transcript.clientHelloHex))
    expect(hello.supportedSuites).toBe(0b10)
    expect(hello.expiresIn).toBe(0)
    expect(decodeClientHello(hexToBytes(corpus.transcripts.temporary.clientHelloHex)).expiresIn).toBe(86_400)
    expect(decodeServerHello(hexToBytes(transcript.serverHelloHex)).acceptedSuites).toBe(0b10)
  })

  test("the server answers each malformed ClientHello with its exact error", async () => {
    await onEachBackend(async () => {
      for (const entry of corpus.rejectedClientHellos) {
        const events: HandshakeV2ServerEvent[] = []
        const { server, stored } = await makeServer({ acceptedSuites: entry.serverAcceptedSuites, events })
        const body = applyPatches(corpus.transcripts.permanent.clientHelloHex, entry)
        if (entry.expect === "close") {
          await expect(server.receive(body)).rejects.toThrow()
        } else {
          const result = await server.receive(body)
          expect({ name: entry.name, code: decodeHandshakeError(result.response!).code })
            .toEqual({ name: entry.name, code: entry.expect })
          expect(result.close).toBeTrue()
          expect(events).toEqual([{ kind: "rejected", code: entry.expect as never }])
        }
        expect(stored).toHaveLength(0)
        // One attempt per connection: nothing is accepted after a rejection.
        await expect(server.receive(hexToBytes(corpus.transcripts.permanent.clientHelloHex))).rejects.toThrow()
      }
    })
  })

  test("the client refuses each altered ServerHello", async () => {
    for (const entry of corpus.rejectedServerHellos) {
      const client = await clientAfterHello(corpus.transcripts.permanent)
      await expect(client.receive(applyPatches(corpus.transcripts.permanent.serverHelloHex, entry))).rejects.toThrow()
      // The attempt is over and the one-time key is gone, even for the genuine answer.
      await expect(client.receive(hexToBytes(corpus.transcripts.permanent.serverHelloHex))).rejects.toThrow()
    }
  })

  test("the client applies the suite and clock rules to an authenticated ServerHello", async () => {
    for (const entry of corpus.rejectedAuthenticatedServerHellos) {
      const client = await clientAfterHello(corpus.transcripts.permanent)
      const failure = await client.receive(hexToBytes(entry.serverHelloHex)).catch((error: unknown) => error)
      expect({ name: entry.name, failure: (failure as Error).message }).not.toEqual({
        name: entry.name, failure: "Server Finished does not verify",
      })
      expect(failure).toBeInstanceOf(RangeError)
    }
    for (const entry of corpus.acceptedAuthenticatedServerHellos) {
      const client = await clientAfterHello(corpus.transcripts.permanent)
      const result = await client.receive(hexToBytes(entry.serverHelloHex))
      expect(result.established.suite).toBe(1)
    }
  })

  test("neither side accepts a handshake below the highest common suite", async () => {
    const vector = corpus.twoSuiteClient
    // A server that accepts only suite 1 completes with a client that also implements suite 2.
    {
      const client = await clientAfterHello(vector, vector.supportedSuites)
      const result = await client.receive(hexToBytes(vector.serverHelloHex))
      expect(bytesToHex(result.request)).toBe(vector.clientFinishedHex)
      expect(bytesToHex(result.established.key)).toBe(vector.authKeyHex)
    }
    // A server that accepts both refuses the lower one outright.
    {
      const { server } = await makeServer({ acceptedSuites: 0b110 })
      const client = await clientAfterHello(vector, vector.supportedSuites)
      const result = await server.receive(hexToBytes(vector.clientHelloHex))
      expect(decodeHandshakeError(result.response!).code).toBe(HandshakeV2ErrorCode.higherSuiteAvailable)
      await expect(client.receive(result.response!)).rejects.toBeInstanceOf(HandshakeV2Rejected)
    }
    // An attacker hides suite 2 from that server: the transcripts differ and the MAC fails.
    {
      const { server } = await makeServer({ acceptedSuites: 0b110 })
      const client = await clientAfterHello(vector, vector.supportedSuites)
      const forged = hexToBytes(vector.clientHelloHex)
      forged[16] = 0b10
      const result = await server.receive(forged)
      expect(result.response).toHaveLength(SERVER_HELLO_BYTES)
      await expect(client.receive(result.response!)).rejects.toThrow("Server Finished does not verify")
    }
    // A peer holding the pinned key that answers anyway is refused once its list is authenticated.
    {
      const client = await clientAfterHello(vector, vector.supportedSuites)
      const failure = await client.receive(hexToBytes(vector.downgradeServerHelloHex)).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(HandshakeV2Downgrade)
      expect((failure as HandshakeV2Downgrade).acceptedSuites).toBe(0b110)
    }
  })

  test("a one-bit change anywhere stops the handshake or changes nothing an attacker can use", async () => {
    setKemBackend(nativeAvailable ? nodeKemBackend : portableKemBackend)
    try {
      const exhaustive = process.env["INLINE_HANDSHAKE_V2_EXHAUSTIVE"] === "1"
      // Every byte of the fixed fields and the MACs; a stride through the two KEM values unless
      // INLINE_HANDSHAKE_V2_EXHAUSTIVE=1 asks for all 5244 positions.
      const positions = (length: number, dense: Array<[number, number]>): number[] =>
        Array.from({ length }, (_, index) => index).filter((index) =>
          exhaustive || index % 61 === 0 || dense.some(([from, to]) => index >= from && index < to))
      const cases: Array<["ch" | "sh" | "cf", number]> = [
        ...positions(CLIENT_HELLO_BYTES, [[0, 76], [1736, 1748], [3404, 3412]]).map((index) => ["ch", index] as ["ch", number]),
        ...positions(SERVER_HELLO_BYTES, [[0, 60], [1716, 1780]]).map((index) => ["sh", index] as ["sh", number]),
        ...positions(CLIENT_FINISHED_BYTES, [[0, 52]]).map((index) => ["cf", index] as ["cf", number]),
      ]
      let checked = 0
      for (const [which, index] of cases) {
        const flip = (target: "ch" | "sh" | "cf", message: Uint8Array): Uint8Array => {
          if (target !== which) return message
          const copy = message.slice()
          copy[index]! ^= 1 << (index % 8)
          return copy
        }
        const { server, stored } = await makeServer()
        const client = new InlineHandshakeV2Client({ serverKey: pin(), randomBytes: systemRandom })
        let completed = false
        try {
          const hello = await server.receive(flip("ch", await client.begin(false)))
          if (hello.close) throw new Error("rejected")
          const result = await client.receive(flip("sh", hello.response!))
          const finished = await server.receive(flip("cf", result.request))
          completed = finished.established !== undefined &&
            bytesToHex(finished.established.key) === bytesToHex(result.established.key)
        } catch {
          completed = false
        }
        expect({ which, index, completed }).toEqual({ which, index, completed: false })
        expect(stored).toHaveLength(0)
        checked += 1
      }
      expect(checked).toBe(cases.length)
      if (exhaustive) expect(checked).toBe(CLIENT_HELLO_BYTES + SERVER_HELLO_BYTES + CLIENT_FINISHED_BYTES)
    } finally {
      setKemBackend(portableKemBackend)
    }
  }, 600_000)

  test("a client pinned to another key fails at the server's Finished", async () => {
    const wrong = await kemKeyPairFromSeed(systemRandom(32))
    const { server } = await makeServer()
    // The attacker forwards the ClientHello under a key ID the server knows.
    const client = new InlineHandshakeV2Client({
      serverKey: {
        suite: 1,
        keyId: handshakeV2ServerKeyId(1, wrong.encapsulationKey),
        publicKey: wrong.encapsulationKey,
      },
      randomBytes: systemRandom,
    })
    const clientHello = await client.begin(false)
    clientHello.set(pin().keyId, 60)
    const hello = await server.receive(clientHello)
    expect(hello.response).toHaveLength(SERVER_HELLO_BYTES)
    await expect(client.receive(hello.response!)).rejects.toThrow("Server Finished does not verify")
  })

  test("a client refuses a pin whose ID does not match its key", async () => {
    const client = new InlineHandshakeV2Client({
      serverKey: { ...pin(), keyId: new Uint8Array(8).fill(7) },
      randomBytes: systemRandom,
    })
    await expect(client.begin(false)).rejects.toThrow()
  })

  test("a replayed ClientHello gets an answer its recorded ClientFinished cannot complete", async () => {
    const transcript = corpus.transcripts.permanent
    const { server, stored } = await makeServer()
    const hello = await server.receive(hexToBytes(transcript.clientHelloHex))
    expect(bytesToHex(hello.response!)).not.toBe(transcript.serverHelloHex)
    await expect(server.receive(hexToBytes(transcript.clientFinishedHex))).rejects.toThrow()
    expect(stored).toHaveLength(0)
  })

  test("a client never accepts a v1 message or a second answer", async () => {
    const client = await clientAfterHello(corpus.transcripts.permanent)
    const resPq = encodeResPq(new Uint8Array(16), new Uint8Array(16), Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8), [1n])
    await expect(client.receive(resPq)).rejects.toThrow()
    await expect(client.receive(hexToBytes(corpus.transcripts.permanent.serverHelloHex))).rejects.toThrow()
  })

  test("the server accepts only ClientFinished after a ClientHello", async () => {
    const { server, stored } = await makeServer()
    await server.receive(hexToBytes(corpus.transcripts.permanent.clientHelloHex))
    await expect(server.receive(encodeReqPqMulti(new Uint8Array(16)))).rejects.toThrow()
    expect(stored).toHaveLength(0)
  })

  test("a handshake error is surfaced with its code and ends the attempt", async () => {
    const client = await clientAfterHello(corpus.transcripts.permanent)
    const { server } = await makeServer()
    const result = await server.receive(applyPatches(corpus.transcripts.permanent.clientHelloHex, {
      name: "unknown key", patches: [{ offset: 60, hex: "eeeeeeeeeeeeeeee" }],
    }))
    const rejection = await client.receive(result.response!).catch((error: unknown) => error)
    expect(rejection).toBeInstanceOf(HandshakeV2Rejected)
    expect((rejection as HandshakeV2Rejected).code).toBe(HandshakeV2ErrorCode.unknownServerKey)
  })

  test("a store collision or failure is answered with error 5 and nothing is established", async () => {
    for (const create of [
      async (): Promise<"collision"> => "collision",
      async (): Promise<"created"> => { throw new Error("database is down") },
    ]) {
      const events: HandshakeV2ServerEvent[] = []
      const { server } = await makeServer({ create, events })
      const client = new InlineHandshakeV2Client({ serverKey: pin(), randomBytes: systemRandom })
      const hello = await server.receive(await client.begin(true))
      const result = await client.receive(hello.response!)
      const finished = await server.receive(result.request)
      expect(decodeHandshakeError(finished.response!).code).toBe(HandshakeV2ErrorCode.unavailable)
      expect(finished.close).toBeTrue()
      expect(finished.established).toBeUndefined()
      expect(events.at(-1)).toMatchObject({ kind: "client_finished", outcome: "store_failed" })
    }
  })

  test("a temporary key expires 24 hours after the server's time on both sides", async () => {
    const { server, stored } = await makeServer({ nowSeconds: 1_800_000_000 })
    const client = new InlineHandshakeV2Client({ serverKey: pin(), randomBytes: systemRandom })
    const hello = await server.receive(await client.begin(true))
    const result = await client.receive(hello.response!)
    await server.receive(result.request)
    expect(result.established.expiresAt).toBe(1_800_086_400)
    expect(stored[0]!.expiresAt).toBe(1_800_086_400)
    expect(result.established.temporary).toBeTrue()
  })
})
