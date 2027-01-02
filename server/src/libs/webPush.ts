import { createCipheriv, createECDH, createPrivateKey, ECDH, hkdfSync, randomBytes, sign } from "node:crypto"
import { derivedSecret, EncryptionConfigurationError } from "@in/server/modules/encryption/encryption"

/**
 * Web Push to browsers: RFC 8030 (request), 8188 and 8291 (encryption), 8292 (VAPID, the sender's signature).
 * An endpoint is a secret address: only its host may be logged.
 */

const CURVE = "prime256v1"
/** Order of P-256's base point: a private key is a number from 1 to this minus 1. */
const CURVE_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const PUBLIC_KEY_BYTES = 65
const AUTH_BYTES = 16
const MAX_ENDPOINT_LENGTH = 2_048

/** One record of 4096 bytes, less its 86 byte header, 16 byte tag and end mark. */
const RECORD_BYTES = 4_096
export const MAX_WEB_PUSH_TEXT_BYTES = 3_993

/** The age after which an open web app and the Mac no longer notify about a message either. */
const TTL_SECONDS = 120
const TIMEOUT_MS = 10_000

const TOKEN_LIFETIME_SECONDS = 12 * 60 * 60
const TOKEN_RENEW_SECONDS = 60 * 60
const MAX_CACHED_TOKENS = 256

/** The browser makers' push services. The server sends a request to nothing else a client names. */
const PUSH_SERVICES = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^(?:[a-z0-9-]+\.)+push\.apple\.com$/,
  /^(?:[a-z0-9-]+\.)+notify\.windows\.com$/,
]

export type WebPushSubscription = {
  endpoint: string
  /** The browser's P-256 public key, uncompressed. */
  p256dh: Uint8Array
  /** The browser's authentication secret. */
  auth: Uint8Array
}

/** The part of an endpoint that may be logged. */
export const webPushHost = (endpoint: string): string | undefined => URL.parse(endpoint)?.hostname.slice(0, 253)

/** The subscription if it is well formed and belongs to a known push service. Checked when it is saved and before each send. */
export const parseWebPushSubscription = (input: WebPushSubscription): WebPushSubscription | undefined => {
  const url = URL.parse(input.endpoint)
  if (!url || url.href.length > MAX_ENDPOINT_LENGTH) return undefined
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return undefined
  if (!PUSH_SERVICES.some((host) => host.test(url.hostname))) return undefined
  if (input.auth.length !== AUTH_BYTES || !isPublicKey(input.p256dh)) return undefined
  return { endpoint: url.href, p256dh: input.p256dh, auth: input.auth }
}

const isPublicKey = (key: Uint8Array): boolean => {
  if (key.length !== PUBLIC_KEY_BYTES || key[0] !== 4) return false
  try {
    // Refuses a point that is not on the curve.
    ECDH.convertKey(key, CURVE)
    return true
  } catch {
    return false
  }
}

/** A subscription as the one string a session stores as its push token. */
export const encodeWebPushToken = ({ endpoint, p256dh, auth }: WebPushSubscription): string =>
  JSON.stringify({ endpoint, p256dh: base64url(p256dh), auth: base64url(auth) })

export const decodeWebPushToken = (token: string): WebPushSubscription | undefined => {
  try {
    const { endpoint, p256dh, auth } = JSON.parse(token) as Record<"endpoint" | "p256dh" | "auth", string>
    return parseWebPushSubscription({
      endpoint,
      p256dh: Buffer.from(p256dh, "base64url"),
      auth: Buffer.from(auth, "base64url"),
    })
  } catch {
    return undefined
  }
}

const base64url = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url")

/** The pair that signs our pushes, always the same for one server encryption key. Undefined without that key: no Web Push. */
const signingKeys = (): { privateKey: Buffer; publicKey: Buffer } | undefined => {
  let seed: Buffer
  try {
    seed = derivedSecret("inline.web-push.vapid.v1", 40)
  } catch (error) {
    if (error instanceof EncryptionConfigurationError) return undefined
    throw error
  }
  // FIPS 186-5 A.2.1: with 64 bits more than the order needs, the remainder favours no key.
  const scalar = (BigInt(`0x${seed.toString("hex")}`) % (CURVE_ORDER - 1n)) + 1n
  const privateKey = Buffer.from(scalar.toString(16).padStart(64, "0"), "hex")
  const ecdh = createECDH(CURVE)
  ecdh.setPrivateKey(privateKey)
  return { privateKey, publicKey: ecdh.getPublicKey() }
}

/** The key browsers subscribe with (65 bytes, base64url). Undefined when Web Push is off. */
export const webPushPublicKey = (): string | undefined => {
  const keys = signingKeys()
  return keys && base64url(keys.publicKey)
}

/** Signed headers by push service. Apple asks for a new token at most once an hour. */
const authorizations = new Map<string, { value: string; expires: number }>()

const authorization = (origin: string): string => {
  const keys = signingKeys()
  if (!keys) throw new EncryptionConfigurationError("Web Push has no signing key")
  const publicKey = base64url(keys.publicKey)
  const now = Math.floor(Date.now() / 1_000)
  const cacheKey = `${origin} ${publicKey}`
  const cached = authorizations.get(cacheKey)
  if (cached && cached.expires - now > TOKEN_RENEW_SECONDS) return cached.value

  const expires = now + TOKEN_LIFETIME_SECONDS
  const unsigned = [{ typ: "JWT", alg: "ES256" }, { aud: origin, exp: expires, sub: "https://inline.chat" }]
    .map((part) => base64url(JSON.stringify(part)))
    .join(".")
  const key = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: base64url(keys.privateKey),
      x: base64url(keys.publicKey.subarray(1, 33)),
      y: base64url(keys.publicKey.subarray(33)),
    },
  })
  const signature = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" })
  const value = `vapid t=${unsigned}.${base64url(signature)}, k=${publicKey}`
  if (authorizations.size >= MAX_CACHED_TOKENS) authorizations.clear()
  authorizations.set(cacheKey, { value, expires })
  return value
}

/** Encrypts for one browser (RFC 8291). `fixed` replaces the random values, for the RFC's own example. */
export const encryptWebPush = (
  { p256dh, auth }: Pick<WebPushSubscription, "p256dh" | "auth">,
  text: Uint8Array,
  fixed?: { privateKey: Uint8Array; salt: Uint8Array },
): Buffer => {
  if (text.length > MAX_WEB_PUSH_TEXT_BYTES) throw new RangeError("Web Push text exceeds one record")
  const ecdh = createECDH(CURVE)
  if (fixed) ecdh.setPrivateKey(fixed.privateKey)
  else ecdh.generateKeys()
  const senderKey = ecdh.getPublicKey()
  const salt = fixed?.salt ?? randomBytes(16)

  const info = Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, senderKey])
  const secret = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(p256dh), auth, info, 32))
  const key = Buffer.from(hkdfSync("sha256", secret, salt, "Content-Encoding: aes128gcm\0", 16))
  const nonce = Buffer.from(hkdfSync("sha256", secret, salt, "Content-Encoding: nonce\0", 12))

  const sizes = Buffer.alloc(5)
  sizes.writeUInt32BE(RECORD_BYTES)
  sizes[4] = senderKey.length
  const cipher = createCipheriv("aes-128-gcm", key, nonce)
  // 2 marks the end of the last record.
  return Buffer.concat([
    salt, sizes, senderKey, cipher.update(text), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag(),
  ])
}

/** Sends once and gives the push service's status. A failure's own text can hold the endpoint: do not log it. */
export const sendWebPush = async (subscription: WebPushSubscription, text: string): Promise<number> => {
  const response = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      authorization: authorization(new URL(subscription.endpoint).origin),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(TTL_SECONDS),
      urgency: "high",
    },
    body: new Uint8Array(encryptWebPush(subscription, Buffer.from(text))),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  void response.body?.cancel().catch(() => {})
  return response.status
}
