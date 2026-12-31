import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from "node:crypto"
import type { NotificationSyncOps } from "@in/server/modules/notifications/notificationSyncOps"

const X25519_RAW_PUBLIC_KEY_LENGTH = 32
const X25519_SPKI_DER_PREFIX = Buffer.from("302a300506032b656e032100", "hex")
const PUSH_CONTENT_HKDF_INFO = Buffer.from("inline.push-content.v1", "utf8")

/** Envelope format; also the minimum registration version that can decrypt message content. */
export const PUSH_CONTENT_VERSION = 1
/** Registration version from which the notification extension also decrypts `alert` content. */
export const PUSH_CONTENT_ALERT_VERSION = 2
export const PUSH_CONTENT_ALGORITHM = "X25519_HKDF_SHA256_AES256_GCM"

export type EncryptedPushContentEnvelope = {
  version: number
  algorithm: string
  keyId?: string
  ephemeralPublicKey: string
  salt: string
  iv: string
  ciphertext: string
  tag: string
}

/** How the app localizes a field: the English format (also the catalog key) and its arguments. */
export type EncryptedPushLoc = { key: string; args?: string[] }

export type EncryptedSendMessagePushContent = {
  kind: "send_message"
  sender: {
    id: number
    displayName?: string
    profilePhotoUrl?: string
    hasProfilePhoto?: boolean
  }
  title: string
  body: string
  subtitle?: string
  threadId: string
  messageId: string
  isThread: boolean
  isReplyThread?: boolean
  threadEmoji?: string
  photoUrl?: string
  /** Set when the title is server text the app can show translated, e.g. "Message". */
  titleLoc?: EncryptedPushLoc
  /** Set when the body ends with server text the app can show translated, e.g. "🖼️ Photo". */
  bodyLoc?: EncryptedPushLoc
  /** Recent read/delete state from the user's other devices; see notificationSyncOps. */
  sync?: NotificationSyncOps
}

/** Non-message activity (invites, integrations, agent attention). Rendered as plain text, no sender styling. */
export type EncryptedAlertPushContent = {
  kind: "alert"
  title: string
  body: string
  subtitle?: string
  threadId: string
  isThread: boolean
  isReplyThread?: boolean
  titleLoc?: EncryptedPushLoc
  bodyLoc?: EncryptedPushLoc
}

/** Read and deletion sync. iPhones get these in the clear, where they carry only ids; Android gets everything encrypted. */
export type EncryptedSyncPushContent =
  | { kind: "message_deleted"; threadId: string; messageIds: string[] }
  | { kind: "messages_read"; threadId: string; readUpToMessageId: string }

/** What APNs says beside the encrypted content, and Android finds in it. */
export type EncryptedDelivery = {
  /** The person doesn't want to hear a sound. */
  silent?: boolean
  /** An urgent nudge: it sounds in any case. */
  urgent?: boolean
}

export type EncryptedAndroidPushContent =
  | ((EncryptedSendMessagePushContent | EncryptedAlertPushContent) & EncryptedDelivery)
  | EncryptedSyncPushContent

export type EncryptedPushContent =
  | EncryptedSendMessagePushContent
  | EncryptedAlertPushContent
  | EncryptedAndroidPushContent

const encodeBase64Url = (value: Buffer): string => value.toString("base64url")

const decodeBase64Url = (value: string): Buffer => Buffer.from(value, "base64url")

const ensureX25519PublicKey = (rawPublicKey: Uint8Array): KeyObject => {
  if (rawPublicKey.length !== X25519_RAW_PUBLIC_KEY_LENGTH) {
    throw new Error("Invalid X25519 public key length")
  }

  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_DER_PREFIX, Buffer.from(rawPublicKey)]),
    format: "der",
    type: "spki",
  })
}

const extractRawX25519PublicKey = (publicKey: KeyObject): Buffer => {
  const spki = publicKey.export({ format: "der", type: "spki" })
  if (!Buffer.isBuffer(spki)) {
    throw new Error("Unexpected public key export format")
  }

  if (spki.length < X25519_RAW_PUBLIC_KEY_LENGTH) {
    throw new Error("Unexpected X25519 public key export length")
  }

  return spki.subarray(spki.length - X25519_RAW_PUBLIC_KEY_LENGTH)
}

export const encryptSendMessagePushContent = (input: {
  recipientPublicKey: Uint8Array
  recipientKeyId?: string
  content: EncryptedPushContent
}): EncryptedPushContentEnvelope => {
  const recipientPublicKey = ensureX25519PublicKey(input.recipientPublicKey)
  const ephemeral = generateKeyPairSync("x25519")
  const sharedSecret = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: recipientPublicKey,
  })

  const salt = randomBytes(16)
  const aesKey = Buffer.from(hkdfSync("sha256", sharedSecret, salt, PUSH_CONTENT_HKDF_INFO, 32))
  const iv = randomBytes(12)

  const cipher = createCipheriv("aes-256-gcm", aesKey, iv)
  const plaintext = Buffer.from(JSON.stringify(input.content), "utf8")
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()

  return {
    version: PUSH_CONTENT_VERSION,
    algorithm: PUSH_CONTENT_ALGORITHM,
    keyId: input.recipientKeyId,
    ephemeralPublicKey: encodeBase64Url(extractRawX25519PublicKey(ephemeral.publicKey)),
    salt: encodeBase64Url(salt),
    iv: encodeBase64Url(iv),
    ciphertext: encodeBase64Url(ciphertext),
    tag: encodeBase64Url(tag),
  }
}

// Test helper used to validate envelope compatibility.
export const decryptSendMessagePushContentForTests = <Content extends EncryptedPushContent = EncryptedSendMessagePushContent>(input: {
  privateKey: KeyObject
  envelope: EncryptedPushContentEnvelope
}): Content => {
  const envelope = input.envelope
  const ephemeralPublicKey = ensureX25519PublicKey(decodeBase64Url(envelope.ephemeralPublicKey))
  const sharedSecret = diffieHellman({
    privateKey: input.privateKey,
    publicKey: ephemeralPublicKey,
  })

  const aesKey = Buffer.from(hkdfSync("sha256", sharedSecret, decodeBase64Url(envelope.salt), PUSH_CONTENT_HKDF_INFO, 32))
  const decipher = createDecipheriv("aes-256-gcm", aesKey, decodeBase64Url(envelope.iv))
  decipher.setAuthTag(decodeBase64Url(envelope.tag))

  const decrypted = Buffer.concat([decipher.update(decodeBase64Url(envelope.ciphertext)), decipher.final()])
  return JSON.parse(decrypted.toString("utf8")) as Content
}
