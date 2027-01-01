import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { authKeyId } from "@inline-chat/protocol/secure"
import { setupTestLifecycle } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { users } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { verifyEmailAccountProof } from "@in/server/modules/auth/contactProof"
import { issueEmailLoginChallenge } from "@in/server/modules/auth/emailLoginChallenges"
import { lockGridMutations } from "@in/server/modules/grid/roomLifecycle"
import { resetServerConfigCacheForTests } from "@in/server/modules/serverConfig"

const codes = new Map<string, string>()
mock.module("@in/server/utils/email", () => ({
  sendEmail: async (input: { to: string; content: { variables: { code: string } } }) => {
    codes.set(input.to, input.content.variables.code)
  },
}))

mock.module("@in/server/libs/prelude", () => ({
  prelude: {
    sendCode: async (phone: string) => { codes.set(phone, "654321"); return { status: "success" } },
    checkCode: async (phone: string, code: string) => ({ status: codes.get(phone) === code ? "success" : "failure" }),
  },
}))

const { InlineProtocolAuthOperations } = await import("./auth")
const { PermanentAuthorizationKeyRepository } = await import("@in/server/db/models/inlineProtocol")
const { makeAuthorizationKeyCipher } = await import("./keyCipher")

describe("sign-ins that finish together", () => {
  const previous = process.env["INLINE_DATABASE_QUERY_POOL_MAX"]
  beforeAll(() => { process.env["INLINE_DATABASE_QUERY_POOL_MAX"] = "3" })
  setupTestLifecycle()
  afterAll(() => {
    if (previous === undefined) delete process.env["INLINE_DATABASE_QUERY_POOL_MAX"]
    else process.env["INLINE_DATABASE_QUERY_POOL_MAX"] = previous
  })

  const operations = new InlineProtocolAuthOperations({
    activeId: "pepper1", keys: new Map([["pepper1", new Uint8Array(32).fill(0x42)]]),
  })
  const repository = new PermanentAuthorizationKeyRepository(makeAuthorizationKeyCipher({
    activeId: "kek1", keys: new Map([["kek1", new Uint8Array(32).fill(0x24)]]),
  }))

  /** A new device that has received its code. */
  async function device(number: number, contact: { email: string } | { phoneNumber: string }) {
    const key = new Uint8Array(256).fill(number)
    const keyId = authKeyId(key)
    await repository.create({ key, keyId, serverSalt: BigInt(number), temporary: false })
    const context = {
      authorization: { authKeyId: keyId, permanent: true, temporaryBound: false },
      metadata: { ip: `203.0.113.${number}`, userAgent: "Inline Protocol test" },
    }
    const { challengeId } = await operations.begin({
      identifier: "email" in contact
        ? { oneofKind: "email", email: contact.email }
        : { oneofKind: "phoneNumber", phoneNumber: contact.phoneNumber },
    }, context)
    const code = codes.get("email" in contact ? contact.email : contact.phoneNumber)!
    return (typed = (value: string) => value) => operations.complete({ challengeId, code: typed(code) }, context)
  }

  test("three people get in while the settings are read again", async () => {
    const people = await Promise.all([1, 2, 3].map((number) => device(number, { email: `sign-in-${number}@example.com` })))

    const outside = postgres(process.env["DATABASE_URL"]!, { max: 2, onnotice: () => {} })
    try {
      let signIns: Promise<PromiseSettledResult<string | undefined>[]> | undefined
      await drizzle(outside).transaction(async (tx) => {
        await lockGridMutations(tx as unknown as Transaction)
        resetServerConfigCacheForTests()
        signIns = Promise.allSettled(people.map(async (complete) => (await complete()).state.oneofKind))
        for (const deadline = Date.now() + 5_000; ;) {
          const [row] = await drizzle(outside).execute<{ waiting: number }>(sql`
            select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`)
          if (row?.waiting === 3) return
          if (Date.now() > deadline) throw new Error("The sign-ins did not start together")
          await Bun.sleep(5)
        }
      })
      const authorized = { status: "fulfilled", value: "authorized" } as const
      expect(await signIns).toEqual([authorized, authorized, authorized])
    } finally {
      await outside.end()
    }
  }, 30_000)

  test("an email code is accepted on the one connection left", async () => {
    const email = "sign-in-last@example.com"
    const challenge = await issueEmailLoginChallenge({ email })
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let busy = 0
    const others = [1, 2].map(() => db.transaction(async (tx) => {
      await tx.execute(sql`select 1`)
      busy += 1
      await released
    }))
    try {
      while (busy < 2) await Bun.sleep(5)
      resetServerConfigCacheForTests()
      const signIn = verifyEmailAccountProof({ email, ...challenge })
      signIn.catch(() => {})
      expect(await Promise.race([signIn.then(({ created }) => created), Bun.sleep(4_000)])).toBe(true)
    } finally {
      release()
      await Promise.all(others)
    }
  }, 30_000)

  test("a code typed on a Persian or Arabic keyboard is the same code", async () => {
    const persian = (code: string) => code.replace(/\d/g, (digit) => String.fromCodePoint(0x06f0 + Number(digit)))
    const arabic = (code: string) => code.replace(/\d/g, (digit) => String.fromCodePoint(0x0660 + Number(digit)))
    const byEmail = await device(11, { email: "persian@example.com" })
    expect((await byEmail(persian)).state.oneofKind).toBe("authorized")
    const byPhone = await device(12, { phoneNumber: "+12025550188" })
    expect((await byPhone(arabic)).state.oneofKind).toBe("authorized")
    const email = "persian-web@example.com"
    const { code, challengeToken } = await issueEmailLoginChallenge({ email })
    expect((await verifyEmailAccountProof({ email, code: persian(code), challengeToken })).created).toBe(true)
  })

  const signupMode = process.env["INLINE_CONFIG_AUTH_SIGNUP_MODE"]
  const setSignupMode = (mode: string | undefined) => {
    if (mode === undefined) delete process.env["INLINE_CONFIG_AUTH_SIGNUP_MODE"]
    else process.env["INLINE_CONFIG_AUTH_SIGNUP_MODE"] = mode
    resetServerConfigCacheForTests()
  }
  afterEach(() => setSignupMode(signupMode))

  const contact = { email: "someone@example.com", phoneNumber: "+12025550199" }
  /** Every way to finish a sign-in, each ending in the account's id, what is asked for, or the error. */
  const ways = {
    "email in the app": () => device(1, { email: contact.email }).then(inApp),
    "phone in the app": () => device(2, { phoneNumber: contact.phoneNumber }).then(inApp),
    "email on the web": async () => {
      const challenge = await issueEmailLoginChallenge({ email: contact.email })
      return () => verifyEmailAccountProof({ email: contact.email, ...challenge })
        .then(({ user, created }) => ({ id: user.id, created }), (error) => error.type)
    },
  }
  const inApp = (complete: Awaited<ReturnType<typeof device>>) => () => complete().then(
    ({ state }) => state.oneofKind === "authorized" ? { id: Number(state.authorized.user?.id) } : state.oneofKind,
    (error) => error.type,
  )
  const accounts = () => db.select().from(users)

  for (const [way, start] of Object.entries(ways)) {
    test(`${way}: a new person needs an invite when invites are on, and can't join when signups are off`, async () => {
      const finish = await start()
      setSignupMode("invite_only")
      expect(await finish()).toBe(way.endsWith("app") ? "inviteRequired" : "INVITE_CODE_REQUIRED")
      setSignupMode("disabled")
      expect(await finish()).toBe("SIGNUPS_DISABLED")
      expect(await accounts()).toHaveLength(0)
    })

    test(`${way}: a deactivated account stays out in every mode`, async () => {
      const finish = await start()
      await db.insert(users).values({ ...contact, emailVerified: true, phoneVerified: true, pendingSetup: false, deleted: true })
      for (const mode of ["open", "invite_only", "disabled"]) {
        setSignupMode(mode)
        expect(await finish()).toBe("USER_DEACTIVATED")
      }
      expect((await accounts()).map((user) => user.deleted)).toEqual([true])
    })

    for (const mode of ["open", "invite_only", "disabled"]) {
      test(`${way}: an existing account gets in as itself, with signups ${mode}`, async () => {
        const finish = await start()
        const [account] = await db.insert(users)
          .values({ ...contact, emailVerified: true, phoneVerified: true, pendingSetup: false }).returning()
        setSignupMode(mode)
        expect(await finish()).toEqual(way.endsWith("app") ? { id: account!.id } : { id: account!.id, created: false })
        expect((await accounts()).map((user) => [user.id, user.pendingSetup])).toEqual([[account!.id, false]])
      })
    }
  }
})
