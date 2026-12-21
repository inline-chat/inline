// Actors for verification scenarios: people (email sign-up), bots, and fake push devices.
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { decryptSendMessagePushContentForTests } from "../../../server/src/modules/notifications/pushContentEncryption.ts"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { InlineSdkClient, type InlineInboundEvent } from "../../../packages/sdk/src/index.ts"
import { Method, PushContentEncryptionKey_Algorithm, PushNotificationProvider } from "../../../packages/protocol/src/core.ts"
import { apiBaseUrl, outboxDir, verifyHome } from "./stack.ts"

const accountsFile = join(verifyHome, "accounts.json")
type Account = { email: string; userId: number; token: string }

const loadAccounts = (): Record<string, Account> =>
  existsSync(accountsFile) ? JSON.parse(readFileSync(accountsFile, "utf8")) : {}
const saveAccount = (account: Account) => {
  const all = loadAccounts()
  all[account.email] = account
  writeFileSync(accountsFile, JSON.stringify(all, null, 2))
}

const api = async <T>(method: string, body: Record<string, unknown>, token?: string): Promise<T> => {
  const res = await fetch(`${apiBaseUrl}/v1/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error?: unknown; description?: unknown }
  if (!json.ok) throw new Error(`${method} failed (${res.status}): ${JSON.stringify(json)}`)
  return json.result as T
}

/** Opens (or reuses) the DM between the token's user and `userId`, as the apps do before a first message. */
export const ensureDm = (token: string, userId: number) => api<unknown>("createPrivateChat", { userId: String(userId) }, token)

export const waitFor = async <T>(what: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined && value !== null && value !== false) return value as T
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await Bun.sleep(150)
  }
}

/** The latest sign-in code the server emailed to `email`, from the dev outbox. */
export const outboxCode = (email: string) => {
  const file = join(outboxDir, "codes", email.trim().toLowerCase().replace(/[^a-z0-9@._+-]/g, "_") + ".txt")
  return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined
}

/** Signs up (or back in) through the real email-code API. Reuses a saved token that still works. */
export const signIn = async (email: string, profile: { firstName?: string } = {}): Promise<Account> => {
  const saved = loadAccounts()[email]
  if (saved) {
    try {
      await api("getMe", {}, saved.token)
      return saved
    } catch {}
  }
  const before = outboxCode(email)
  const sent = await api<{ challengeToken?: string; needsInviteCode: boolean }>("sendEmailCode", { email, clientType: "web" })
  const code = await waitFor(`sign-in code for ${email}`, () => {
    const c = outboxCode(email)
    return c && c !== before ? c : undefined
  })
  const verified = await api<{ userId: number; token: string }>("verifyEmailCode", {
    email, code, challengeToken: sent.challengeToken, clientType: "web",
    ...(sent.needsInviteCode ? { inviteCode: "AAAAAAAA" } : {}),
  })
  if (profile.firstName) await api("updateProfile", { firstName: profile.firstName }, verified.token).catch(() => {})
  const account = { email, userId: verified.userId, token: verified.token }
  saveAccount(account)
  return account
}

/** A connected realtime client that records every event it receives. */
export class Actor {
  readonly events: InlineInboundEvent[] = []
  private constructor(readonly client: InlineSdkClient, readonly userId: number, readonly token: string) {}

  static async connect(token: string, userId: number) {
    const client = new InlineSdkClient({ baseUrl: apiBaseUrl, token, rpcTimeoutMs: 15_000 })
    await client.connect()
    const actor = new Actor(client, userId, token)
    void client.consumeEvents(async (event) => {
      actor.events.push(event)
    })
    return actor
  }

  waitForEvent<K extends InlineInboundEvent["kind"]>(
    kind: K,
    match: (event: Extract<InlineInboundEvent, { kind: K }>) => boolean = () => true,
    timeoutMs = 15_000,
  ) {
    return waitFor(`${kind} event`, () =>
      this.events.find((e): e is Extract<InlineInboundEvent, { kind: K }> => e.kind === kind && match(e as never)),
    timeoutMs)
  }

  async close() {
    await this.client.close().catch(() => {})
  }
}

/** Creates a bot owned by `owner`; returns its user ID and token. */
export const createBot = async (owner: Actor, name: string, username: string) => {
  const result = (await owner.client.invokeUncheckedRaw(Method.CREATE_BOT, {
    oneofKind: "createBot",
    createBot: { name, username },
  } as never)) as { oneofKind: "createBot"; createBot: { bot?: { id: bigint }; token: string } }
  const bot = result.createBot
  return { userId: Number(bot.bot!.id), token: bot.token }
}

// ---------------------------------------------------------------------------------------------
// Fake push device: registers an APNs token and an X25519 content key on a session, then reads
// and decrypts the pushes the server wrote to the dev outbox for that token.

export type OutboxPush = {
  at: string
  userId: number
  sessionId: number
  token: string
  headers: Record<string, unknown>
  payload: Record<string, any>
}

export const readPushes = (): OutboxPush[] => {
  const file = join(outboxDir, "pushes.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

export class FakeDevice {
  readonly token = randomBytes(32).toString("hex")
  private readonly keys = generateKeyPairSync("x25519")
  private constructor() {}

  /** Registers this device on `actor`'s session, the way the iOS app does after sign-in. */
  static async register(actor: Actor) {
    const device = new FakeDevice()
    const publicKey = new Uint8Array(device.keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32))
    await actor.client.invokeUncheckedRaw(Method.REGISTER_DEVICE, {
      oneofKind: "registerDevice",
      registerDevice: {
        applePushToken: device.token,
        pushContentEncryptionKey: {
          publicKey,
          keyId: "verify-x25519",
          algorithm: PushContentEncryptionKey_Algorithm.X25519_HKDF_SHA256_AES256_GCM,
        },
        pushContentVersion: 2,
        notificationMethod: {
          provider: PushNotificationProvider.APNS,
          method: { oneofKind: "apns", apns: { deviceToken: device.token } },
        },
      },
    } as never)
    return device
  }

  pushes() {
    return readPushes().filter((p) => p.token === this.token)
  }

  waitForPush(match: (push: OutboxPush, content: Record<string, any> | undefined) => boolean, timeoutMs = 15_000) {
    return waitFor("push in the dev outbox", () => this.pushes().find((p) => match(p, this.decrypt(p))), timeoutMs)
  }

  /** The decrypted `encryptedContent`, or undefined for a plaintext push. Uses the server's own decryptor. */
  decrypt(push: OutboxPush): Record<string, any> | undefined {
    const envelope = push.payload.encryptedContent
    if (!envelope) return undefined
    return decryptSendMessagePushContentForTests({ privateKey: this.keys.privateKey, envelope }) as Record<string, any>
  }
}
