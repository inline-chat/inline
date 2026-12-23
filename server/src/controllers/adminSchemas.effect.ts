import { Schema } from "effect"
import {
  HttpApiSchema,
} from "effect/unstable/httpapi"
import {
  SessionId,
  SpaceId,
  UserId,
} from "../core/schema/identifiers"
import {
  InlineId,
  WireNonNegativeInteger,
  WirePositiveInteger,
  WireSafeInteger,
} from "../core/schema/scalars"

const NullableString = Schema.NullOr(Schema.String)
const NullableBoolean = Schema.NullOr(Schema.Boolean)
const NullableInteger = Schema.NullOr(WireSafeInteger)
const NullableInlineId = Schema.NullOr(InlineId)
const NullableUserId = Schema.NullOr(UserId)
const OptionalString = Schema.optionalKey(Schema.String)

export const AdminCookieName = "inline_admin_session" as const
export const AdminBrowserCookieName = "inline_admin_browser" as const

/**
 * Path parameters arrive as strings at the HTTP boundary and are decoded once
 * into the same branded identifiers used by the rest of the server.
 */
export const AdminUserIdParam = Schema.NumberFromString.pipe(
  Schema.decodeTo(UserId),
).annotate({
  identifier: "AdminUserIdParam",
})

export const AdminSessionIdParam = Schema.NumberFromString.pipe(
  Schema.decodeTo(SessionId),
).annotate({
  identifier: "AdminSessionIdParam",
})

const AdminRawUserIdParam = Schema.String.annotate({
  description: "A positive safe-integer user identifier.",
})

const AdminRawSessionIdParam = Schema.String.annotate({
  description: "A positive safe-integer session identifier.",
})

export const AdminSuccess = Schema.Struct({
  ok: Schema.Literal(true),
}).annotate({
  identifier: "AdminSuccess",
})

export const AdminSendEmailCodeInput = Schema.Struct({
  email: Schema.String,
}).annotate({
  identifier: "AdminSendEmailCodeInput",
})

export const AdminSendEmailCodeResult = Schema.Struct({
  ok: Schema.Literal(true),
  challengeToken: OptionalString,
}).annotate({
  identifier: "AdminSendEmailCodeResult",
})

export const AdminVerifyEmailCodeInput = Schema.Struct({
  email: Schema.String,
  code: Schema.String,
  challengeToken: OptionalString,
}).annotate({
  identifier: "AdminVerifyEmailCodeInput",
})

export const AdminVerifyEmailCodeResult = Schema.Struct({
  ok: Schema.Literal(true),
  user: Schema.Struct({
    id: UserId,
    email: Schema.String,
  }),
}).annotate({
  identifier: "AdminVerifyEmailCodeResult",
})

export const AdminLoginInput = Schema.Struct({
  email: Schema.String,
  password: Schema.String,
  totpCode: OptionalString,
}).annotate({
  identifier: "AdminLoginInput",
})

export const AdminSetPasswordInput = Schema.Struct({
  password: Schema.String,
}).annotate({
  identifier: "AdminSetPasswordInput",
})

export const AdminChangePasswordInput = Schema.Struct({
  currentPassword: Schema.String,
  newPassword: Schema.String,
  totpCode: Schema.String,
}).annotate({
  identifier: "AdminChangePasswordInput",
})

export const AdminTotpCodeInput = Schema.Struct({
  code: Schema.String,
}).annotate({
  identifier: "AdminTotpCodeInput",
})

export const AdminStepUpInput = Schema.Struct({
  password: Schema.String,
  totpCode: Schema.String,
}).annotate({
  identifier: "AdminStepUpInput",
})

export const AdminTotpSetupResult = Schema.Struct({
  ok: Schema.Literal(true),
  secret: Schema.String,
  otpauthUrl: Schema.String,
}).annotate({
  identifier: "AdminTotpSetupResult",
})

export const AdminStepUpResult = Schema.Struct({
  ok: Schema.Literal(true),
  stepUpAt: Schema.String,
}).annotate({
  identifier: "AdminStepUpResult",
})

export const AdminMeResult = Schema.Struct({
  ok: Schema.Literal(true),
  user: Schema.Struct({
    id: UserId,
    email: Schema.String,
    firstName: NullableString,
    lastName: NullableString,
  }),
  setup: Schema.Struct({
    passwordSet: Schema.Boolean,
    totpEnabled: Schema.Boolean,
  }),
  session: Schema.Struct({
    stepUpAt: NullableString,
  }),
}).annotate({
  identifier: "AdminMeResult",
})

const AdminErrorStats = Schema.Struct({
  last5m: WireNonNegativeInteger,
  last15m: WireNonNegativeInteger,
  total: WireNonNegativeInteger,
})

const DesktopPushSuppressionMetrics = Schema.Struct({
  checksTotal: WireNonNegativeInteger,
  suppressedTotal: WireNonNegativeInteger,
  allowedTotal: WireNonNegativeInteger,
  allowedUrgentNudgeTotal: WireNonNegativeInteger,
  allowedNoRecentDesktopActivityTotal: WireNonNegativeInteger,
  activityRecordedTotal: WireNonNegativeInteger,
  activityIgnoredNonDesktopTotal: WireNonNegativeInteger,
  activityIgnoredUnknownSessionTypeTotal: WireNonNegativeInteger,
  errorsTotal: WireNonNegativeInteger,
  trackedDesktopSessions: WireNonNegativeInteger,
  trackedDesktopChatActivities: WireNonNegativeInteger,
  lastSuppressedAt: NullableInteger,
})

export const AdminTechnicalMetricsResult = Schema.Struct({
  ok: Schema.Literal(true),
  metrics: Schema.Struct({
    server: Schema.Struct({
      version: Schema.String,
      gitCommit: Schema.String,
      startedAt: Schema.String,
      uptimeSeconds: Schema.Number,
      loadAverage: Schema.Array(Schema.Number),
    }),
    memory: Schema.Struct({
      rss: WireNonNegativeInteger,
      heapUsed: WireNonNegativeInteger,
      heapTotal: WireNonNegativeInteger,
    }),
    connections: Schema.Struct({
      total: WireNonNegativeInteger,
      authenticated: WireNonNegativeInteger,
      authenticatedUsers: WireNonNegativeInteger,
      connectedToday: WireNonNegativeInteger,
    }),
    errors: AdminErrorStats,
    notifications: Schema.Struct({
      desktopPushSuppression: DesktopPushSuppressionMetrics,
    }),
  }),
}).annotate({
  identifier: "AdminTechnicalMetricsResult",
})

export const AdminWeeklyActivity = Schema.Struct({
  weekStart: Schema.String,
  weekEnd: Schema.String,
  activeUsers: WireNonNegativeInteger,
  newUsers: WireNonNegativeInteger,
  messages: WireNonNegativeInteger,
  threads: WireNonNegativeInteger,
}).annotate({
  identifier: "AdminWeeklyActivity",
})

const AdminDailyActivity = Schema.Struct({
  date: Schema.String,
  activeUsers: WireNonNegativeInteger,
  activeBots: WireNonNegativeInteger,
  newUsers: WireNonNegativeInteger,
  messages: WireNonNegativeInteger,
  threads: WireNonNegativeInteger,
})

export const AdminAppMetrics = Schema.Struct({
  asOf: Schema.String,
  reportingTimeZone: Schema.Literal("UTC"),
  dailyActivity: Schema.Array(AdminDailyActivity),
  dau: WireNonNegativeInteger,
  wau: WireNonNegativeInteger,
  messagesToday: WireNonNegativeInteger,
  activeUsersToday: WireNonNegativeInteger,
  activeUsersLast7d: WireNonNegativeInteger,
  threadsCreatedToday: WireNonNegativeInteger,
  totals: Schema.Struct({
    totalUsers: WireNonNegativeInteger,
    verifiedUsers: WireNonNegativeInteger,
    onlineUsers: WireNonNegativeInteger,
  }),
  weeklyActivity: Schema.Array(AdminWeeklyActivity),
}).annotate({
  identifier: "AdminAppMetrics",
})

export const AdminAppMetricsResult = Schema.Struct({
  ok: Schema.Literal(true),
  metrics: AdminAppMetrics,
}).annotate({
  identifier: "AdminAppMetricsResult",
})

const AdminRecentUser = Schema.Struct({
  id: UserId,
  email: NullableString,
  firstName: NullableString,
  lastName: NullableString,
  username: NullableString,
  createdAt: NullableString,
  pendingSetup: NullableBoolean,
  oauthConnections: Schema.optionalKey(Schema.Array(Schema.Literals(["chatgpt", "mcp"]))),
  avatarUrl: NullableString,
})

const AdminRecentWaitlistEntry = Schema.Struct({
  id: InlineId,
  email: Schema.String,
  name: NullableString,
  verified: Schema.Boolean,
  date: NullableString,
})

export const AdminOverviewMetricsResult = Schema.Struct({
  ok: Schema.Literal(true),
  metrics: Schema.Struct({
    dau: WireNonNegativeInteger,
    wau: WireNonNegativeInteger,
    messagesToday: WireNonNegativeInteger,
    mrr: WireNonNegativeInteger,
    connections: Schema.Struct({
      total: WireNonNegativeInteger,
      authenticated: WireNonNegativeInteger,
    }),
    errors: Schema.Struct({
      last5m: WireNonNegativeInteger,
    }),
    waitlistCount: WireNonNegativeInteger,
    newUsersLastDay: WireNonNegativeInteger,
    newWaitlistLastDay: WireNonNegativeInteger,
    recentUsersLastDay: Schema.Array(AdminRecentUser),
    recentWaitlistLastDay: Schema.Array(AdminRecentWaitlistEntry),
    dailyActivity: Schema.Array(AdminDailyActivity),
    asOf: Schema.String,
    reportingTimeZone: Schema.Literal("UTC"),
  }),
}).annotate({
  identifier: "AdminOverviewMetricsResult",
})

export const AdminActiveUsersQuery = Schema.Struct({
  period: Schema.optionalKey(Schema.Literals(["today", "week"])),
}).annotate({
  identifier: "AdminActiveUsersQuery",
})

const AdminActiveUser = Schema.Struct({
  id: UserId,
  email: NullableString,
  firstName: NullableString,
  lastName: NullableString,
  username: NullableString,
  activeDays: WireNonNegativeInteger,
  messageCount: WireNonNegativeInteger,
  lastActive: Schema.String,
})

export const AdminActiveUsersResult = Schema.Struct({
  ok: Schema.Literal(true),
  period: Schema.Literals(["today", "week"]),
  limit: WirePositiveInteger,
  users: Schema.Array(AdminActiveUser),
}).annotate({
  identifier: "AdminActiveUsersResult",
})

export const AdminSearchQuery = Schema.Struct({
  query: OptionalString,
}).annotate({
  identifier: "AdminSearchQuery",
})

export const AdminWaitlistResult = Schema.Struct({
  ok: Schema.Literal(true),
  count: WireNonNegativeInteger,
  entries: Schema.Array(
    Schema.Struct({
      id: InlineId,
      email: Schema.String,
      name: NullableString,
      verified: Schema.Boolean,
      date: NullableString,
    }),
  ),
}).annotate({
  identifier: "AdminWaitlistResult",
})

export const AdminReservedUsernameInput = Schema.Struct({
  username: Schema.String,
}).annotate({
  identifier: "AdminReservedUsernameInput",
})

export const AdminReservedUsernamesResult = Schema.Struct({
  ok: Schema.Literal(true),
  usernames: Schema.Array(
    Schema.Struct({
      username: Schema.String,
      createdAt: Schema.String,
    }),
  ),
}).annotate({
  identifier: "AdminReservedUsernamesResult",
})

export const AdminServerConfigKey = Schema.Literals([
  "auth.signup_mode",
  "auth.phone_code_mode",
  "auth.session_upgrade_mode",
  "realtime.upgraded_session_transport",
  "email.default_provider",
  "gifs.klipy",
])
export const AdminServerConfigValue = Schema.Literals([
  "open",
  "invite_only",
  "disabled",
  "prelude",
  "custom",
  "native",
  "v3",
  "v2",
  "ses",
  "resend",
  "on",
  "off",
])
export const AdminServerConfigSource = Schema.Literals([
  "server_override",
  "environment",
  "database",
  "legacy_environment",
  "default",
])

export const AdminServerConfigSetting = Schema.Struct({
  key: AdminServerConfigKey,
  label: Schema.String,
  description: Schema.String,
  environmentName: Schema.String,
  allowedValues: Schema.Array(Schema.String),
  value: AdminServerConfigValue,
  source: AdminServerConfigSource,
  databaseValue: Schema.NullOr(AdminServerConfigValue),
  databaseVersion: NullableInteger,
  databaseUpdatedAt: NullableString,
  databaseUpdatedByUserId: NullableInteger,
})

export const AdminServerConfigResult = Schema.Struct({
  ok: Schema.Literal(true),
  settings: Schema.Array(AdminServerConfigSetting),
}).annotate({
  identifier: "AdminServerConfigResult",
})

export const AdminUpdateServerConfigInput = Schema.Struct({
  key: AdminServerConfigKey,
  value: AdminServerConfigValue,
  expectedVersion: Schema.NullOr(Schema.Number),
}).annotate({
  identifier: "AdminUpdateServerConfigInput",
})

export const AdminServerConfigSettingResult = Schema.Struct({
  ok: Schema.Literal(true),
  setting: AdminServerConfigSetting,
}).annotate({
  identifier: "AdminServerConfigSettingResult",
})

export const AdminEmailCampaignAudience = Schema.Struct({
  sources: Schema.Array(Schema.Literals(["inline", "waitlist"])),
  verifiedOnly: Schema.Boolean,
  platforms: Schema.Array(
    Schema.Literals([
      "ios",
      "macos",
      "web",
      "api",
      "android",
      "windows",
      "linux",
      "cli",
    ]),
  ),
  activeWithinDays: Schema.optionalKey(Schema.Number),
  joinedAfter: OptionalString,
  joinedBefore: OptionalString,
  manualEmails: Schema.Array(Schema.String),
  excludeCampaignIds: Schema.Array(Schema.Number),
  excludeInlineUsers: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(Schema.Number),
  sampleSeed: Schema.String,
  selectionOrder: Schema.optionalKey(Schema.Literals(["newest", "oldest", "random"])),
  timeZoneGroup: Schema.optionalKey(Schema.Literals([
    "all",
    "americas",
    "europe_africa",
    "asia_oceania",
  ])),
}).annotate({
  identifier: "AdminEmailCampaignAudience",
})

const AdminEmailCampaignExclusions = Schema.Struct({
  invalid: WireNonNegativeInteger,
  typo: WireNonNegativeInteger,
  unverified: WireNonNegativeInteger,
  inactive: WireNonNegativeInteger,
  platform: WireNonNegativeInteger,
  suppressed: WireNonNegativeInteger,
  priorCampaign: WireNonNegativeInteger,
  converted: WireNonNegativeInteger,
  duplicate: WireNonNegativeInteger,
  timeZone: WireNonNegativeInteger,
  limited: WireNonNegativeInteger,
})

export const AdminEmailProvider = Schema.Literals(["resend", "ses"])
export const AdminEmailFromAddress = Schema.Literals([
  "team@inline.chat",
  "founders@inline.chat",
  "mo@inline.chat",
])

export const AdminEmailProviderStatusQuery = Schema.Struct({
  provider: AdminEmailProvider,
}).annotate({
  identifier: "AdminEmailProviderStatusQuery",
})

export const AdminEmailProviderTestInput = Schema.Struct({
  provider: AdminEmailProvider,
}).annotate({
  identifier: "AdminEmailProviderTestInput",
})

export const AdminEmailCampaignPreviewInput = Schema.Struct({
  provider: AdminEmailProvider,
  subject: Schema.String,
  previewText: OptionalString,
  bodyText: Schema.String,
  previewName: OptionalString,
  visibleUnsubscribe: Schema.Boolean,
  audience: AdminEmailCampaignAudience,
}).annotate({
  identifier: "AdminEmailCampaignPreviewInput",
})

export const AdminEmailCampaignPreviewResult = Schema.Struct({
  ok: Schema.Literal(true),
  count: WireNonNegativeInteger,
  sample: Schema.Array(
    Schema.Struct({
      email: Schema.String,
      name: NullableString,
      sources: Schema.Array(Schema.String),
      joinedAt: NullableString,
    }),
  ),
  excluded: AdminEmailCampaignExclusions,
  timeZones: Schema.Struct({
    known: WireNonNegativeInteger,
    unknown: WireNonNegativeInteger,
    averageUtcOffsetMinutes: NullableInteger,
    groups: Schema.Struct({
      americas: WireNonNegativeInteger,
      europeAfrica: WireNonNegativeInteger,
      asiaOceania: WireNonNegativeInteger,
    }),
  }),
  rendered: Schema.Struct({
    subject: Schema.String,
    html: Schema.String,
    text: Schema.String,
    variables: Schema.Struct({
      name: Schema.String,
      email: Schema.String,
    }),
  }),
}).annotate({
  identifier: "AdminEmailCampaignPreviewResult",
})

export const AdminCreateEmailCampaignInput = Schema.Struct({
  name: Schema.String,
  provider: AdminEmailProvider,
  fromAddress: AdminEmailFromAddress,
  seriesKey: OptionalString,
  subject: Schema.String,
  previewText: OptionalString,
  bodyText: Schema.String,
  visibleUnsubscribe: Schema.Boolean,
  unsubscribeOverrideReason: OptionalString,
  audience: AdminEmailCampaignAudience,
  confirmation: Schema.String,
}).annotate({
  identifier: "AdminCreateEmailCampaignInput",
})

export const AdminEmailCampaignIdParams = Schema.Struct({
  id: AdminRawUserIdParam,
}).annotate({
  identifier: "AdminEmailCampaignIdParams",
})

export const AdminEmailCampaignTestInput = Schema.Struct({
  email: Schema.String,
  name: OptionalString,
}).annotate({
  identifier: "AdminEmailCampaignTestInput",
})

export const AdminEmailCampaignSendInput = Schema.Struct({
  confirmation: Schema.String,
  batchSize: Schema.Number,
}).annotate({
  identifier: "AdminEmailCampaignSendInput",
})

const AdminEmailCampaignSummary = Schema.Struct({
  id: InlineId,
  name: Schema.String,
  seriesKey: NullableString,
  subject: Schema.String,
  provider: AdminEmailProvider,
  fromAddress: AdminEmailFromAddress,
  status: Schema.String,
  recipientCount: WireNonNegativeInteger,
  pendingCount: WireNonNegativeInteger,
  preparedCount: WireNonNegativeInteger,
  contactedCount: WireNonNegativeInteger,
  suppressedCount: WireNonNegativeInteger,
  testSentAt: NullableString,
  createdAt: Schema.String,
  completedAt: NullableString,
})

export const AdminEmailCampaignsResult = Schema.Struct({
  ok: Schema.Literal(true),
  campaigns: Schema.Array(AdminEmailCampaignSummary),
}).annotate({
  identifier: "AdminEmailCampaignsResult",
})

export const AdminEmailCampaignResult = Schema.Struct({
  ok: Schema.Literal(true),
  campaign: AdminEmailCampaignSummary,
}).annotate({
  identifier: "AdminEmailCampaignResult",
})

export const AdminEmailCampaignSendResult = Schema.Struct({
  ok: Schema.Literal(true),
  attempted: WireNonNegativeInteger,
  accepted: WireNonNegativeInteger,
  unknown: WireNonNegativeInteger,
  pending: WireNonNegativeInteger,
  status: Schema.String,
  phase: Schema.String,
}).annotate({
  identifier: "AdminEmailCampaignSendResult",
})

export const AdminEmailProviderStatusResult = Schema.Struct({
  ok: Schema.Literal(true),
  providerStatus: Schema.Struct({
    provider: AdminEmailProvider,
    fromAddress: Schema.String,
    replyToAddress: Schema.String,
    region: NullableString,
    refreshedAt: Schema.String,
    available: Schema.Boolean,
    statusCode: NullableInteger,
    sendingEnabled: NullableBoolean,
    productionAccess: NullableBoolean,
    requestLimit: NullableInteger,
    requestRemaining: NullableInteger,
    requestResetAt: NullableString,
    retryAfterSeconds: NullableInteger,
    dailyQuota: NullableString,
    monthlyQuota: NullableString,
    max24HourSend: Schema.NullOr(Schema.Number),
    sentLast24Hours: Schema.NullOr(Schema.Number),
    remaining24Hours: Schema.NullOr(Schema.Number),
    maxSendRate: Schema.NullOr(Schema.Number),
    quotaWindow: Schema.NullOr(Schema.Literals(["fixed", "rolling_24_hours"])),
    senderIdentityVerified: NullableBoolean,
  }),
}).annotate({
  identifier: "AdminEmailProviderStatusResult",
})

export const AdminEmailProviderTestResult = Schema.Struct({
  ok: Schema.Literal(true),
  provider: AdminEmailProvider,
  recipient: Schema.String,
  fromAddress: Schema.String,
  replyToAddress: Schema.String,
  messageId: NullableString,
  sentAt: Schema.String,
}).annotate({
  identifier: "AdminEmailProviderTestResult",
})

export const AdminSpacesResult = Schema.Struct({
  ok: Schema.Literal(true),
  spaces: Schema.Array(
    Schema.Struct({
      id: InlineId,
      name: Schema.String,
      handle: NullableString,
      createdAt: NullableString,
      lastUpdateDate: NullableString,
      memberCount: WireNonNegativeInteger,
    }),
  ),
}).annotate({
  identifier: "AdminSpacesResult",
})

const AdminUserSummary = Schema.Struct({
  id: UserId,
  email: NullableString,
  firstName: NullableString,
  lastName: NullableString,
  emailVerified: NullableBoolean,
  username: NullableString,
  phoneNumber: NullableString,
  phoneVerified: NullableBoolean,
  online: NullableBoolean,
  lastOnline: NullableString,
  createdAt: NullableString,
  deleted: NullableBoolean,
  bot: NullableBoolean,
  pendingSetup: NullableBoolean,
  oauthConnections: Schema.optionalKey(Schema.Array(Schema.Literals(["chatgpt", "mcp"]))),
  timeZone: NullableString,
  photoFileId: NullableInlineId,
  avatarUrl: NullableString,
})

export const AdminUsersResult = Schema.Struct({
  ok: Schema.Literal(true),
  users: Schema.Array(AdminUserSummary),
}).annotate({
  identifier: "AdminUsersResult",
})

export const AdminUserIdParams = Schema.Struct({
  // Keep route parsing raw so the handler can preserve the legacy error
  // envelope. IDs must be positive safe integers.
  id: AdminRawUserIdParam,
}).annotate({
  identifier: "AdminUserIdParams",
})

export const AdminSessionPersonalData = Schema.Struct({
  country: OptionalString,
  region: OptionalString,
  city: OptionalString,
  timezone: OptionalString,
  ip: OptionalString,
  deviceName: OptionalString,
}).annotate({
  identifier: "AdminSessionPersonalData",
})

export type AdminSessionPersonalData =
  typeof AdminSessionPersonalData.Type

export const AdminUserMembership = Schema.Struct({
  id: InlineId,
  role: NullableString,
  canAccessPublicChats: Schema.Boolean,
  invitedBy: NullableUserId,
  joinedAt: NullableString,
  space: Schema.Struct({
    id: InlineId,
    name: Schema.String,
    handle: NullableString,
    isPublic: Schema.Boolean,
    createdAt: NullableString,
    deletedAt: NullableString,
  }),
}).annotate({
  identifier: "AdminUserMembership",
})

export const AdminUserSession = Schema.Struct({
  id: SessionId,
  clientType: NullableString,
  clientVersion: NullableString,
  osVersion: NullableString,
  lastActive: NullableString,
  active: Schema.Boolean,
  deviceId: NullableString,
  date: NullableString,
  revoked: NullableString,
  personalData: AdminSessionPersonalData,
}).annotate({
  identifier: "AdminUserSession",
})

export const AdminUserDetailResult = Schema.Struct({
  ok: Schema.Literal(true),
  user: Schema.Struct({
    id: UserId,
    email: NullableString,
    firstName: NullableString,
    lastName: NullableString,
    emailVerified: NullableBoolean,
    phoneNumber: NullableString,
    phoneVerified: NullableBoolean,
    username: NullableString,
    online: NullableBoolean,
    lastOnline: NullableString,
    createdAt: NullableString,
    deleted: NullableBoolean,
    bot: NullableBoolean,
    botCreatorId: NullableUserId,
    pendingSetup: NullableBoolean,
    oauthConnections: Schema.optionalKey(Schema.Array(Schema.Literals(["chatgpt", "mcp"]))),
    timeZone: NullableString,
    lastUpdateDate: NullableString,
    updateSeq: NullableInteger,
    avatarUrl: NullableString,
  }),
  stats: Schema.Struct({
    messages: WireNonNegativeInteger,
    messagesLast7d: WireNonNegativeInteger,
    threadsCreated: WireNonNegativeInteger,
    threadsCreatedLast7d: WireNonNegativeInteger,
    memberships: WireNonNegativeInteger,
    sessions: WireNonNegativeInteger,
    activeSessions: WireNonNegativeInteger,
    presenceComplete: Schema.optionalKey(Schema.Boolean),
  }),
  memberships: Schema.Array(AdminUserMembership),
  sessions: Schema.Array(AdminUserSession),
  connections: Schema.Struct({
    totalConnections: WireNonNegativeInteger,
    complete: Schema.optionalKey(Schema.Boolean),
    sessions: Schema.Array(
      Schema.Struct({
        sessionId: SessionId,
        count: WirePositiveInteger,
      }),
    ),
  }),
}).annotate({
  identifier: "AdminUserDetailResult",
})

export const AdminInvitesQuery = Schema.Struct({
  query: OptionalString,
  status: Schema.optionalKey(Schema.Literals(["redeemed", "unredeemed"])),
  ownerUserId: OptionalString,
  redeemedByUserId: OptionalString,
}).annotate({
  identifier: "AdminInvitesQuery",
})

export const AdminInvitesResult = Schema.Struct({
  ok: Schema.Literal(true),
  invites: Schema.Array(
    Schema.Struct({
      id: InlineId,
      code: Schema.String,
      ownerUserId: NullableUserId,
      redeemedByUserId: NullableUserId,
      createdByUserId: NullableUserId,
      note: NullableString,
      createdAt: Schema.String,
      redeemedAt: NullableString,
      redeemed: Schema.Boolean,
    }),
  ),
}).annotate({
  identifier: "AdminInvitesResult",
})

export const AdminInviteCountInput = Schema.Struct({
  count: Schema.Number,
  note: OptionalString,
}).annotate({
  identifier: "AdminInviteCountInput",
})

export const AdminInviteCodesResult = Schema.Struct({
  ok: Schema.Literal(true),
  codes: Schema.Array(Schema.String),
}).annotate({
  identifier: "AdminInviteCodesResult",
})

export const AdminRevokeSessionParams = Schema.Struct({
  id: AdminRawUserIdParam,
  sessionId: AdminRawSessionIdParam,
}).annotate({
  identifier: "AdminRevokeSessionParams",
})

export const AdminRevokeSessionResult = Schema.Struct({
  ok: Schema.Literal(true),
  revoked: Schema.Boolean,
  alreadyRevoked: Schema.Boolean,
}).annotate({
  identifier: "AdminRevokeSessionResult",
})

export const AdminUpdateUserInput = Schema.Struct({
  email: OptionalString,
  firstName: OptionalString,
  lastName: OptionalString,
  emailVerified: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "AdminUpdateUserInput",
})

export const AdminSpaceIdParam = Schema.NumberFromString.pipe(
  Schema.decodeTo(SpaceId),
).annotate({
  identifier: "AdminSpaceIdParam",
})

export const AdminSpaceIdParams = Schema.Struct({
  id: Schema.String.annotate({
    description: "A positive safe-integer space identifier.",
  }),
}).annotate({
  identifier: "AdminSpaceIdParams",
})

const AdminBillingCurrency = Schema.Literals(["usd", "btc"])
const AdminBillingPlanCode = Schema.Literals(["pro", "believer", "team", "business", "enterprise"])
const NullableEntityId = Schema.NullOr(WirePositiveInteger)

const AdminBillingSubscription = Schema.Struct({
  id: WirePositiveInteger,
  userId: NullableEntityId,
  spaceId: NullableEntityId,
  plan: Schema.String,
  interval: Schema.String,
  funding: Schema.String,
  status: Schema.String,
  seats: WireSafeInteger,
  paidThrough: NullableString,
  cancelAtPeriodEnd: Schema.Boolean,
  payerUserId: NullableEntityId,
  stripeSubscriptionId: NullableString,
  livemode: Schema.Boolean,
  /**
   * Credit plans: a fixed amount each period draws, in minor units of chargeCurrency. Null on
   * plans priced in USD, which draw chargeUsdCents (BTC at each period's rate).
   */
  chargeAmount: NullableInteger,
  /** The credit drawn: usd | btc. */
  chargeCurrency: NullableString,
  /** month | year */
  chargeInterval: NullableString,
  /** Price of one period in USD cents; also what MRR counts. */
  chargeUsdCents: NullableInteger,
  note: NullableString,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  endedAt: NullableString,
}).annotate({
  identifier: "AdminBillingSubscription",
})

const AdminBillingWalletEntry = Schema.Struct({
  id: WirePositiveInteger,
  userId: NullableEntityId,
  spaceId: NullableEntityId,
  currency: Schema.String,
  /** Minor units: USD cents or BTC sats. */
  amount: WireSafeInteger,
  kind: Schema.String,
  reference: NullableString,
  subscriptionId: NullableEntityId,
  adminId: NullableEntityId,
  /** When the money moved, if recorded later than that; otherwise null and createdAt applies. */
  occurredAt: NullableString,
  /** Credit plan charges: the start of the period paid for. */
  periodStart: NullableString,
  /** USD value when it happened (BTC at that day's rate), for reporting only. */
  usdCents: NullableInteger,
  createdAt: Schema.String,
}).annotate({
  identifier: "AdminBillingWalletEntry",
})

const AdminBillingOrder = Schema.Struct({
  id: Schema.String,
  buyerUserId: WirePositiveInteger,
  userId: NullableEntityId,
  spaceId: NullableEntityId,
  planCode: Schema.String,
  quantity: WireSafeInteger,
  status: Schema.String,
  livemode: Schema.Boolean,
  checkoutSessionId: NullableString,
  stripeSubscriptionId: NullableString,
  paymentIntentId: NullableString,
  subscriptionId: NullableEntityId,
  createdAt: Schema.String,
  updatedAt: Schema.String,
}).annotate({
  identifier: "AdminBillingOrder",
})

export const AdminBillingDetailResult = Schema.Struct({
  ok: Schema.Literal(true),
  isPro: Schema.Boolean,
  live: Schema.NullOr(AdminBillingSubscription),
  subscriptions: Schema.Array(AdminBillingSubscription),
  /** Balances in minor units; a currency is absent when it has no entries. */
  wallet: Schema.Struct({
    usd: Schema.optionalKey(WireSafeInteger),
    btc: Schema.optionalKey(WireSafeInteger),
  }),
  walletEntries: Schema.Array(AdminBillingWalletEntry),
  orders: Schema.Array(AdminBillingOrder),
}).annotate({
  identifier: "AdminBillingDetailResult",
})

export const AdminBillingWalletEntryInput = Schema.Struct({
  currency: AdminBillingCurrency,
  /** Signed minor units: USD cents or BTC sats. Positive credits, negative debits. */
  amount: Schema.Number,
  kind: Schema.Literals([
    "legacy_import",
    "btc_topup",
    "admin_topup",
    "plan_charge",
    "refund",
    "adjustment",
  ]),
  reference: OptionalString,
  /** ISO 8601 timestamp of when the money moved, if not now. */
  occurredAt: OptionalString,
  /** Signed USD cents the entry was worth at the time, for reporting only. */
  usdCents: Schema.optionalKey(Schema.Number),
}).annotate({
  identifier: "AdminBillingWalletEntryInput",
})

export const AdminBillingWalletEntryResult = Schema.Struct({
  ok: Schema.Literal(true),
  entry: AdminBillingWalletEntry,
}).annotate({
  identifier: "AdminBillingWalletEntryResult",
})

export const AdminBillingSetPlanInput = Schema.Struct({
  plan: AdminBillingPlanCode,
  funding: Schema.Literals(["comp", "wallet", "prepaid"]),
  /** ISO 8601 timestamp, or null for no end date. */
  paidThrough: NullableString,
  seats: Schema.optionalKey(Schema.Number),
  note: OptionalString,
  /** Positive minor units debited from the wallet with the plan. */
  walletDebit: Schema.optionalKey(
    Schema.Struct({
      currency: AdminBillingCurrency,
      amount: Schema.Number,
    }),
  ),
}).annotate({
  identifier: "AdminBillingSetPlanInput",
})

export const AdminBillingPlanResult = Schema.Struct({
  ok: Schema.Literal(true),
  subscription: Schema.NullOr(AdminBillingSubscription),
}).annotate({
  identifier: "AdminBillingPlanResult",
})

/**
 * A plan paid from credit, priced in USD per period: BTC credit is drawn at each period's
 * BTC price, USD credit draws the price itself.
 */
const AdminBillingCreditPlanFields = {
  plan: AdminBillingPlanCode,
  seats: Schema.optionalKey(Schema.Number),
  /** Advanced: a fixed amount drawn per period instead of the USD price at market rate, in USD cents or BTC sats. */
  chargeAmount: Schema.optionalKey(Schema.Number),
  chargeInterval: Schema.Literals(["month", "year"]),
  /** Price of one period in USD cents; defaults to the list price, required without one (enterprise). */
  chargeUsdCents: Schema.optionalKey(Schema.Number),
  /** ISO 8601 start of the first period (default now); a past date charges the periods since. */
  startAt: OptionalString,
  note: OptionalString,
}

export const AdminBillingRecordPaymentInput = Schema.Struct({
  currency: AdminBillingCurrency,
  /** Positive minor units received: USD cents or BTC sats. Never converted. */
  amount: Schema.Number,
  /** Transaction hash, invoice number or other note. */
  reference: OptionalString,
  /** ISO 8601 timestamp of when the payment was made, if not now. */
  occurredAt: OptionalString,
  /** What the payment was worth in USD cents when made, for reporting only; never converts it. */
  usdCents: Schema.optionalKey(Schema.Number),
  /**
   * Starts a plan paid from credit, charged per period in the payment's currency. Without it
   * the payment only tops up credit and any live credit plan catches up.
   */
  plan: Schema.optionalKey(
    Schema.Struct(AdminBillingCreditPlanFields),
  ),
}).annotate({
  identifier: "AdminBillingRecordPaymentInput",
})

export const AdminBillingCreditPlanInput = Schema.Struct({
  ...AdminBillingCreditPlanFields,
  /** The credit currency each period is drawn from. */
  chargeCurrency: AdminBillingCurrency,
}).annotate({
  identifier: "AdminBillingCreditPlanInput",
})

export const AdminBillingRecordPaymentResult = Schema.Struct({
  ok: Schema.Literal(true),
  credit: AdminBillingWalletEntry,
  subscription: Schema.NullOr(AdminBillingSubscription),
}).annotate({
  identifier: "AdminBillingRecordPaymentResult",
})

/** Display names for the billing subject; the user fields name the buyer on space checkouts. */
const AdminBillingSubjectNames = {
  userName: NullableString,
  username: NullableString,
  spaceName: NullableString,
}

export const AdminFinancialsResult = Schema.Struct({
  ok: Schema.Literal(true),
  /** Current BTC price in USD used for estimates; null when unavailable or not needed. */
  btcUsd: Schema.NullOr(Schema.Number),
  /** Recurring revenue of live plans with access, in USD cents per month (ARR is 12x). */
  mrr: Schema.Struct({
    mrrUsdCents: WireSafeInteger,
    arrUsdCents: WireSafeInteger,
    stripeUsdCents: WireSafeInteger,
    creditUsdCents: WireSafeInteger,
    payingPlans: WireSafeInteger,
    compPlans: WireSafeInteger,
    /** Live paid plans with no known USD value. */
    unpricedPlans: WireSafeInteger,
    /** Stripe test-mode subscriptions, excluded from MRR. */
    testModeUsdCents: WireSafeInteger,
    testModePlans: WireSafeInteger,
    /** Monthly draw from credit per currency in minor units; USD-priced BTC plans are estimated at btcUsd. */
    creditMonthlyByCurrency: Schema.Struct({
      usd: Schema.optionalKey(WireSafeInteger),
      btc: Schema.optionalKey(WireSafeInteger),
    }),
  }),
  live: Schema.Array(
    Schema.Struct({
      ...AdminBillingSubscription.fields,
      isPro: Schema.Boolean,
      /** Credit plans: the balance in chargeCurrency's minor units. */
      creditBalance: NullableInteger,
      /** Credit plans: when the current credit runs out if nothing is added (USD-priced BTC at btcUsd). */
      creditRunsOutAt: NullableString,
      /** USD cents per month this plan represents; null when paid but unpriced. */
      monthlyUsdCents: NullableInteger,
      ...AdminBillingSubjectNames,
    }),
  ),
  /** Non-zero wallet balances per subject and currency, in minor units. */
  balances: Schema.Array(
    Schema.Struct({
      userId: NullableEntityId,
      spaceId: NullableEntityId,
      currency: Schema.String,
      balance: WireSafeInteger,
      ...AdminBillingSubjectNames,
    }),
  ),
  entries: Schema.Array(
    Schema.Struct({
      ...AdminBillingWalletEntry.fields,
      ...AdminBillingSubjectNames,
    }),
  ),
  orders: Schema.Array(
    Schema.Struct({
      ...AdminBillingOrder.fields,
      ...AdminBillingSubjectNames,
    }),
  ),
  /** Credit received outside Stripe, per currency, in minor units. */
  receivedOffStripe: Schema.Struct({
    usd: Schema.optionalKey(WireSafeInteger),
    btc: Schema.optionalKey(WireSafeInteger),
  }),
}).annotate({
  identifier: "AdminFinancialsResult",
})

export const AdminAvatarBody = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({
    contentType: "image/*",
  }),
).annotate({
  identifier: "AdminAvatarBody",
  description:
    "Avatar image bytes. The concrete image media type is returned in Content-Type.",
})
