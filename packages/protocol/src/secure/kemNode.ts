/**
 * Native MLKEM1024-P384 backend for Bun and Node.js 24.7+: ML-KEM-1024 through WebCrypto and
 * P-384 through `node:crypto`. A server must use it, because its pinned key answers every
 * ClientHello and the portable backend is not constant-time.
 */
import { createECDH } from "node:crypto"
import { equalBytes } from "./bytes.js"
import { portableKemBackend, setKemBackend, type HybridKemBackend } from "./kem.js"

const ALGORITHM = { name: "ML-KEM-1024" } as const

// ML-KEM is newer than the WebCrypto typings this package builds against.
type MlKemSubtle = {
  importKey(format: string, data: Uint8Array, algorithm: object, extractable: boolean, usages: string[]): Promise<object>
  exportKey(format: string, key: object): Promise<ArrayBuffer>
  getPublicKey(key: object, usages: string[]): Promise<object>
  encapsulateBits(algorithm: object, key: object): Promise<{ ciphertext: ArrayBuffer; sharedKey: ArrayBuffer }>
  decapsulateBits(algorithm: object, key: object, ciphertext: Uint8Array): Promise<ArrayBuffer>
}

const subtle = (): MlKemSubtle => globalThis.crypto.subtle as unknown as MlKemSubtle

// Never hand a Buffer or a view of a shared ArrayBuffer to callers.
const copy = (bytes: ArrayBuffer | Uint8Array): Uint8Array => {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const output = new Uint8Array(view.byteLength)
  output.set(view)
  return output
}

export const nodeKemBackend: HybridKemBackend = {
  name: "webcrypto",
  mlKemFromSeed: async (seed) => {
    const key = await subtle().importKey("raw-seed", seed, ALGORITHM, false, ["decapsulateBits"])
    const publicKey = await subtle().getPublicKey(key, ["encapsulateBits"])
    const encapsulationKey = copy(await subtle().exportKey("raw-public", publicKey))
    return {
      encapsulationKey,
      decapsulate: async (ciphertext) => copy(await subtle().decapsulateBits(ALGORITHM, key, ciphertext)),
      // A CryptoKey cannot be wiped; the runtime frees it with the last reference.
      erase: () => {},
    }
  },
  mlKemEncapsulate: async (encapsulationKey) => {
    const key = await subtle().importKey("raw-public", encapsulationKey, ALGORITHM, false, ["encapsulateBits"])
    const result = await subtle().encapsulateBits(ALGORITHM, key)
    return { ciphertext: copy(result.ciphertext), sharedSecret: copy(result.sharedKey) }
  },
  p384PublicKey: (scalar) => {
    const ecdh = createECDH("secp384r1")
    ecdh.setPrivateKey(scalar)
    return copy(ecdh.getPublicKey())
  },
  p384SharedSecret: (scalar, point) => {
    const ecdh = createECDH("secp384r1")
    ecdh.setPrivateKey(scalar)
    return copy(ecdh.computeSecret(point))
  },
}

const SELF_TEST_SEED = Uint8Array.from({ length: 64 }, (_, index) => index)
const SELF_TEST_SCALAR = Uint8Array.from({ length: 48 }, (_, index) => index + 1)

/** Both backends derive the same keys and open each other's ciphertexts, or the native one is not used. */
const agreesWithPortable = async (): Promise<boolean> => {
  const native = await nodeKemBackend.mlKemFromSeed(SELF_TEST_SEED)
  const portable = await portableKemBackend.mlKemFromSeed(SELF_TEST_SEED)
  if (!equalBytes(native.encapsulationKey, portable.encapsulationKey)) return false
  const fromNative = await nodeKemBackend.mlKemEncapsulate(portable.encapsulationKey)
  if (!equalBytes(await portable.decapsulate(fromNative.ciphertext), fromNative.sharedSecret)) return false
  const fromPortable = await portableKemBackend.mlKemEncapsulate(native.encapsulationKey)
  if (!equalBytes(await native.decapsulate(fromPortable.ciphertext), fromPortable.sharedSecret)) return false
  const point = nodeKemBackend.p384PublicKey(SELF_TEST_SCALAR)
  if (!equalBytes(point, portableKemBackend.p384PublicKey(SELF_TEST_SCALAR))) return false
  return equalBytes(
    nodeKemBackend.p384SharedSecret(SELF_TEST_SCALAR, point),
    portableKemBackend.p384SharedSecret(SELF_TEST_SCALAR, point),
  )
}

let installation: Promise<boolean> | undefined

/**
 * Installs the native backend process-wide when the host has ML-KEM-1024 and it agrees with the
 * portable implementation. Resolves to whether it is installed. Idempotent.
 */
export const installNodeKemBackend = (): Promise<boolean> =>
  installation ?? (installation = (async () => {
    try {
      if (!(await agreesWithPortable())) return false
      setKemBackend(nodeKemBackend)
      return true
    } catch {
      return false
    }
  })())
