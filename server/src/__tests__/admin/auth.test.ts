import { describe, expect, it, spyOn } from "bun:test"
import { useLiveHttpApp } from "../liveHttpApp"
import { db } from "@in/server/db"
import { authDeliveryBudgets, loginCodes, sessions, superadminSessions, superadminUsers, users } from "@in/server/db/schema"
import { eq, sql } from "drizzle-orm"
import { setupTestLifecycle, testUtils } from "../setup"
import { generateTotpCode } from "@in/server/utils/totp"
import { hashLoginCode } from "@in/server/utils/auth"

const app = useLiveHttpApp()

const ADMIN_ORIGIN = "http://localhost:5174"
const USER_AGENT = "admin-test-agent"

const buildRequest = (
  path: string,
  options: {
    method?: string
    body?: Record<string, unknown>
    cookie?: string
    headers?: Record<string, string>
  } = {},
) => {
  const { method = "GET", body, cookie, headers = {} } = options
  const requestHeaders: Record<string, string> = {
    origin: ADMIN_ORIGIN,
    "user-agent": USER_AGENT,
    ...headers,
  }

  if (cookie) {
    requestHeaders["Cookie"] = cookie
  }

  let requestBody: string | undefined
  if (body) {
    requestHeaders["Content-Type"] = "application/json"
    requestBody = JSON.stringify(body)
  }

  return new Request(`http://localhost${path}`, {
    method,
    headers: requestHeaders,
    body: requestBody,
  })
}

const extractAdminCookie = (response: Response) => {
  const setCookie = response.headers.get("set-cookie")
  if (!setCookie) return null
  const match = setCookie.match(/inline_admin_session=([^;]+)/)
  if (!match) return null
  return `inline_admin_session=${match[1]}`
}

const createSuperadmin = async (email: string, password?: string) => {
  const values: typeof superadminUsers.$inferInsert = { email }
  if (password) {
    // Signing in costs what the stored hash says, so a cheap one keeps these tests quick.
    values.passwordHash = await Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 8, timeCost: 1 })
    values.passwordSetAt = new Date()
  }
  const [adminUser] = await db.insert(superadminUsers).values(values).returning()
  return adminUser
}

const loginWithTotp = async (email: string, password: string) => {
  await createSuperadmin(email, password)
  const loginResponse = await app.handle(
    buildRequest("/admin/auth/login", {
      method: "POST",
      body: { email, password },
    }),
  )
  expect(loginResponse.status).toBe(200)
  const cookie = extractAdminCookie(loginResponse) ?? undefined
  expect(cookie).toBeDefined()

  const setupResponse = await app.handle(buildRequest("/admin/auth/totp/setup", { cookie }))
  const setupJson = await setupResponse.json()
  const verifyResponse = await app.handle(
    buildRequest("/admin/auth/totp/verify", {
      method: "POST",
      cookie,
      body: { code: generateTotpCode(setupJson.secret) },
    }),
  )
  expect(verifyResponse.status).toBe(200)
  return { cookie, secret: setupJson.secret as string }
}

const stepUp = (cookie: string | undefined, password: string, secret: string) =>
  app.handle(
    buildRequest("/admin/auth/step-up", {
      method: "POST",
      cookie,
      body: { password, totpCode: generateTotpCode(secret) },
    }),
  )

const passwordLogin = (
  email: string,
  password: string,
  options: { browser?: string; totpCode?: string; ip?: string } = {},
) => app.handle(
  buildRequest("/admin/auth/login", {
    method: "POST",
    body: { email, password, ...(options.totpCode ? { totpCode: options.totpCode } : {}) },
    cookie: options.browser,
  }),
  { remoteAddress: options.ip ?? "198.51.100.7" },
)

/** What a browser keeps after signing in, apart from the session itself. */
const extractBrowserCookie = (response: Response) => {
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith("inline_admin_browser="))
  expect(cookie).toContain("HttpOnly")
  expect(cookie).toContain("SameSite=Strict")
  expect(cookie).toContain("Path=/admin/auth")
  return cookie!.split(";")[0]!
}

/** Setup codes go out after the answer. */
const codesSent = async (email: string, count: number) => {
  for (let tries = 0; ; tries += 1) {
    const codes = await db.select().from(loginCodes).where(eq(loginCodes.email, email))
    if (codes.length >= count || tries === 100) return codes
    await Bun.sleep(50)
  }
}

const adminRow = async (email: string) =>
  (await db.select().from(superadminUsers).where(eq(superadminUsers.email, email)))[0]!

const lockOutAsStranger = async (email: string) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await passwordLogin(email, "wrong-password", { ip: "203.0.113.66" })
  }
  expect((await adminRow(email)).loginLockedUntil).not.toBeNull()
}

describe("Admin auth", () => {
  setupTestLifecycle()

  const changePassword = (
    cookie: string | undefined,
    body: { currentPassword: string; newPassword: string; totpCode: string },
  ) => app.handle(buildRequest("/admin/auth/change-password", { method: "POST", cookie, body }))

  const signIn = (email: string, password: string, secret: string) =>
    app.handle(buildRequest("/admin/auth/login", {
      method: "POST", body: { email, password, totpCode: generateTotpCode(secret) },
    }))

  it("sends email code for allowed admin without password", async () => {
    const email = "founder-admin@example.com"
    await createSuperadmin(email)

    const response = await app.handle(
      buildRequest("/admin/auth/send-email-code", {
        method: "POST",
        body: { email },
      }),
    )

    expect(response.status).toBe(200)
    const firstJson = await response.json()
    expect(firstJson).toMatchObject({ ok: true })
    expect(firstJson.challengeToken).toEqual(expect.any(String))

    const codes = await codesSent(email, 1)
    expect(codes.length).toBe(1)
    expect(codes[0]?.code).toBeNull()
    expect(codes[0]?.codeHash).toBeDefined()
    expect(codes[0]?.challengeId).toBe(firstJson.challengeToken)

    const throttled = await app.handle(
      buildRequest("/admin/auth/send-email-code", {
        method: "POST", body: { email },
      }),
    )
    // Too many requests sends nothing, but doesn't say so: only an admin's email gets this far.
    expect(throttled.status).toBe(200)
    expect(await throttled.json()).toEqual({ ok: true, challengeToken: expect.any(String) })
    await Bun.sleep(300)
    expect(await db.select().from(loginCodes).where(eq(loginCodes.email, email))).toHaveLength(1)
    await db.update(authDeliveryBudgets).set({ expiresAt: new Date(Date.now() - 1) })

    const secondResponse = await app.handle(
      buildRequest("/admin/auth/send-email-code", {
        method: "POST",
        body: { email },
      }),
    )

    expect(secondResponse.status).toBe(200)
    const secondJson = await secondResponse.json()
    expect(secondJson).toMatchObject({ ok: true })
    expect(secondJson.challengeToken).toEqual(expect.any(String))
    expect(secondJson.challengeToken).not.toBe(firstJson.challengeToken)

    const secondCodes = await codesSent(email, 2)
    expect(secondCodes.length).toBe(2)
    expect(secondCodes.every((row) => row.code === null)).toBe(true)
    const challengeIds = secondCodes.map((row) => row.challengeId)
    expect(challengeIds).toContain(firstJson.challengeToken)
    expect(challengeIds).toContain(secondJson.challengeToken)
  })

  it("does not create login code for unknown admin", async () => {
    const email = "unknown-admin@example.com"

    const response = await app.handle(
      buildRequest("/admin/auth/send-email-code", {
        method: "POST",
        body: { email },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, challengeToken: expect.any(String) })
    await Bun.sleep(300)

    const codes = await db.select().from(loginCodes).where(eq(loginCodes.email, email))
    expect(codes.length).toBe(0)
  })

  it("verifies email code and establishes session", async () => {
    const email = "code-admin@example.com"
    const challengeToken = "lc_admin_code_session"
    await createSuperadmin(email)

    await db.insert(loginCodes).values({
      email,
      code: null,
      codeHash: await hashLoginCode("123456"),
      challengeId: challengeToken,
      expiresAt: new Date(Date.now() + 1000 * 60 * 10),
      attempts: 0,
    })

    const response = await app.handle(
      buildRequest("/admin/auth/verify-email-code", {
        method: "POST",
        body: { email, code: "123456", challengeToken },
      }),
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json).toMatchObject({ ok: true, user: { email } })

    const cookie = extractAdminCookie(response)
    expect(cookie).not.toBeNull()

    const meResponse = await app.handle(
      buildRequest("/admin/me", {
        cookie: cookie ?? undefined,
      }),
    )

    expect(meResponse.status).toBe(200)
    const meJson = await meResponse.json()
    expect(meJson.ok).toBe(true)
    expect(meJson.user.email).toBe(email)

    const adminRow = (await db.select().from(superadminUsers).where(eq(superadminUsers.email, email)))[0]
    expect(adminRow?.userId).not.toBeNull()
  })

  it("logs in with password and logs out", async () => {
    const email = "password-admin@example.com"
    const password = "supersecurepassword"
    await createSuperadmin(email, password)

    const response = await app.handle(
      buildRequest("/admin/auth/login", {
        method: "POST",
        body: { email, password },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true })

    const cookie = extractAdminCookie(response)
    expect(cookie).not.toBeNull()

    const meResponse = await app.handle(
      buildRequest("/admin/me", {
        cookie: cookie ?? undefined,
      }),
    )

    expect(meResponse.status).toBe(200)
    const meJson = await meResponse.json()
    expect(meJson.ok).toBe(true)
    expect(meJson.user.email).toBe(email)

    const logoutResponse = await app.handle(
      buildRequest("/admin/auth/logout", {
        method: "POST",
        cookie: cookie ?? undefined,
      }),
    )

    expect(logoutResponse.status).toBe(200)
    expect(await logoutResponse.json()).toMatchObject({ ok: true })

    const meAfterResponse = await app.handle(
      buildRequest("/admin/me", {
        cookie: cookie ?? undefined,
      }),
    )

    expect(meAfterResponse.status).toBe(401)

    const adminUser = (await db.select().from(superadminUsers).where(eq(superadminUsers.email, email)))[0]
    const sessions = await db
      .select()
      .from(superadminSessions)
      .where(eq(superadminSessions.userId, adminUser!.userId!))
    expect(sessions.length).toBe(1)
    expect(sessions[0]?.revokedAt).not.toBeNull()
  })

  it("locks out after repeated invalid password attempts", async () => {
    const email = "lockout-admin@example.com"
    const password = "supersecurepassword"
    await createSuperadmin(email, password)

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await app.handle(
        buildRequest("/admin/auth/login", {
          method: "POST",
          body: { email, password: "wrong-password" },
        }),
      )

      expect(response.status).toBe(401)
      const json = await response.json()
      expect(json).toMatchObject({ ok: false, error: "invalid_credentials" })
    }

    const finalResponse = await app.handle(
      buildRequest("/admin/auth/login", {
        method: "POST",
        body: { email, password: "wrong-password" },
      }),
    )

    // The lock holds but isn't announced, because only an admin's email can be locked.
    for (const response of [finalResponse, await passwordLogin(email, password)]) {
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ ok: false, error: "invalid_credentials" })
    }

    const adminRow = (await db.select().from(superadminUsers).where(eq(superadminUsers.email, email)))[0]
    expect(adminRow?.loginLockedUntil).not.toBeNull()
    expect(adminRow?.failedLoginAttempts).toBeGreaterThanOrEqual(5)
  })

  it("lets a browser that signed in before sign in while strangers keep the account locked", async () => {
    const email = "known-browser-admin@example.com"
    const password = "supersecurepassword"
    await createSuperadmin(email, password)
    const first = await passwordLogin(email, password)
    expect(first.status).toBe(200)
    const browser = extractBrowserCookie(first)
    expect((await app.handle(buildRequest("/admin/auth/logout", {
      method: "POST", cookie: extractAdminCookie(first)!,
    }))).status).toBe(200)

    await lockOutAsStranger(email)
    const locked = await adminRow(email)

    expect((await passwordLogin(email, password)).status).toBe(401)
    expect((await passwordLogin(email, password, { browser })).status).toBe(200)

    // The strangers' lock stays as it was, whatever the known browser does.
    expect((await passwordLogin(email, "wrong-password", { browser })).status).toBe(401)
    const after = await adminRow(email)
    expect([after.failedLoginAttempts, after.loginLockedUntil]).toEqual([locked.failedLoginAttempts, locked.loginLockedUntil])
  })

  it("gives a known browser five tries and accepts nobody else's proof", async () => {
    const password = "supersecurepassword"
    await createSuperadmin("first-known@example.com", password)
    await createSuperadmin("second-known@example.com", password)
    const first = extractBrowserCookie(await passwordLogin("first-known@example.com", password))
    const second = extractBrowserCookie(await passwordLogin("second-known@example.com", password))
    await lockOutAsStranger("first-known@example.com")

    for (const browser of [second, "inline_admin_browser=forged", "inline_admin_browser="]) {
      expect((await passwordLogin("first-known@example.com", password, { browser })).status).toBe(401)
    }

    const statuses: number[] = []
    for (let attempt = 0; attempt < 6; attempt += 1) {
      statuses.push((await passwordLogin("first-known@example.com", "wrong-password", { browser: first })).status)
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
    expect((await passwordLogin("first-known@example.com", password, { browser: first })).status).toBe(429)
    expect((await passwordLogin("second-known@example.com", password, { browser: second })).status).toBe(200)
  })

  it("changes the password under a stranger's lock, and only that browser stays known", async () => {
    const email = "change-under-lock@example.com"
    const currentPassword = "supersecurepassword"
    const newPassword = "a-different-long-password"
    const { cookie, secret } = await loginWithTotp(email, currentPassword)
    const before = extractBrowserCookie(await signIn(email, currentPassword, secret))
    await lockOutAsStranger(email)

    const changed = await changePassword(cookie, { currentPassword, newPassword, totpCode: generateTotpCode(secret) })
    expect(changed.status).toBe(200)
    const after = extractBrowserCookie(changed)
    expect(after).not.toBe(before)

    await db.update(superadminUsers).set({ loginLockedUntil: new Date(Date.now() + 60_000) }).where(eq(superadminUsers.email, email))
    const totpCode = generateTotpCode(secret)
    expect((await passwordLogin(email, newPassword, { browser: before, totpCode })).status).toBe(401)
    expect((await passwordLogin(email, newPassword, { browser: after, totpCode })).status).toBe(200)
  })

  it("answers a stranger the same for every email, however often they try", async () => {
    const password = "supersecurepassword"
    await createSuperadmin("with-password@example.com", password)
    await createSuperadmin("needs-setup@example.com")
    await createSuperadmin("disabled@example.com", password)
    await db.update(superadminUsers).set({ disabledAt: new Date() }).where(eq(superadminUsers.email, "disabled@example.com"))
    await loginWithTotp("with-totp@example.com", password)

    const seenBy = async (email: string, ip: string) => {
      const answers: unknown[] = []
      const post = async (path: string, body: Record<string, unknown>) => {
        const response = await app.handle(buildRequest(path, { method: "POST", body }), { remoteAddress: ip })
        const json = await response.json()
        answers.push([path, response.status, json.challengeToken ? { ...json, challengeToken: json.challengeToken.length } : json,
          response.headers.getSetCookie().length])
        return json
      }
      // Past the lock at five. With a code set up, the right password alone must not stand out.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const guess = attempt === 0 && email === "with-totp@example.com" ? password : "wrong-password"
        await post("/admin/auth/login", { email, password: guess })
      }
      const { challengeToken } = await post("/admin/auth/send-email-code", { email })
      await post("/admin/auth/verify-email-code", { email, code: "000000", challengeToken })
      await post("/admin/auth/send-email-code", { email })
      return answers
    }

    const emails = ["unknown@example.com", "with-password@example.com", "with-totp@example.com", "needs-setup@example.com", "disabled@example.com"]
    const seen = await Promise.all(emails.map((email, index) => seenBy(email, `192.0.2.${index + 1}`)))
    const unknown = seen[0]!
    for (const answers of seen) expect(answers).toEqual(unknown)
    expect(unknown[0]).toEqual(["/admin/auth/login", 401, { ok: false, error: "invalid_credentials" }, 0])
    expect((await adminRow("with-password@example.com")).loginLockedUntil).not.toBeNull()
  })

  it("checks exactly one password for every refusal, so its time doesn't give an email away", async () => {
    const password = "supersecurepassword"
    await createSuperadmin("with-password@example.com", password)
    await createSuperadmin("locked@example.com", password)
    await createSuperadmin("needs-setup@example.com")
    await db.update(superadminUsers).set({ loginLockedUntil: new Date(Date.now() + 60_000) })
      .where(eq(superadminUsers.email, "locked@example.com"))

    const verify = spyOn(Bun.password, "verify")
    try {
      for (const email of ["unknown@example.com", "with-password@example.com", "locked@example.com", "needs-setup@example.com"]) {
        verify.mockClear()
        expect((await passwordLogin(email, "wrong-password")).status).toBe(401)
        expect({ email, checks: verify.mock.calls.length }).toEqual({ email, checks: 1 })
      }
    } finally {
      verify.mockRestore()
    }
  })

  it("limits one address whatever the email or account lock, except for a known browser", async () => {
    const email = "iplock-admin@example.com"
    const password = "supersecurepassword"
    // The Effect kernel never trusts x-forwarded-for; the client IP is the
    // direct peer unless a single trusted proxy header is configured.
    const ip = "203.0.113.42"
    await createSuperadmin(email, password)
    const browser = extractBrowserCookie(await passwordLogin(email, password, { ip }))

    const unlock = () => db
      .update(superadminUsers)
      .set({ failedLoginAttempts: 0, loginLockedUntil: null, lastLoginAttemptAt: null })
      .where(eq(superadminUsers.email, email))
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (attempt % 4 === 0) await unlock()
      expect((await passwordLogin(email, "wrong-password", { ip })).status).toBe(401)
    }
    await unlock()

    for (const target of [email, "unknown@example.com"]) {
      const response = await passwordLogin(target, password, { ip })
      expect(response.status).toBe(429)
      expect(await response.json()).toEqual({ ok: false, error: "login_locked" })
    }
    expect((await adminRow(email)).loginLockedUntil).toBeNull()
    expect((await passwordLogin(email, password, { ip, browser })).status).toBe(200)
  })

  it("requires setup + step-up before sensitive user updates", async () => {
    const email = "stepup-admin@example.com"
    const password = "supersecurepassword"
    await createSuperadmin(email, password)

    const targetUser = await testUtils.createUser("target-user@example.com")
    expect(targetUser).toBeDefined()

    const loginResponse = await app.handle(
      buildRequest("/admin/auth/login", {
        method: "POST",
        body: { email, password },
      }),
    )
    expect(loginResponse.status).toBe(200)
    const cookie = extractAdminCookie(loginResponse)
    expect(cookie).not.toBeNull()

    const updateBeforeSetup = await app.handle(
      buildRequest(`/admin/users/${targetUser!.id}/update`, {
        method: "POST",
        cookie: cookie ?? undefined,
        body: { firstName: "PreSetup" },
      }),
    )

    expect(updateBeforeSetup.status).toBe(403)
    expect(await updateBeforeSetup.json()).toMatchObject({ ok: false, error: "setup_required" })

    const setupResponse = await app.handle(
      buildRequest("/admin/auth/totp/setup", {
        method: "GET",
        cookie: cookie ?? undefined,
      }),
    )

    expect(setupResponse.status).toBe(200)
    const setupJson = await setupResponse.json()
    expect(setupJson.ok).toBe(true)
    expect(setupJson.secret).toBeDefined()

    const totpCode = generateTotpCode(setupJson.secret)
    const verifyResponse = await app.handle(
      buildRequest("/admin/auth/totp/verify", {
        method: "POST",
        cookie: cookie ?? undefined,
        body: { code: totpCode },
      }),
    )

    expect(verifyResponse.status).toBe(200)
    expect(await verifyResponse.json()).toMatchObject({ ok: true })

    const updateBeforeStepUp = await app.handle(
      buildRequest(`/admin/users/${targetUser!.id}/update`, {
        method: "POST",
        cookie: cookie ?? undefined,
        body: { firstName: "BeforeStepUp" },
      }),
    )

    expect(updateBeforeStepUp.status).toBe(403)
    expect(await updateBeforeStepUp.json()).toMatchObject({ ok: false, error: "step_up_required" })

    const stepUpCode = generateTotpCode(setupJson.secret)
    const stepUpResponse = await app.handle(
      buildRequest("/admin/auth/step-up", {
        method: "POST",
        cookie: cookie ?? undefined,
        body: { password, totpCode: stepUpCode },
      }),
    )

    expect(stepUpResponse.status).toBe(200)
    expect(await stepUpResponse.json()).toMatchObject({ ok: true })

    const updateResponse = await app.handle(
      buildRequest(`/admin/users/${targetUser!.id}/update`, {
        method: "POST",
        cookie: cookie ?? undefined,
        body: { firstName: "UpdatedByAdmin" },
      }),
    )

    expect(updateResponse.status).toBe(200)
    expect(await updateResponse.json()).toMatchObject({ ok: true })

    const updatedUser = (await db.select().from(users).where(eq(users.id, targetUser!.id)))[0]
    expect(updatedUser?.firstName).toBe("UpdatedByAdmin")
  })

  it("requires step-up and revokes user sessions", async () => {
    const email = "revoke-session-admin@example.com"
    const password = "supersecurepassword"
    await createSuperadmin(email, password)

    const targetUser = await testUtils.createUser("revoke-target@example.com")
    const targetSession = await testUtils.createSessionForUser(targetUser!.id, { clientType: "ios" })

    const loginResponse = await app.handle(
      buildRequest("/admin/auth/login", {
        method: "POST",
        body: { email, password },
      }),
    )
    const cookie = extractAdminCookie(loginResponse)
    expect(cookie).not.toBeNull()

    const setupResponse = await app.handle(
      buildRequest("/admin/auth/totp/setup", {
        method: "GET",
        cookie: cookie ?? undefined,
      }),
    )
    const setupJson = await setupResponse.json()
    const verifyResponse = await app.handle(
      buildRequest("/admin/auth/totp/verify", {
        method: "POST",
        cookie: cookie ?? undefined,
        body: { code: generateTotpCode(setupJson.secret) },
      }),
    )
    expect(verifyResponse.status).toBe(200)

    const beforeStepUp = await app.handle(
      buildRequest(`/admin/users/${targetUser!.id}/sessions/${targetSession.session.id}/revoke`, {
        method: "POST",
        cookie: cookie ?? undefined,
      }),
    )
    expect(beforeStepUp.status).toBe(403)
    expect(await beforeStepUp.json()).toMatchObject({ ok: false, error: "step_up_required" })

    const stepUpResponse = await app.handle(
      buildRequest("/admin/auth/step-up", {
        method: "POST",
        cookie: cookie ?? undefined,
        body: { password, totpCode: generateTotpCode(setupJson.secret) },
      }),
    )
    expect(stepUpResponse.status).toBe(200)

    const revokeResponse = await app.handle(
      buildRequest(`/admin/users/${targetUser!.id}/sessions/${targetSession.session.id}/revoke`, {
        method: "POST",
        cookie: cookie ?? undefined,
      }),
    )
    expect(revokeResponse.status).toBe(200)
    expect(await revokeResponse.json()).toMatchObject({ ok: true, revoked: true, alreadyRevoked: false })

    const revoked = (await db.select().from(sessions).where(eq(sessions.id, targetSession.session.id)))[0]
    expect(revoked?.revoked).not.toBeNull()
    expect(revoked?.active).toBe(false)
  })

  it("changes the password, keeps this session and signs out the others", async () => {
    const email = "change-password-admin@example.com"
    const currentPassword = "supersecurepassword"
    const newPassword = "a-different-long-password"
    const { cookie, secret } = await loginWithTotp(email, currentPassword)
    const other = await signIn(email, currentPassword, secret)
    expect(other.status).toBe(200)
    const otherCookie = extractAdminCookie(other)!

    const response = await changePassword(cookie, { currentPassword, newPassword, totpCode: generateTotpCode(secret) })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })

    expect((await app.handle(buildRequest("/admin/me", { cookie }))).status).toBe(200)
    expect((await app.handle(buildRequest("/admin/me", { cookie: otherCookie }))).status).toBe(401)
    expect((await signIn(email, currentPassword, secret)).status).toBe(401)
    expect((await signIn(email, newPassword, secret)).status).toBe(200)
  })

  it("leaves another admin's sessions alone when one changes their password", async () => {
    const first = await loginWithTotp("first-admin@example.com", "supersecurepassword")
    const second = await loginWithTotp("second-admin@example.com", "supersecurepassword")
    const response = await changePassword(first.cookie, {
      currentPassword: "supersecurepassword",
      newPassword: "a-different-long-password",
      totpCode: generateTotpCode(first.secret),
    })
    expect(response.status).toBe(200)
    expect((await app.handle(buildRequest("/admin/me", { cookie: second.cookie }))).status).toBe(200)
  })

  it("refuses a password change without the current password, a valid code and a long enough password", async () => {
    const email = "refused-change-admin@example.com"
    const currentPassword = "supersecurepassword"
    const newPassword = "a-different-long-password"
    const { cookie, secret } = await loginWithTotp(email, currentPassword)
    const wrongCode = () => ((Number(generateTotpCode(secret)) + 500_000) % 1_000_000).toString().padStart(6, "0")
    const before = (await db.select().from(superadminUsers).where(eq(superadminUsers.email, email)))[0]!

    const refused = [
      [{ currentPassword, newPassword: "short", totpCode: generateTotpCode(secret) }, 400, "password_too_short"],
      [{ currentPassword: "wrong-password", newPassword, totpCode: generateTotpCode(secret) }, 401, "invalid_credentials"],
      [{ currentPassword, newPassword, totpCode: wrongCode() }, 401, "invalid_credentials"],
    ] as const
    for (const [body, status, error] of refused) {
      const response = await changePassword(cookie, body)
      expect({ status: response.status, body: await response.json() }).toEqual({ status, body: { ok: false, error } })
    }
    expect((await changePassword(undefined, {
      currentPassword, newPassword, totpCode: generateTotpCode(secret),
    })).status).toBe(401)

    const after = (await db.select().from(superadminUsers).where(eq(superadminUsers.email, email)))[0]!
    expect(after.passwordHash).toBe(before.passwordHash)
    // Sign-in from other browsers has its own count.
    expect(after.failedLoginAttempts).toBe(0)
  })

  it("stops a signed-in session from guessing the password", async () => {
    const email = "locked-change-admin@example.com"
    const currentPassword = "supersecurepassword"
    const newPassword = "a-different-long-password"
    const { cookie, secret } = await loginWithTotp(email, currentPassword)
    const statuses: number[] = []
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await changePassword(cookie, {
        currentPassword: "wrong-password", newPassword, totpCode: generateTotpCode(secret),
      })
      statuses.push(response.status)
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
    expect((await changePassword(cookie, {
      currentPassword, newPassword, totpCode: generateTotpCode(secret),
    })).status).toBe(429)
  })

  it("does not step up the session when advancing TOTP replay protection fails", async () => {
    const email = "stepup-atomic-admin@example.com"
    const password = "supersecurepassword"
    const { cookie, secret } = await loginWithTotp(email, password)
    const adminBefore = (await db.select().from(superadminUsers).where(eq(superadminUsers.email, email)))[0]!

    await db.execute(sql`
      CREATE FUNCTION test_reject_totp_last_used() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'test: totp_last_used_at write rejected';
      END;
      $$ LANGUAGE plpgsql
    `)
    await db.execute(sql`
      CREATE TRIGGER test_reject_totp_last_used
      BEFORE UPDATE ON superadmin_users
      FOR EACH ROW
      WHEN (NEW.email = 'stepup-atomic-admin@example.com'
        AND NEW.totp_last_used_at IS DISTINCT FROM OLD.totp_last_used_at)
      EXECUTE FUNCTION test_reject_totp_last_used()
    `)
    try {
      const response = await stepUp(cookie, password, secret)
      expect(response.status).toBe(500)
    } finally {
      await db.execute(sql`DROP TRIGGER test_reject_totp_last_used ON superadmin_users`)
      await db.execute(sql`DROP FUNCTION test_reject_totp_last_used()`)
    }

    expect(adminBefore.userId).not.toBeNull()
    const adminSessions = await db
      .select()
      .from(superadminSessions)
      .where(eq(superadminSessions.userId, adminBefore.userId!))
    expect(adminSessions).toHaveLength(1)
    expect(adminSessions[0]?.stepUpAt).toBeNull()
    const adminAfter = (await db.select().from(superadminUsers).where(eq(superadminUsers.id, adminBefore.id)))[0]
    expect(adminAfter?.totpLastUsedAt).toEqual(adminBefore.totpLastUsedAt)

    const targetUser = await testUtils.createUser("stepup-atomic-target@example.com")
    const updateResponse = await app.handle(
      buildRequest(`/admin/users/${targetUser!.id}/update`, {
        method: "POST",
        cookie,
        body: { firstName: "ShouldNotApply" },
      }),
    )
    expect(updateResponse.status).toBe(403)
    expect(await updateResponse.json()).toMatchObject({ ok: false, error: "step_up_required" })
  })

  it("changes a user's email and linked superadmin email together", async () => {
    const password = "supersecurepassword"
    const { cookie, secret } = await loginWithTotp("email-change-admin@example.com", password)
    expect((await stepUp(cookie, password, secret)).status).toBe(200)

    const targetUser = await testUtils.createUser("linked-target@example.com")
    await db.insert(superadminUsers).values({ email: "linked-target@example.com", userId: targetUser!.id })

    const response = await app.handle(
      buildRequest(`/admin/users/${targetUser!.id}/update`, {
        method: "POST",
        cookie,
        body: { email: "Linked-Renamed@example.com" },
      }),
    )
    expect(response.status).toBe(200)

    const user = (await db.select().from(users).where(eq(users.id, targetUser!.id)))[0]
    expect(user?.email).toBe("linked-renamed@example.com")
    const linkedAdmin = (await db.select().from(superadminUsers).where(eq(superadminUsers.userId, targetUser!.id)))[0]
    expect(linkedAdmin?.email).toBe("linked-renamed@example.com")
  })

  it("leaves the user email unchanged when the linked superadmin email conflicts", async () => {
    const password = "supersecurepassword"
    const { cookie, secret } = await loginWithTotp("email-conflict-admin@example.com", password)
    expect((await stepUp(cookie, password, secret)).status).toBe(200)

    const targetUser = await testUtils.createUser("conflict-target@example.com")
    await db.insert(superadminUsers).values({ email: "conflict-target@example.com", userId: targetUser!.id })
    // Only a superadmin holds this email, so the product user write succeeds
    // and the superadmin write hits the unique constraint.
    await db.insert(superadminUsers).values({ email: "taken-by-admin@example.com" })

    const response = await app.handle(
      buildRequest(`/admin/users/${targetUser!.id}/update`, {
        method: "POST",
        cookie,
        body: { email: "taken-by-admin@example.com", firstName: "ShouldNotApply" },
      }),
    )
    expect(response.status).toBe(500)

    const user = (await db.select().from(users).where(eq(users.id, targetUser!.id)))[0]
    expect(user?.email).toBe("conflict-target@example.com")
    expect(user?.firstName).not.toBe("ShouldNotApply")
    const linkedAdmin = (await db.select().from(superadminUsers).where(eq(superadminUsers.userId, targetUser!.id)))[0]
    expect(linkedAdmin?.email).toBe("conflict-target@example.com")
  })
})
