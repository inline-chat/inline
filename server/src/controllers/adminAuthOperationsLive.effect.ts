import { reserveOtpDelivery } from "@in/server/modules/auth/otpDeliveryBudget"
import { recordAbuseSignal } from "@in/server/modules/monitoring/abuseAlerts"
import {
  adminBrowserProof,
  changeAdminPassword,
  completeAdminPasswordLogin,
  isKnownAdminBrowser,
  recordAdminLoginFailure,
} from "@in/server/modules/auth/adminLoginAttempts"
import { generateLoginChallengeId } from "@in/server/utils/auth"
import { Log } from "@in/server/utils/log"
import {
  Effect,
  Random,
} from "effect"
import {
  eq,
} from "drizzle-orm"
import {
  db,
} from "@in/server/db"
import {
  superadminSessions,
  superadminUsers,
  users,
} from "@in/server/db/schema"
import {
  isValidEmail,
} from "@in/server/utils/validate"
import {
  normalizeEmail,
} from "@in/server/utils/normalize"
import {
  sendEmail,
} from "@in/server/utils/email"
import {
  encrypt,
} from "@in/server/modules/encryption/encryption"
import {
  buildOtpAuthUrl,
  generateTotpSecret,
  verifyTotpCode,
} from "@in/server/utils/totp"
import {
  issueEmailLoginChallenge,
  verifyEmailLoginChallenge,
} from "@in/server/modules/auth/emailLoginChallenges"
import type {
  AdminOperationsShape,
} from "./adminOperations.effect"
import {
  AdminOperationFailure,
  AdminRejected,
} from "./adminOperations.effect"
import {
  type AdminSessionStoreShape,
} from "./adminSecurity.effect"
import {
  adminSessionCookie,
  clearedAdminSessionCookie,
} from "./adminCookies.effect"
import {
  ADMIN_PASSWORD_MIN_LENGTH,
  ADMIN_TOTP_ISSUER,
  attempt,
  attemptSync,
  createAdminSession,
  getOrCreateAdminUserByEmail,
  getSuperadminByEmail,
  getSuperadminByUserId,
  getTotpSecret,
  jsonResult,
  notifyAdminAction,
  reject,
} from "./adminOperationsSupport.effect"
import {
  type AdminLoginIpRateLimiter,
  makeAdminLoginIpRateLimiter,
} from "./adminLoginRateLimit.effect"
import {
  type AdminEmailChallengeVerifier,
  verifyAdminEmailChallenge,
} from "./adminEmailChallenge.effect"
import {
  DEV_ADMIN_EMAIL,
  isDevAdminLoginAllowed,
} from "./adminDevAuth.effect"

const ADMIN_LOGIN_IP_MAX_ATTEMPTS = 30
const ADMIN_LOGIN_IP_WINDOW_MS = 1000 * 60 * 15
const ADMIN_LOGIN_IP_MAX_KEYS = 10_000
const KNOWN_BROWSER_MAX_ATTEMPTS = 5

let decoyHash: Promise<string> | undefined
/** Checked when there is no password to check, so a refusal takes the same work for every email. */
const getDecoyHash = () => (decoyHash ??= Bun.password.hash(crypto.randomUUID()))

/**
 * Not awaited by the request, so neither its result nor its time shows whether the email
 * belongs to an admin who still has to set a password.
 */
const sendSetupCode = async (input: {
  readonly email: string
  readonly ip: string | undefined
  readonly challengeToken: string
}): Promise<void> => {
  const { email, ip, challengeToken } = input
  try {
    if (!await reserveOtpDelivery({ channel: "email", contact: email, ip })) {
      Log.shared.warn("Admin setup code not sent, too many requests")
      return
    }
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
    const { code } = await issueEmailLoginChallenge({ email, challengeToken })
    await sendEmail({
      to: email,
      content: {
        template: "code",
        variables: {
          code,
          firstName: user?.firstName ?? undefined,
          isExistingUser: user ? user.pendingSetup !== true : false,
        },
      },
    })
  } catch (cause) {
    Log.shared.error("Failed to send the admin setup code", cause)
  }
}

const provisionDevAdmin = async () =>
  db.transaction(async (tx) => {
    const user = (await tx
      .insert(users)
      .values({
        email: DEV_ADMIN_EMAIL,
        emailVerified: true,
        firstName: "Local",
        lastName: "Admin",
        pendingSetup: false,
      })
      .onConflictDoUpdate({
        target: users.email,
        set: {
          emailVerified: true,
          firstName: "Local",
          lastName: "Admin",
          pendingSetup: false,
          deleted: false,
        },
      })
      .returning())[0]
    if (!user) throw new Error("Local development admin user was not provisioned")

    await tx
      .insert(superadminUsers)
      .values({ email: DEV_ADMIN_EMAIL, userId: user.id })
      .onConflictDoUpdate({
        target: superadminUsers.email,
        set: { userId: user.id, disabledAt: null },
      })
    return user
  })

type AuthOperationName =
  | "devLogin"
  | "sendEmailCode"
  | "verifyEmailCode"
  | "login"
  | "setPassword"
  | "changePassword"
  | "setupTotp"
  | "verifyTotp"
  | "stepUp"
  | "logout"
  | "me"

export type AdminAuthOperations = Pick<
  AdminOperationsShape,
  AuthOperationName
>

export interface AdminAuthOperationAdapters {
  readonly verifyEmailChallenge?:
    | AdminEmailChallengeVerifier
    | undefined
  readonly loginIpRateLimiter?:
    | AdminLoginIpRateLimiter
    | undefined
}

const publicFailure = (
  operation: string,
  cause: unknown,
  status: number,
  error: string,
) =>
  new AdminOperationFailure({
    operation,
    cause,
    publicError: new AdminRejected({
      status,
      error,
    }),
  })

/**
 * Builds the process-scoped Admin authentication capability.
 *
 * The in-memory IP window intentionally belongs to this Layer-built service,
 * rather than module-global state, so tests and future runtime restarts receive
 * a fresh bounded security window.
 */
export const makeAdminAuthOperations =
  (
    sessionStore: AdminSessionStoreShape,
    adapters: AdminAuthOperationAdapters = {},
  ): AdminAuthOperations => {
    const loginIpRateLimiter =
      adapters.loginIpRateLimiter ??
      makeAdminLoginIpRateLimiter({
        maxAttempts: ADMIN_LOGIN_IP_MAX_ATTEMPTS,
        windowMs: ADMIN_LOGIN_IP_WINDOW_MS,
        maxKeys: ADMIN_LOGIN_IP_MAX_KEYS,
      })
    // Only someone holding this admin's browser proof or session can use this up.
    const knownBrowserLimiter = makeAdminLoginIpRateLimiter({
      maxAttempts: KNOWN_BROWSER_MAX_ATTEMPTS,
      windowMs: ADMIN_LOGIN_IP_WINDOW_MS,
      maxKeys: ADMIN_LOGIN_IP_MAX_KEYS,
    })
    const emailChallengeVerifier =
      adapters.verifyEmailChallenge ??
      verifyEmailLoginChallenge

    const devLogin: AdminOperationsShape["devLogin"] =
      (request) =>
        Effect.gen(function* () {
          if (!isDevAdminLoginAllowed({
            nodeEnv: process.env.NODE_ENV,
            origin: request.origin,
            ip: request.ip,
          })) {
            return yield* reject(403, "dev_login_unavailable")
          }

          const existing = yield* sessionStore.lookup(
            request.sessionToken,
            request.userAgent,
          ).pipe(
            Effect.mapError((failure) => new AdminOperationFailure({
              operation: "admin.auth.dev-login.session",
              cause: failure.cause,
            })),
          )
          if (existing !== null) return jsonResult({ ok: true as const })

          const user = yield* attempt(
            "admin.auth.dev-login.provision",
            provisionDevAdmin,
          )
          const token = yield* attempt(
            "admin.auth.dev-login.session.create",
            () => createAdminSession({
              userId: user.id,
              ip: request.ip,
              userAgent: request.userAgent,
              stepUpAt: new Date(),
            }),
          )
          return jsonResult(
            { ok: true as const },
            adminSessionCookie(token),
          )
        })

    const sendEmailCode: AdminOperationsShape["sendEmailCode"] =
      (input, request) =>
        Effect.gen(function* () {
          const existing = yield* sessionStore
            .lookup(
              request.sessionToken,
              request.userAgent,
            )
            .pipe(
              Effect.mapError(
                (failure) =>
                  new AdminOperationFailure({
                    operation:
                      "admin.auth.send-email-code.session",
                    cause: failure.cause,
                  }),
              ),
            )
          if (existing !== null) {
            return yield* reject(
              403,
              "already_signed_in",
            )
          }

          if (!isValidEmail(input.email)) {
            return yield* reject(400, "invalid_email")
          }

          const email = normalizeEmail(input.email)
          const adminUser = yield* attempt(
            "admin.auth.send-email-code.lookup",
            () => getSuperadminByEmail(email),
          )
          const challengeToken = generateLoginChallengeId()
          // Admins set a password once, so an email code is only ever asked for at setup.
          // Every email gets this same answer, so a wrong one is reported here.
          if (adminUser && !adminUser.passwordHash) {
            void sendSetupCode({ email, ip: request.ip, challengeToken })
          } else {
            recordAbuseSignal("adminSignIn", { ip: request.ip })
          }
          return jsonResult({ ok: true as const, challengeToken })
        })

    const verifyEmailCode: AdminOperationsShape["verifyEmailCode"] =
      (input, request) =>
        Effect.gen(function* () {
          const existing = yield* sessionStore
            .lookup(
              request.sessionToken,
              request.userAgent,
            )
            .pipe(
              Effect.mapError(
                (failure) =>
                  new AdminOperationFailure({
                    operation:
                      "admin.auth.verify-email-code.session",
                    cause: failure.cause,
                  }),
              ),
            )
          if (existing !== null) {
            return yield* reject(
              403,
              "already_signed_in",
            )
          }

          if (!isValidEmail(input.email)) {
            return yield* reject(400, "invalid_email")
          }
          if (input.code.length < 6) {
            return yield* reject(400, "invalid_code")
          }

          const email = normalizeEmail(input.email)
          const adminUser = yield* attempt(
            "admin.auth.verify-email-code.lookup",
            () => getSuperadminByEmail(email),
          )
          const random = yield* Random.Random
          const delay = Math.floor(
            random.nextDoubleUnsafe() * 1000,
          )
          yield* Effect.sleep(`${delay} millis`)

          const decoy = attempt("admin.auth.verify-email-code.decoy", async () =>
            Bun.password.verify(input.code, await getDecoyHash()))
          if (!adminUser || adminUser.passwordHash) {
            yield* decoy
            return yield* reject(401, "invalid_code")
          }
          yield* Effect.all([
            verifyAdminEmailChallenge(
              {
                email,
                code: input.code,
                challengeToken: input.challengeToken,
              },
              emailChallengeVerifier,
            ).pipe(Effect.result),
            decoy,
          ], { concurrency: "unbounded" }).pipe(
            Effect.flatMap(([verified]) => Effect.fromResult(verified)),
          )

          const user = yield* attempt(
            "admin.auth.verify-email-code.provision-user",
            () => getOrCreateAdminUserByEmail(email),
          )
          if (!user) {
            return yield* Effect.fail(
              publicFailure(
                "admin.auth.verify-email-code.provision-user",
                new Error(
                  "Admin user provisioning returned no user",
                ),
                500,
                "user_missing",
              ),
            )
          }

          if (
            !adminUser.userId ||
            adminUser.userId !== user.id
          ) {
            yield* attempt(
              "admin.auth.verify-email-code.link-user",
              () =>
                db
                  .update(superadminUsers)
                  .set({ userId: user.id })
                  .where(
                    eq(
                      superadminUsers.id,
                      adminUser.id,
                    ),
                  ),
            )
          }

          const token = yield* attempt(
            "admin.auth.verify-email-code.create-session",
            () =>
              createAdminSession({
                userId: user.id,
                ip: request.ip,
                userAgent: request.userAgent,
              }),
          )
          yield* attempt(
            "admin.auth.verify-email-code.notify",
            () =>
              notifyAdminAction({
                actionTaken:
                  "Superadmin login (email code)",
                actorEmail: email,
                request,
              }),
          )

          return jsonResult(
            {
              ok: true as const,
              user: {
                id: user.id,
                email: user.email ?? email,
              },
            },
            adminSessionCookie(token),
          )
        })

    const login: AdminOperationsShape["login"] = (
      input,
      request,
    ) =>
      Effect.gen(function* () {
        if (!isValidEmail(input.email)) {
          return yield* reject(400, "invalid_email")
        }

        const ip = request.ip ?? "unknown"
        const email = normalizeEmail(input.email)
        const withinIpLimit = loginIpRateLimiter.tryRecord(ip)
        const adminUser = yield* attempt(
          "admin.auth.login.lookup",
          () => getSuperadminByEmail(email),
        )
        const knownBrowser = yield* attemptSync(
          "admin.auth.login.known-browser",
          () => adminUser !== undefined && isKnownAdminBrowser(adminUser, request.browserProof),
        )
        const withinLimit = adminUser && knownBrowser
          ? knownBrowserLimiter.tryRecord(String(adminUser.id))
          : withinIpLimit
        if (!withinLimit) {
          return yield* reject(429, "login_locked")
        }

        // From here every refusal is the same answer after the same work. The lock included:
        // only an admin's email can be locked, so saying so would give the email away.
        const locked = !knownBrowser && adminUser?.loginLockedUntil
          ? adminUser.loginLockedUntil > new Date()
          : false
        const passwordHash = locked ? null : adminUser?.passwordHash
        const passwordValid = yield* attempt(
          "admin.auth.login.verify-password",
          async () =>
            Bun.password.verify(input.password, passwordHash ?? await getDecoyHash()),
        )
        if (!adminUser || !passwordHash) {
          return yield* reject(401, "invalid_credentials")
        }

        const totpEnabled = Boolean(adminUser.totpEnabledAt)
        const secret = totpEnabled
          ? yield* attemptSync(
              "admin.auth.login.decrypt-totp",
              () => getTotpSecret(adminUser),
            )
          : null
        const codeValid = !totpEnabled ||
          (secret !== null && verifyTotpCode(secret, input.totpCode ?? ""))
        if (!passwordValid || !codeValid) {
          if (!knownBrowser) {
            yield* attempt(
              "admin.auth.login.record-failure",
              () => recordAdminLoginFailure(adminUser.id),
            )
          }
          return yield* reject(401, "invalid_credentials")
        }
        if (totpEnabled) {
          yield* attempt(
            "admin.auth.login.record-totp-use",
            () =>
              db
                .update(superadminUsers)
                .set({ totpLastUsedAt: new Date() })
                .where(
                  eq(
                    superadminUsers.id,
                    adminUser.id,
                  ),
                ),
          )
        }

        const user = yield* attempt(
          "admin.auth.login.load-user",
          () =>
            adminUser.userId
              ? db
                    .select()
                    .from(users)
                    .where(
                      eq(users.id, adminUser.userId),
                    )
                    .limit(1)
                    .then((rows) => rows[0])
              : getOrCreateAdminUserByEmail(email),
        )
        if (!user) {
          return yield* Effect.fail(
            publicFailure(
              "admin.auth.login.load-user",
              new Error(
                "Admin login resolved no linked user",
              ),
              500,
              "user_missing",
            ),
          )
        }

        if (
          !adminUser.userId ||
          adminUser.userId !== user.id
        ) {
          yield* attempt(
            "admin.auth.login.link-user",
            () =>
              db
                .update(superadminUsers)
                .set({ userId: user.id })
                .where(
                  eq(
                    superadminUsers.id,
                    adminUser.id,
                  ),
                ),
          )
        }

        const token = yield* attempt(
          "admin.auth.login.create-session",
          () => completeAdminPasswordLogin(adminUser, (tx) => createAdminSession({
            userId: user.id,
            ip: request.ip,
            userAgent: request.userAgent,
            stepUpAt: totpEnabled ? new Date() : null,
          }, tx), new Date(), knownBrowser),
        )
        if (!token) return yield* reject(401, "invalid_credentials")
        loginIpRateLimiter.clear(ip)
        knownBrowserLimiter.clear(String(adminUser.id))
        yield* attempt(
          "admin.auth.login.notify",
          () =>
            notifyAdminAction({
              actionTaken:
                "Superadmin login (password)",
              actorEmail: email,
              request,
            }),
        )

        return jsonResult(
          { ok: true as const },
          adminSessionCookie(token),
          adminBrowserProof(adminUser.id, passwordHash),
        )
      })

    const setPassword: AdminOperationsShape["setPassword"] =
      (input, session, request) =>
        Effect.gen(function* () {
          const adminUser = yield* attempt(
            "admin.auth.set-password.lookup",
            () =>
              getSuperadminByUserId(session.userId),
          )
          if (!adminUser) {
            return yield* reject(403, "not_allowed")
          }
          if (adminUser.passwordHash) {
            return yield* reject(
              400,
              "password_already_set",
            )
          }
          if (
            input.password.length <
            ADMIN_PASSWORD_MIN_LENGTH
          ) {
            return yield* reject(
              400,
              "password_too_short",
            )
          }

          const passwordHash = yield* attempt(
            "admin.auth.set-password.hash",
            () => Bun.password.hash(input.password),
          )
          yield* attempt(
            "admin.auth.set-password.persist",
            () =>
              db
                .update(superadminUsers)
                .set({
                  passwordHash,
                  passwordSetAt: new Date(),
                })
                .where(
                  eq(
                    superadminUsers.id,
                    adminUser.id,
                  ),
                ),
          )
          yield* attempt(
            "admin.auth.set-password.notify",
            () =>
              notifyAdminAction({
                actionTaken:
                  "Superadmin password set",
                actorEmail: session.email,
                request,
              }),
          )
          return jsonResult(
            { ok: true as const },
            undefined,
            adminBrowserProof(adminUser.id, passwordHash),
          )
        })

    const changePassword: AdminOperationsShape["changePassword"] =
      (input, session, request) =>
        Effect.gen(function* () {
          const adminUser = yield* attempt(
            "admin.auth.change-password.lookup",
            () => getSuperadminByUserId(session.userId),
          )
          const currentHash = adminUser?.passwordHash
          if (!adminUser || !currentHash || !adminUser.totpEnabledAt) {
            return yield* reject(403, "not_allowed")
          }
          if (input.newPassword.length < ADMIN_PASSWORD_MIN_LENGTH) {
            return yield* reject(400, "password_too_short")
          }
          // Its own limit: a stolen session can't be used to guess the password, and strangers
          // failing to sign in can't block the change.
          if (!knownBrowserLimiter.tryRecord(String(adminUser.id))) {
            return yield* reject(429, "login_locked")
          }

          const passwordValid = yield* attempt(
            "admin.auth.change-password.verify-password",
            () => Bun.password.verify(input.currentPassword, currentHash),
          )
          const secret = yield* attemptSync(
            "admin.auth.change-password.decrypt-totp",
            () => getTotpSecret(adminUser),
          )
          if (!passwordValid || !secret || !verifyTotpCode(secret, input.totpCode)) {
            return yield* reject(401, "invalid_credentials")
          }

          const passwordHash = yield* attempt(
            "admin.auth.change-password.hash",
            () => Bun.password.hash(input.newPassword),
          )
          const changed = yield* attempt(
            "admin.auth.change-password.persist",
            () => changeAdminPassword(adminUser, {
              passwordHash,
              sessionId: session.sessionId,
              userId: session.userId,
            }),
          )
          if (!changed) return yield* reject(401, "invalid_credentials")
          knownBrowserLimiter.clear(String(adminUser.id))
          yield* attempt(
            "admin.auth.change-password.notify",
            () => notifyAdminAction({
              actionTaken: "Superadmin password changed, other sessions signed out",
              actorEmail: session.email,
              request,
            }),
          )
          return jsonResult(
            { ok: true as const },
            undefined,
            adminBrowserProof(adminUser.id, passwordHash),
          )
        })

    const setupTotp: AdminOperationsShape["setupTotp"] =
      (session) =>
        Effect.gen(function* () {
          const adminUser = yield* attempt(
            "admin.auth.totp.setup.lookup",
            () =>
              getSuperadminByUserId(session.userId),
          )
          if (!adminUser) {
            return yield* reject(403, "not_allowed")
          }
          if (!adminUser.passwordHash) {
            return yield* reject(
              400,
              "password_required",
            )
          }
          if (adminUser.totpEnabledAt) {
            return yield* reject(
              400,
              "totp_already_enabled",
            )
          }

          const secret = generateTotpSecret()
          const encrypted = yield* attemptSync(
            "admin.auth.totp.setup.encrypt",
            () => encrypt(secret),
          )
          yield* attempt(
            "admin.auth.totp.setup.persist",
            () =>
              db
                .update(superadminUsers)
                .set({
                  totpSecretEncrypted:
                    encrypted.encrypted,
                  totpSecretIv: encrypted.iv,
                  totpSecretTag:
                    encrypted.authTag,
                })
                .where(
                  eq(
                    superadminUsers.id,
                    adminUser.id,
                  ),
                ),
          )

          return jsonResult({
            ok: true as const,
            secret,
            otpauthUrl: buildOtpAuthUrl(
              ADMIN_TOTP_ISSUER,
              session.email,
              secret,
            ),
          })
        })

    const verifyTotp: AdminOperationsShape["verifyTotp"] =
      (input, session, request) =>
        Effect.gen(function* () {
          const adminUser = yield* attempt(
            "admin.auth.totp.verify.lookup",
            () =>
              getSuperadminByUserId(session.userId),
          )
          if (!adminUser) {
            return yield* reject(403, "not_allowed")
          }
          if (adminUser.totpEnabledAt) {
            return yield* reject(
              400,
              "totp_already_enabled",
            )
          }

          const secret = yield* attemptSync(
            "admin.auth.totp.verify.decrypt",
            () => getTotpSecret(adminUser),
          )
          if (
            !secret ||
            !verifyTotpCode(secret, input.code)
          ) {
            return yield* reject(400, "invalid_totp")
          }

          yield* attempt(
            "admin.auth.totp.verify.persist",
            () =>
              db
                .update(superadminUsers)
                .set({
                  totpEnabledAt: new Date(),
                  totpLastUsedAt: new Date(),
                })
                .where(
                  eq(
                    superadminUsers.id,
                    adminUser.id,
                  ),
                ),
          )
          yield* attempt(
            "admin.auth.totp.verify.notify",
            () =>
              notifyAdminAction({
                actionTaken:
                  "Superadmin TOTP enabled",
                actorEmail: session.email,
                request,
              }),
          )
          return jsonResult({ ok: true as const })
        })

    const stepUp: AdminOperationsShape["stepUp"] = (
      input,
      session,
    ) =>
      Effect.gen(function* () {
        const adminUser = yield* attempt(
          "admin.auth.step-up.lookup",
          () => getSuperadminByUserId(session.userId),
        )
        if (!adminUser?.passwordHash) {
          return yield* reject(403, "not_allowed")
        }
        const passwordHash = adminUser.passwordHash
        if (!adminUser.totpEnabledAt) {
          return yield* reject(400, "totp_required")
        }

        const passwordValid = yield* attempt(
          "admin.auth.step-up.verify-password",
          () =>
            Bun.password.verify(
              input.password,
              passwordHash,
            ),
        )
        const secret = yield* attemptSync(
          "admin.auth.step-up.decrypt-totp",
          () => getTotpSecret(adminUser),
        )
        if (
          !passwordValid ||
          !secret ||
          !verifyTotpCode(secret, input.totpCode)
        ) {
          return yield* reject(
            401,
            "invalid_credentials",
          )
        }

        const now = new Date()
        yield* attempt(
          "admin.auth.step-up.persist",
          () =>
            db.transaction(async (tx) => {
              await tx
                .update(superadminSessions)
                .set({ stepUpAt: now })
                .where(
                  eq(
                    superadminSessions.id,
                    session.sessionId,
                  ),
                )
              await tx
                .update(superadminUsers)
                .set({ totpLastUsedAt: now })
                .where(
                  eq(
                    superadminUsers.id,
                    adminUser.id,
                  ),
                )
            }),
        )
        return jsonResult({
          ok: true as const,
          stepUpAt: now.toISOString(),
        })
      })

    const logout: AdminOperationsShape["logout"] = (
      session,
    ) =>
      attempt("admin.auth.logout.revoke", () =>
        db
          .update(superadminSessions)
          .set({ revokedAt: new Date() })
          .where(
            eq(
              superadminSessions.id,
              session.sessionId,
            ),
          ),
      ).pipe(
        Effect.as(
          jsonResult(
            { ok: true as const },
            clearedAdminSessionCookie(),
          ),
        ),
      )

    const me: AdminOperationsShape["me"] = (session) =>
      Effect.succeed(
        jsonResult({
          ok: true as const,
          user: {
            id: session.userId,
            email: session.email,
            firstName: session.firstName,
            lastName: session.lastName,
          },
          setup: {
            passwordSet: session.passwordSet,
            totpEnabled: session.totpEnabled,
          },
          session: {
            stepUpAt:
              session.stepUpAt?.toISOString() ?? null,
          },
        }),
      )

    return {
      devLogin,
      sendEmailCode,
      verifyEmailCode,
      login,
      setPassword,
      changePassword,
      setupTotp,
      verifyTotp,
      stepUp,
      logout,
      me,
    }
  }
