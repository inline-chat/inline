/**
 * MLKEM1024-P384, the hybrid KEM of handshake v2 suite 1
 * (draft-irtf-cfrg-concrete-hybrid-kems-04, section 4.3; docs/handshake-v2.md, section 3).
 *
 * An encapsulation key is an ML-KEM-1024 key followed by an uncompressed P-384 point; a ciphertext
 * is an ML-KEM-1024 ciphertext followed by an ephemeral P-384 point. The shared secret is
 * SHA3-256(ss_PQ ‖ ss_T ‖ ct_T ‖ ek_T ‖ "MLKEM1024-P384").
 *
 * The portable backend is pure JavaScript and runs anywhere. It is not constant-time, so a host
 * that holds a long-lived key (the server's pinned key) must install a native backend
 * (`secure/node.ts`). Backends must be byte-for-byte equivalent; the CFRG vectors and
 * `tests/handshake-v2.test.ts` enforce that.
 */
import { p384 } from "@noble/curves/nist"
import { sha3_256, shake256 } from "@noble/hashes/sha3"
import { ml_kem1024 } from "@noble/post-quantum/ml-kem"
import { concatBytes } from "./bytes.js"

export const KEM_NAME = "MLKEM1024-P384"
export const KEM_ENCAPSULATION_KEY_BYTES = 1665
export const KEM_CIPHERTEXT_BYTES = 1665
export const KEM_SHARED_SECRET_BYTES = 32
export const KEM_SEED_BYTES = 32

const ML_KEM_KEY_BYTES = 1568
const ML_KEM_CIPHERTEXT_BYTES = 1568
const ML_KEM_SEED_BYTES = 64
const ML_KEM_MESSAGE_BYTES = 32
const ML_KEM_Q = 3329
const P384_POINT_BYTES = 97
const P384_SCALAR_BYTES = 48
const LABEL = Uint8Array.from(KEM_NAME, (character) => character.charCodeAt(0))

const P384_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn
const P384_B = 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn
const P384_N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n

export type KemRandomBytes = (length: number) => Uint8Array

export interface MlKemDecapsulationKey {
  readonly encapsulationKey: Uint8Array
  decapsulate(ciphertext: Uint8Array): Promise<Uint8Array>
  erase(): void
}

export interface HybridKemBackend {
  readonly name: string
  /** `seed` is FIPS 203's `d ‖ z`, 64 bytes. */
  mlKemFromSeed(seed: Uint8Array): Promise<MlKemDecapsulationKey>
  /** Must run the FIPS 203 encapsulation-key check and throw when it fails. */
  mlKemEncapsulate(encapsulationKey: Uint8Array): Promise<{ ciphertext: Uint8Array; sharedSecret: Uint8Array }>
  /** 48-byte big-endian scalar in [1, n-1] to the 97-byte uncompressed point. */
  p384PublicKey(scalar: Uint8Array): Uint8Array
  /** The X coordinate (48 bytes) of scalar·point. Must throw for a point that is not on the curve. */
  p384SharedSecret(scalar: Uint8Array, point: Uint8Array): Uint8Array
}

export const portableKemBackend: HybridKemBackend = {
  name: "noble",
  mlKemFromSeed: async (seed) => {
    const { publicKey, secretKey } = ml_kem1024.keygen(seed)
    return {
      encapsulationKey: publicKey,
      decapsulate: async (ciphertext) => ml_kem1024.decapsulate(ciphertext, secretKey),
      erase: () => { secretKey.fill(0) },
    }
  },
  mlKemEncapsulate: async (encapsulationKey) => {
    const { cipherText, sharedSecret } = ml_kem1024.encapsulate(encapsulationKey)
    return { ciphertext: cipherText, sharedSecret }
  },
  p384PublicKey: (scalar) => p384.getPublicKey(scalar, false),
  p384SharedSecret: (scalar, point) => p384.getSharedSecret(scalar, point, false).slice(1, 1 + P384_SCALAR_BYTES),
}

let current: HybridKemBackend = portableKemBackend

/** Installs a backend for every subsequent KEM operation. Returns the previous one. */
export const setKemBackend = (backend: HybridKemBackend): HybridKemBackend => {
  const previous = current
  current = backend
  return previous
}

export const getKemBackend = (): HybridKemBackend => current

const bigEndian = (bytes: Uint8Array): bigint => {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

const validP384Scalar = (scalar: Uint8Array): boolean => {
  if (scalar.length !== P384_SCALAR_BYTES) return false
  const value = bigEndian(scalar)
  return value !== 0n && value < P384_N
}

/** Public input only: prefix `04`, both coordinates below p, and the point on the curve. */
export const validateP384Point = (point: Uint8Array): void => {
  if (point.length !== P384_POINT_BYTES || point[0] !== 4) throw new RangeError("Invalid P-384 point encoding")
  const x = bigEndian(point.subarray(1, 49))
  const y = bigEndian(point.subarray(49, 97))
  if (x >= P384_P || y >= P384_P) throw new RangeError("P-384 coordinate is out of range")
  const left = (y * y) % P384_P
  const right = (((x * x) % P384_P) * x + (P384_P - 3n) * x + P384_B) % P384_P
  if (left !== right) throw new RangeError("P-384 point is not on the curve")
}

/** FIPS 203 section 7.2: every 12-bit coefficient of the encoded key is below q. Public input only. */
const validateMlKemEncapsulationKey = (key: Uint8Array): void => {
  if (key.length !== ML_KEM_KEY_BYTES) throw new RangeError("Invalid ML-KEM-1024 encapsulation key length")
  for (let offset = 0; offset < ML_KEM_KEY_BYTES - 32; offset += 3) {
    const low = key[offset]! | ((key[offset + 1]! & 0x0f) << 8)
    const high = (key[offset + 1]! >> 4) | (key[offset + 2]! << 4)
    if (low >= ML_KEM_Q || high >= ML_KEM_Q) throw new RangeError("ML-KEM-1024 encapsulation key fails the modulus check")
  }
}

/** The checks an encapsulating side runs before using a key (docs/handshake-v2.md, section 3 rule 1). */
export const validateKemEncapsulationKey = (encapsulationKey: Uint8Array): void => {
  if (encapsulationKey.length !== KEM_ENCAPSULATION_KEY_BYTES) {
    throw new RangeError("KEM encapsulation key must be 1665 bytes")
  }
  validateMlKemEncapsulationKey(encapsulationKey.subarray(0, ML_KEM_KEY_BYTES))
  validateP384Point(encapsulationKey.subarray(ML_KEM_KEY_BYTES))
}

const combine = (
  mlKemSecret: Uint8Array,
  ecdhSecret: Uint8Array,
  ephemeralPoint: Uint8Array,
  staticPoint: Uint8Array,
): Uint8Array => {
  if (mlKemSecret.length !== 32 || ecdhSecret.length !== P384_SCALAR_BYTES) {
    throw new RangeError("KEM backend returned a secret of the wrong length")
  }
  const input = concatBytes(mlKemSecret, ecdhSecret, ephemeralPoint, staticPoint, LABEL)
  try {
    return sha3_256(input)
  } finally {
    input.fill(0)
  }
}

export interface KemDecapsulationKey {
  /** 1665 bytes. */
  readonly encapsulationKey: Uint8Array
  /**
   * Never reports a wrong ML-KEM ciphertext (implicit rejection): it returns a different secret.
   * It throws only for a wrong length or an invalid P-384 point, both public.
   */
  decapsulate(ciphertext: Uint8Array): Promise<Uint8Array>
  erase(): void
}

/** A key pair from its two component private keys: ML-KEM `d ‖ z` (64 bytes) and a P-384 scalar (48). */
export const kemKeyPairFromComponents = async (
  mlKemSeed: Uint8Array,
  p384Scalar: Uint8Array,
): Promise<KemDecapsulationKey> => {
  if (mlKemSeed.length !== ML_KEM_SEED_BYTES || !validP384Scalar(p384Scalar)) {
    throw new RangeError("Invalid KEM component key")
  }
  const backend = current
  const mlKem = await backend.mlKemFromSeed(mlKemSeed)
  const scalar = p384Scalar.slice()
  const point = backend.p384PublicKey(scalar)
  if (mlKem.encapsulationKey.length !== ML_KEM_KEY_BYTES || point.length !== P384_POINT_BYTES) {
    throw new RangeError("KEM backend returned a key of the wrong length")
  }
  const encapsulationKey = concatBytes(mlKem.encapsulationKey, point)
  let erased = false
  return {
    encapsulationKey,
    decapsulate: async (ciphertext) => {
      if (erased) throw new RangeError("KEM decapsulation key was erased")
      if (ciphertext.length !== KEM_CIPHERTEXT_BYTES) throw new RangeError("KEM ciphertext must be 1665 bytes")
      const ephemeralPoint = ciphertext.slice(ML_KEM_CIPHERTEXT_BYTES)
      validateP384Point(ephemeralPoint)
      const mlKemSecret = await mlKem.decapsulate(ciphertext.slice(0, ML_KEM_CIPHERTEXT_BYTES))
      const ecdhSecret = backend.p384SharedSecret(scalar, ephemeralPoint)
      try {
        return combine(mlKemSecret, ecdhSecret, ephemeralPoint, point)
      } finally {
        mlKemSecret.fill(0)
        ecdhSecret.fill(0)
      }
    },
    erase: () => {
      erased = true
      scalar.fill(0)
      mlKem.erase()
    },
  }
}

/**
 * The stored form of a long-lived key pair: SHAKE256(seed, 112) gives the ML-KEM seed and the
 * P-384 scalar. Throws for the (about 2^-194) seeds whose scalar is out of range; make another.
 */
export const kemKeyPairFromSeed = async (seed: Uint8Array): Promise<KemDecapsulationKey> => {
  if (seed.length !== KEM_SEED_BYTES) throw new RangeError("KEM seed must be 32 bytes")
  const expanded = shake256(seed, { dkLen: ML_KEM_SEED_BYTES + P384_SCALAR_BYTES })
  try {
    return await kemKeyPairFromComponents(
      expanded.subarray(0, ML_KEM_SEED_BYTES),
      expanded.subarray(ML_KEM_SEED_BYTES),
    )
  } finally {
    expanded.fill(0)
  }
}

const randomP384Scalar = (randomBytes: KemRandomBytes): Uint8Array => {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const scalar = randomBytes(P384_SCALAR_BYTES)
    if (validP384Scalar(scalar)) return scalar
  }
  throw new RangeError("CSPRNG returned no valid P-384 scalar")
}

/** A one-time key pair from two independent component keys. Use it for one handshake, then erase it. */
export const kemGenerateOneTimeKeyPair = async (randomBytes: KemRandomBytes): Promise<KemDecapsulationKey> => {
  const mlKemSeed = randomBytes(ML_KEM_SEED_BYTES)
  const scalar = randomP384Scalar(randomBytes)
  try {
    return await kemKeyPairFromComponents(mlKemSeed, scalar)
  } finally {
    mlKemSeed.fill(0)
    scalar.fill(0)
  }
}

export interface KemEncapsulation {
  sharedSecret: Uint8Array
  ciphertext: Uint8Array
}

/**
 * `deterministic` fixes both random inputs and is for test vectors only; it always runs on the
 * portable backend, because native ML-KEM takes no caller randomness.
 */
export const kemEncapsulate = async (
  encapsulationKey: Uint8Array,
  randomBytes: KemRandomBytes,
  deterministic?: { mlKemMessage: Uint8Array; p384Scalar: Uint8Array },
): Promise<KemEncapsulation> => {
  validateKemEncapsulationKey(encapsulationKey)
  const backend = deterministic ? portableKemBackend : current
  const mlKemKey = encapsulationKey.slice(0, ML_KEM_KEY_BYTES)
  const staticPoint = encapsulationKey.slice(ML_KEM_KEY_BYTES)
  const scalar = deterministic ? deterministic.p384Scalar.slice() : randomP384Scalar(randomBytes)
  if (!validP384Scalar(scalar)) throw new RangeError("Invalid ephemeral P-384 scalar")
  let mlKem: { ciphertext: Uint8Array; sharedSecret: Uint8Array }
  if (deterministic) {
    if (deterministic.mlKemMessage.length !== ML_KEM_MESSAGE_BYTES) throw new RangeError("Invalid ML-KEM message")
    const result = ml_kem1024.encapsulate(mlKemKey, deterministic.mlKemMessage)
    mlKem = { ciphertext: result.cipherText, sharedSecret: result.sharedSecret }
  } else {
    mlKem = await backend.mlKemEncapsulate(mlKemKey)
  }
  if (mlKem.ciphertext.length !== ML_KEM_CIPHERTEXT_BYTES) {
    throw new RangeError("KEM backend returned a ciphertext of the wrong length")
  }
  const ephemeralPoint = backend.p384PublicKey(scalar)
  const ecdhSecret = backend.p384SharedSecret(scalar, staticPoint)
  try {
    return {
      sharedSecret: combine(mlKem.sharedSecret, ecdhSecret, ephemeralPoint, staticPoint),
      ciphertext: concatBytes(mlKem.ciphertext, ephemeralPoint),
    }
  } finally {
    scalar.fill(0)
    ecdhSecret.fill(0)
    mlKem.sharedSecret.fill(0)
  }
}
