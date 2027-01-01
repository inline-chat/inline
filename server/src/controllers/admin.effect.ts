import {
  Effect,
} from "effect"
import {
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http"
import {
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  OpenApi,
} from "effect/unstable/httpapi"
import {
  ErrorReporter,
} from "../core/errors/errorReporter"
import {
  makePlatformApiBase,
  PLATFORM_API_ID,
} from "../core/http/openApi"
import {
  defineHttpRouteGroup,
} from "../core/http/routeGroup"
import {
  type AdminBillingSubject,
  AdminOperations,
  type AdminRejected,
} from "./adminOperations.effect"
import {
  AdminAvatarAuthentication,
  AdminAvatarOriginGuard,
  AdminAvatarSetupComplete,
  AdminAuthentication,
  AdminOriginGuard,
  AdminRecentStepUp,
  AdminSetupComplete,
} from "./adminSecurity.effect"
import {
  adminRequestInfo as infoOnly,
  completeAdminRequest as complete,
  decodeAdminBody as decodeBody,
  decodeAdminPathParam as decodePathParam,
  decodeAdminQuery as decodeQuery,
  withAdminSession as withSession,
} from "./adminTransport.effect"
import {
  AdminAvatarBadRequest,
  AdminAvatarNotFound,
  AdminAvatarServiceUnavailable,
  AdminBillingBadRequest,
  AdminBillingConflict,
  AdminGrantInvitesBadRequest,
  AdminInvalidCountBadRequest,
  AdminInvalidSessionBadRequest,
  AdminInvalidUserBadRequest,
  AdminInternalServerError,
  AdminLoginBadRequest,
  AdminLoginTooManyRequests,
  AdminLoginUnauthorized,
  AdminNotFound,
  AdminReservedUsernameBadRequest,
  AdminSendEmailCodeBadRequest,
  AdminSendEmailCodeForbidden,
  AdminSendEmailCodeInternal,
  AdminServerConfigBadRequest,
  AdminServerConfigConflict,
  AdminChangePasswordBadRequest,
  AdminChangePasswordForbidden,
  AdminChangePasswordTooManyRequests,
  AdminChangePasswordUnauthorized,
  AdminDevLoginForbidden,
  AdminSetPasswordBadRequest,
  AdminSetPasswordForbidden,
  AdminStepUpBadRequest,
  AdminStepUpForbidden,
  AdminStepUpUnauthorized,
  AdminTotpSetupBadRequest,
  AdminTotpSetupForbidden,
  AdminTotpVerifyBadRequest,
  AdminTotpVerifyForbidden,
  AdminTransportBadRequest,
  AdminUpdateUserBadRequest,
  AdminValidationError,
  AdminVerifyEmailCodeBadRequest,
  AdminVerifyEmailCodeForbidden,
  AdminVerifyEmailCodeInternal,
  AdminVerifyEmailCodeUnauthorized,
} from "./adminErrors.effect"
import {
  AdminActiveUsersQuery,
  AdminActiveUsersResult,
  AdminAppMetricsResult,
  AdminAvatarBody,
  AdminBillingCreditPlanInput,
  AdminBillingDetailResult,
  AdminBillingPlanResult,
  AdminBillingRecordPaymentInput,
  AdminBillingRecordPaymentResult,
  AdminBillingSetPlanInput,
  AdminBillingWalletEntryInput,
  AdminBillingWalletEntryResult,
  AdminCreateEmailCampaignInput,
  AdminEmailCampaignPreviewInput,
  AdminEmailCampaignPreviewResult,
  AdminEmailCampaignResult,
  AdminEmailCampaignSendInput,
  AdminEmailCampaignSendResult,
  AdminEmailCampaignsResult,
  AdminEmailCampaignTestInput,
  AdminEmailProviderStatusResult,
  AdminEmailProviderStatusQuery,
  AdminEmailProviderTestInput,
  AdminEmailProviderTestResult,
  AdminFinancialsResult,
  AdminInviteCodesResult,
  AdminInviteCountInput,
  AdminInvitesQuery,
  AdminInvitesResult,
  AdminLoginInput,
  AdminMeResult,
  AdminOverviewMetricsResult,
  AdminReservedUsernameInput,
  AdminReservedUsernamesResult,
  AdminRevokeSessionParams,
  AdminRevokeSessionResult,
  AdminSearchQuery,
  AdminSendEmailCodeInput,
  AdminSendEmailCodeResult,
  AdminServerConfigResult,
  AdminServerConfigSettingResult,
  AdminSessionIdParam,
  AdminChangePasswordInput,
  AdminSetPasswordInput,
  AdminSpaceIdParam,
  AdminSpaceIdParams,
  AdminSpacesResult,
  AdminStepUpInput,
  AdminStepUpResult,
  AdminSuccess,
  AdminTechnicalMetricsResult,
  AdminTotpCodeInput,
  AdminTotpSetupResult,
  AdminUpdateUserInput,
  AdminUpdateServerConfigInput,
  AdminUserDetailResult,
  AdminUserIdParam,
  AdminUserIdParams,
  AdminUsersResult,
  AdminVerifyEmailCodeInput,
  AdminVerifyEmailCodeResult,
  AdminWaitlistResult,
} from "./adminSchemas.effect"

const adminCookieResponseDocs = (
  description: string,
) =>
  OpenApi.annotations({
    transform: (operation) => {
      const response = operation["responses"]?.["200"]
      if (response !== undefined) {
        response.headers = {
          ...response.headers,
          "Set-Cookie": {
            description,
            schema: {
              type: "string",
            },
          },
        }
      }
      return operation
    },
  })

const publicEndpoint = <
  E,
>(
  endpoint: E,
): HttpApiEndpoint.AddMiddleware<
  E,
  AdminOriginGuard
> =>
  (
    endpoint as unknown as HttpApiEndpoint.Top
  ).middleware(AdminOriginGuard) as unknown as HttpApiEndpoint.AddMiddleware<
    E,
    AdminOriginGuard
  >

const authenticatedEndpoint = <
  E,
>(
  endpoint: E,
): HttpApiEndpoint.AddMiddleware<
  HttpApiEndpoint.AddMiddleware<
    E,
    AdminAuthentication
  >,
  AdminOriginGuard
> =>
  (
    endpoint as unknown as HttpApiEndpoint.Top
  )
    .middleware(AdminAuthentication)
    .middleware(AdminOriginGuard) as unknown as HttpApiEndpoint.AddMiddleware<
      HttpApiEndpoint.AddMiddleware<
        E,
        AdminAuthentication
      >,
      AdminOriginGuard
    >

const setupEndpoint = <
  E,
>(
  endpoint: E,
): HttpApiEndpoint.AddMiddleware<
  HttpApiEndpoint.AddMiddleware<
    HttpApiEndpoint.AddMiddleware<
      E,
      AdminSetupComplete
    >,
    AdminAuthentication
  >,
  AdminOriginGuard
> =>
  (
    endpoint as unknown as HttpApiEndpoint.Top
  )
    .middleware(AdminSetupComplete)
    .middleware(AdminAuthentication)
    .middleware(AdminOriginGuard) as unknown as HttpApiEndpoint.AddMiddleware<
      HttpApiEndpoint.AddMiddleware<
        HttpApiEndpoint.AddMiddleware<
          E,
          AdminSetupComplete
        >,
        AdminAuthentication
      >,
      AdminOriginGuard
    >

const stepUpEndpoint = <
  E,
>(
  endpoint: E,
): HttpApiEndpoint.AddMiddleware<
  HttpApiEndpoint.AddMiddleware<
    HttpApiEndpoint.AddMiddleware<
      HttpApiEndpoint.AddMiddleware<
        E,
        AdminRecentStepUp
      >,
      AdminSetupComplete
    >,
    AdminAuthentication
  >,
  AdminOriginGuard
> =>
  (
    endpoint as unknown as HttpApiEndpoint.Top
  )
    .middleware(AdminRecentStepUp)
    .middleware(AdminSetupComplete)
    .middleware(AdminAuthentication)
    .middleware(AdminOriginGuard) as unknown as HttpApiEndpoint.AddMiddleware<
      HttpApiEndpoint.AddMiddleware<
        HttpApiEndpoint.AddMiddleware<
          HttpApiEndpoint.AddMiddleware<
            E,
            AdminRecentStepUp
          >,
          AdminSetupComplete
        >,
        AdminAuthentication
      >,
      AdminOriginGuard
    >

const avatarEndpoint = <
  E,
>(
  endpoint: E,
): HttpApiEndpoint.AddMiddleware<
  HttpApiEndpoint.AddMiddleware<
    HttpApiEndpoint.AddMiddleware<
      E,
      AdminAvatarSetupComplete
    >,
    AdminAvatarAuthentication
  >,
  AdminAvatarOriginGuard
> =>
  (
    endpoint as unknown as HttpApiEndpoint.Top
  )
    .middleware(AdminAvatarSetupComplete)
    .middleware(AdminAvatarAuthentication)
    .middleware(AdminAvatarOriginGuard) as unknown as HttpApiEndpoint.AddMiddleware<
      HttpApiEndpoint.AddMiddleware<
        HttpApiEndpoint.AddMiddleware<
          E,
          AdminAvatarSetupComplete
        >,
        AdminAvatarAuthentication
      >,
      AdminAvatarOriginGuard
    >

const sendEmailCodeEndpoint = publicEndpoint(
  HttpApiEndpoint.post(
    "adminSendEmailCode",
    "/admin/auth/send-email-code",
    {
      payload: AdminSendEmailCodeInput,
      success: AdminSendEmailCodeResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminSendEmailCodeBadRequest,
        AdminSendEmailCodeForbidden,
        AdminSendEmailCodeInternal,
      ],
    },
  ),
)

const devLoginEndpoint = publicEndpoint(
  HttpApiEndpoint.post(
    "adminDevLogin",
    "/admin/auth/dev-login",
    {
      success: AdminSuccess,
      error: AdminDevLoginForbidden,
    },
  ).annotateMerge(
    adminCookieResponseDocs(
      "Creates a local development-only admin session cookie.",
    ),
  ),
)

const verifyEmailCodeEndpoint = publicEndpoint(
  HttpApiEndpoint.post(
    "adminVerifyEmailCode",
    "/admin/auth/verify-email-code",
    {
      payload: AdminVerifyEmailCodeInput,
      success: AdminVerifyEmailCodeResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminVerifyEmailCodeBadRequest,
        AdminVerifyEmailCodeUnauthorized,
        AdminVerifyEmailCodeForbidden,
        AdminVerifyEmailCodeInternal,
      ],
    },
  ).annotateMerge(
    adminCookieResponseDocs(
      "Creates the HttpOnly, SameSite=Strict admin session cookie.",
    ),
  ),
)

const loginEndpoint = publicEndpoint(
  HttpApiEndpoint.post(
    "adminLogin",
    "/admin/auth/login",
    {
      payload: AdminLoginInput,
      success: AdminSuccess,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminLoginBadRequest,
        AdminLoginUnauthorized,
        AdminLoginTooManyRequests,
        AdminInternalServerError,
      ],
    },
  ).annotateMerge(
    adminCookieResponseDocs(
      "Creates the HttpOnly, SameSite=Strict admin session cookie.",
    ),
  ),
)

const setPasswordEndpoint = authenticatedEndpoint(
  HttpApiEndpoint.post(
    "adminSetPassword",
    "/admin/auth/set-password",
    {
      payload: AdminSetPasswordInput,
      success: AdminSuccess,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminSetPasswordBadRequest,
        AdminSetPasswordForbidden,
      ],
    },
  ),
)

const changePasswordEndpoint = authenticatedEndpoint(
  HttpApiEndpoint.post(
    "adminChangePassword",
    "/admin/auth/change-password",
    {
      payload: AdminChangePasswordInput,
      success: AdminSuccess,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminChangePasswordBadRequest,
        AdminChangePasswordUnauthorized,
        AdminChangePasswordForbidden,
        AdminChangePasswordTooManyRequests,
      ],
    },
  ),
)

const setupTotpEndpoint = authenticatedEndpoint(
  HttpApiEndpoint.get(
    "adminSetupTotp",
    "/admin/auth/totp/setup",
    {
      success: AdminTotpSetupResult,
      error: [
        AdminTotpSetupBadRequest,
        AdminTotpSetupForbidden,
      ],
    },
  ),
)

const verifyTotpEndpoint = authenticatedEndpoint(
  HttpApiEndpoint.post(
    "adminVerifyTotp",
    "/admin/auth/totp/verify",
    {
      payload: AdminTotpCodeInput,
      success: AdminSuccess,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminTotpVerifyBadRequest,
        AdminTotpVerifyForbidden,
      ],
    },
  ),
)

const stepUpAuthEndpoint = authenticatedEndpoint(
  HttpApiEndpoint.post(
    "adminStepUp",
    "/admin/auth/step-up",
    {
      payload: AdminStepUpInput,
      success: AdminStepUpResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminStepUpBadRequest,
        AdminStepUpUnauthorized,
        AdminStepUpForbidden,
      ],
    },
  ),
)

const logoutEndpoint = authenticatedEndpoint(
  HttpApiEndpoint.post(
    "adminLogout",
    "/admin/auth/logout",
    {
      success: AdminSuccess,
    },
  ).annotateMerge(
    adminCookieResponseDocs(
      "Clears the admin session cookie with Max-Age=0.",
    ),
  ),
)

const meEndpoint = authenticatedEndpoint(
  HttpApiEndpoint.get("adminMe", "/admin/me", {
    success: AdminMeResult,
  }),
)

const technicalMetricsEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminTechnicalMetrics",
    "/admin/metrics/technical",
    {
      success: AdminTechnicalMetricsResult,
    },
  ),
)

const appMetricsEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminAppMetrics",
    "/admin/metrics/app",
    {
      success: AdminAppMetricsResult,
    },
  ),
)

const overviewMetricsEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminOverviewMetrics",
    "/admin/metrics/overview",
    {
      success: AdminOverviewMetricsResult,
    },
  ),
)

const activeUsersEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminActiveUsers",
    "/admin/metrics/active-users",
    {
      payload: AdminActiveUsersQuery.fields,
      success: AdminActiveUsersResult,
      error: AdminValidationError,
    },
  ),
)

const waitlistEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminWaitlist",
    "/admin/waitlist",
    {
      payload: AdminSearchQuery.fields,
      success: AdminWaitlistResult,
      error: AdminValidationError,
    },
  ),
)

const reservedUsernamesEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminReservedUsernames",
    "/admin/reserved-usernames",
    {
      success: AdminReservedUsernamesResult,
    },
  ),
)

const reserveUsernameEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminReserveUsername",
    "/admin/reserved-usernames",
    {
      payload: AdminReservedUsernameInput,
      success: AdminReservedUsernamesResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminReservedUsernameBadRequest,
      ],
    },
  ),
)

const unreserveUsernameEndpoint = stepUpEndpoint(
  HttpApiEndpoint.delete(
    "adminUnreserveUsername",
    "/admin/reserved-usernames",
    {
      payload: AdminReservedUsernameInput,
      success: AdminReservedUsernamesResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminReservedUsernameBadRequest,
      ],
    },
  ),
)

const emailCampaignsEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminEmailCampaigns",
    "/admin/email-campaigns",
    {
      success: AdminEmailCampaignsResult,
    },
  ),
)

const serverConfigEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminServerConfig",
    "/admin/server-config",
    {
      success: AdminServerConfigResult,
    },
  ),
)

const updateServerConfigEndpoint = stepUpEndpoint(
  HttpApiEndpoint.put(
    "adminUpdateServerConfig",
    "/admin/server-config",
    {
      payload: AdminUpdateServerConfigInput,
      success: AdminServerConfigSettingResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminServerConfigBadRequest,
        AdminServerConfigConflict,
      ],
    },
  ),
)

const emailProviderStatusEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminEmailProviderStatus",
    "/admin/email-provider-status",
    {
      payload: AdminEmailProviderStatusQuery.fields,
      success: AdminEmailProviderStatusResult,
      error: AdminValidationError,
    },
  ),
)

const testEmailProviderEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminTestEmailProvider",
    "/admin/email-provider-test",
    {
      payload: AdminEmailProviderTestInput,
      success: AdminEmailProviderTestResult,
      error: [AdminTransportBadRequest, AdminValidationError],
    },
  ),
)

const previewEmailCampaignEndpoint = setupEndpoint(
  HttpApiEndpoint.post(
    "adminPreviewEmailCampaign",
    "/admin/email-campaigns/preview",
    {
      payload: AdminEmailCampaignPreviewInput,
      success: AdminEmailCampaignPreviewResult,
      error: [AdminTransportBadRequest, AdminValidationError],
    },
  ),
)

const createEmailCampaignEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminCreateEmailCampaign",
    "/admin/email-campaigns",
    {
      payload: AdminCreateEmailCampaignInput,
      success: AdminEmailCampaignResult,
      error: [AdminTransportBadRequest, AdminValidationError],
    },
  ),
)

const testEmailCampaignEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminTestEmailCampaign",
    "/admin/email-campaigns/:id/test",
    {
      payload: AdminEmailCampaignTestInput,
      success: AdminSuccess,
      error: [AdminTransportBadRequest, AdminValidationError, AdminNotFound],
    },
  ),
)

const sendEmailCampaignEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminSendEmailCampaign",
    "/admin/email-campaigns/:id/send",
    {
      payload: AdminEmailCampaignSendInput,
      success: AdminEmailCampaignSendResult,
      error: [AdminTransportBadRequest, AdminValidationError, AdminNotFound],
    },
  ),
)

const pauseEmailCampaignEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminPauseEmailCampaign",
    "/admin/email-campaigns/:id/pause",
    {
      success: AdminSuccess,
      error: [AdminTransportBadRequest, AdminNotFound],
    },
  ),
)

const spacesEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminSpaces",
    "/admin/spaces",
    {
      payload: AdminSearchQuery.fields,
      success: AdminSpacesResult,
      error: AdminValidationError,
    },
  ),
)

const usersEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminUsers",
    "/admin/users",
    {
      payload: AdminSearchQuery.fields,
      success: AdminUsersResult,
      error: AdminValidationError,
    },
  ),
)

const userAvatarEndpoint = avatarEndpoint(
  HttpApiEndpoint.get(
    "adminUserAvatar",
    "/admin/users/:id/avatar",
    {
      params: AdminUserIdParams.fields,
      success: AdminAvatarBody,
      error: [
        AdminAvatarBadRequest,
        AdminAvatarNotFound,
        AdminAvatarServiceUnavailable,
      ],
    },
  ),
)

const userDetailEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminUserDetail",
    "/admin/users/:id",
    {
      params: AdminUserIdParams.fields,
      success: AdminUserDetailResult,
      error: [
        AdminInvalidUserBadRequest,
        AdminNotFound,
      ],
    },
  ),
)

const invitesEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminInvites",
    "/admin/invites",
    {
      payload: AdminInvitesQuery.fields,
      success: AdminInvitesResult,
      error: AdminValidationError,
    },
  ),
)

const generateInvitesEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminGenerateInvites",
    "/admin/invites/generate",
    {
      payload: AdminInviteCountInput,
      success: AdminInviteCodesResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminInvalidCountBadRequest,
      ],
    },
  ),
)

const grantInvitesEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminGrantInvites",
    "/admin/users/:id/invites",
    {
      params: AdminUserIdParams.fields,
      payload: AdminInviteCountInput,
      success: AdminInviteCodesResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminGrantInvitesBadRequest,
        AdminNotFound,
      ],
    },
  ),
)

const revokeSessionEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminRevokeSession",
    "/admin/users/:id/sessions/:sessionId/revoke",
    {
      params: AdminRevokeSessionParams.fields,
      success: AdminRevokeSessionResult,
      error: [
        AdminInvalidSessionBadRequest,
        AdminNotFound,
      ],
    },
  ),
)

const updateUserEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminUpdateUser",
    "/admin/users/:id/update",
    {
      params: AdminUserIdParams.fields,
      payload: AdminUpdateUserInput,
      success: AdminSuccess,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminUpdateUserBadRequest,
        AdminNotFound,
      ],
    },
  ),
)

const userBillingEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminUserBilling",
    "/admin/users/:id/billing",
    {
      params: AdminUserIdParams.fields,
      success: AdminBillingDetailResult,
      error: [
        AdminBillingBadRequest,
        AdminNotFound,
      ],
    },
  ),
)

const spaceBillingEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminSpaceBilling",
    "/admin/spaces/:id/billing",
    {
      params: AdminSpaceIdParams.fields,
      success: AdminBillingDetailResult,
      error: [
        AdminBillingBadRequest,
        AdminNotFound,
      ],
    },
  ),
)

const userBillingWalletEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminUserBillingWallet",
    "/admin/users/:id/billing/wallet",
    {
      params: AdminUserIdParams.fields,
      payload: AdminBillingWalletEntryInput,
      success: AdminBillingWalletEntryResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminBillingBadRequest,
        AdminNotFound,
      ],
    },
  ),
)

const spaceBillingWalletEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminSpaceBillingWallet",
    "/admin/spaces/:id/billing/wallet",
    {
      params: AdminSpaceIdParams.fields,
      payload: AdminBillingWalletEntryInput,
      success: AdminBillingWalletEntryResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminBillingBadRequest,
        AdminNotFound,
      ],
    },
  ),
)

const userBillingPlanEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminUserBillingPlan",
    "/admin/users/:id/billing/plan",
    {
      params: AdminUserIdParams.fields,
      payload: AdminBillingSetPlanInput,
      success: AdminBillingPlanResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminBillingBadRequest,
        AdminNotFound,
        AdminBillingConflict,
      ],
    },
  ),
)

const spaceBillingPlanEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminSpaceBillingPlan",
    "/admin/spaces/:id/billing/plan",
    {
      params: AdminSpaceIdParams.fields,
      payload: AdminBillingSetPlanInput,
      success: AdminBillingPlanResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminBillingBadRequest,
        AdminNotFound,
        AdminBillingConflict,
      ],
    },
  ),
)

const userBillingPlanEndEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminUserBillingPlanEnd",
    "/admin/users/:id/billing/plan/end",
    {
      params: AdminUserIdParams.fields,
      success: AdminBillingPlanResult,
      error: [
        AdminBillingBadRequest,
        AdminNotFound,
        AdminBillingConflict,
      ],
    },
  ),
)

const spaceBillingPlanEndEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminSpaceBillingPlanEnd",
    "/admin/spaces/:id/billing/plan/end",
    {
      params: AdminSpaceIdParams.fields,
      success: AdminBillingPlanResult,
      error: [
        AdminBillingBadRequest,
        AdminNotFound,
        AdminBillingConflict,
      ],
    },
  ),
)

const userBillingPaymentEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminUserBillingPayment",
    "/admin/users/:id/billing/payment",
    {
      params: AdminUserIdParams.fields,
      payload: AdminBillingRecordPaymentInput,
      success: AdminBillingRecordPaymentResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminBillingBadRequest,
        AdminNotFound,
        AdminBillingConflict,
      ],
    },
  ),
)

const spaceBillingPaymentEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminSpaceBillingPayment",
    "/admin/spaces/:id/billing/payment",
    {
      params: AdminSpaceIdParams.fields,
      payload: AdminBillingRecordPaymentInput,
      success: AdminBillingRecordPaymentResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminBillingBadRequest,
        AdminNotFound,
        AdminBillingConflict,
      ],
    },
  ),
)

const userBillingCreditPlanEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminUserBillingCreditPlan",
    "/admin/users/:id/billing/credit-plan",
    {
      params: AdminUserIdParams.fields,
      payload: AdminBillingCreditPlanInput,
      success: AdminBillingPlanResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminBillingBadRequest,
        AdminNotFound,
        AdminBillingConflict,
      ],
    },
  ),
)

const spaceBillingCreditPlanEndpoint = stepUpEndpoint(
  HttpApiEndpoint.post(
    "adminSpaceBillingCreditPlan",
    "/admin/spaces/:id/billing/credit-plan",
    {
      params: AdminSpaceIdParams.fields,
      payload: AdminBillingCreditPlanInput,
      success: AdminBillingPlanResult,
      error: [
        AdminTransportBadRequest,
        AdminValidationError,
        AdminBillingBadRequest,
        AdminNotFound,
        AdminBillingConflict,
      ],
    },
  ),
)

const financialsEndpoint = setupEndpoint(
  HttpApiEndpoint.get(
    "adminFinancials",
    "/admin/financials",
    {
      success: AdminFinancialsResult,
    },
  ),
)

export const AdminApiGroup = HttpApiGroup.make(
  "admin",
).add(
  devLoginEndpoint,
  sendEmailCodeEndpoint,
  verifyEmailCodeEndpoint,
  loginEndpoint,
  setPasswordEndpoint,
  changePasswordEndpoint,
  setupTotpEndpoint,
  verifyTotpEndpoint,
  stepUpAuthEndpoint,
  logoutEndpoint,
  meEndpoint,
  technicalMetricsEndpoint,
  appMetricsEndpoint,
  overviewMetricsEndpoint,
  activeUsersEndpoint,
  waitlistEndpoint,
  reservedUsernamesEndpoint,
  reserveUsernameEndpoint,
  unreserveUsernameEndpoint,
  emailCampaignsEndpoint,
  serverConfigEndpoint,
  updateServerConfigEndpoint,
  emailProviderStatusEndpoint,
  testEmailProviderEndpoint,
  previewEmailCampaignEndpoint,
  createEmailCampaignEndpoint,
  testEmailCampaignEndpoint,
  sendEmailCampaignEndpoint,
  pauseEmailCampaignEndpoint,
  spacesEndpoint,
  usersEndpoint,
  userAvatarEndpoint,
  userDetailEndpoint,
  invitesEndpoint,
  generateInvitesEndpoint,
  grantInvitesEndpoint,
  revokeSessionEndpoint,
  updateUserEndpoint,
  userBillingEndpoint,
  spaceBillingEndpoint,
  userBillingWalletEndpoint,
  spaceBillingWalletEndpoint,
  userBillingPlanEndpoint,
  spaceBillingPlanEndpoint,
  userBillingPlanEndEndpoint,
  spaceBillingPlanEndEndpoint,
  userBillingPaymentEndpoint,
  spaceBillingPaymentEndpoint,
  userBillingCreditPlanEndpoint,
  spaceBillingCreditPlanEndpoint,
  financialsEndpoint,
)

export const makeAdminRouteGroup = () => {
  const api = makePlatformApiBase(
    "https://api.inline.chat",
  ).add(AdminApiGroup)
  const handlers = HttpApiBuilder.group(
    api,
    "admin",
    (groupHandlers) =>
      Effect.gen(function* () {
        const services = yield* Effect.context<
          | AdminOperations
          | ErrorReporter
        >()
        const operations = yield* AdminOperations
        const run = <
          E,
          R,
        >(
          effect: Effect.Effect<
            HttpServerResponse.HttpServerResponse,
            E,
            R
          >,
        ) => Effect.provide(effect, services)

        const billingSubject = (
          request: HttpServerRequest.HttpServerRequest,
          kind: "user" | "space",
        ): Effect.Effect<AdminBillingSubject, AdminRejected> =>
          kind === "user"
            ? decodePathParam(
                request,
                2,
                AdminUserIdParam,
                {
                  status: 400,
                  error: "invalid_user",
                },
              ).pipe(
                Effect.map((userId) => ({ userId })),
              )
            : decodePathParam(
                request,
                2,
                AdminSpaceIdParam,
                {
                  status: 400,
                  error: "invalid_space",
                },
              ).pipe(
                Effect.map((spaceId) => ({ spaceId })),
              )

        const billingDetail = (
          request: HttpServerRequest.HttpServerRequest,
          kind: "user" | "space",
        ) =>
          run(
            complete(
              `admin.${kind}s.billing`,
              AdminBillingDetailResult,
              withSession((session) =>
                billingSubject(request, kind).pipe(
                  Effect.flatMap((subject) =>
                    operations.billingDetail(
                      subject,
                      session,
                    ),
                  ),
                ),
              ),
            ),
          )

        const billingWallet = (
          request: HttpServerRequest.HttpServerRequest,
          kind: "user" | "space",
        ) =>
          run(
            complete(
              `admin.${kind}s.billing.wallet`,
              AdminBillingWalletEntryResult,
              decodeBody(
                request,
                AdminBillingWalletEntryInput,
              ).pipe(
                Effect.flatMap(({ input, info }) =>
                  withSession((session) =>
                    billingSubject(request, kind).pipe(
                      Effect.flatMap((subject) =>
                        operations.addBillingWalletEntry(
                          subject,
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )

        const billingPlan = (
          request: HttpServerRequest.HttpServerRequest,
          kind: "user" | "space",
        ) =>
          run(
            complete(
              `admin.${kind}s.billing.plan`,
              AdminBillingPlanResult,
              decodeBody(
                request,
                AdminBillingSetPlanInput,
              ).pipe(
                Effect.flatMap(({ input, info }) =>
                  withSession((session) =>
                    billingSubject(request, kind).pipe(
                      Effect.flatMap((subject) =>
                        operations.setBillingPlan(
                          subject,
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )

        const billingPlanEnd = (
          request: HttpServerRequest.HttpServerRequest,
          kind: "user" | "space",
        ) =>
          run(
            complete(
              `admin.${kind}s.billing.plan.end`,
              AdminBillingPlanResult,
              infoOnly(request).pipe(
                Effect.flatMap((info) =>
                  withSession((session) =>
                    billingSubject(request, kind).pipe(
                      Effect.flatMap((subject) =>
                        operations.endBillingPlan(
                          subject,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )

        const billingPayment = (
          request: HttpServerRequest.HttpServerRequest,
          kind: "user" | "space",
        ) =>
          run(
            complete(
              `admin.${kind}s.billing.payment`,
              AdminBillingRecordPaymentResult,
              decodeBody(
                request,
                AdminBillingRecordPaymentInput,
              ).pipe(
                Effect.flatMap(({ input, info }) =>
                  withSession((session) =>
                    billingSubject(request, kind).pipe(
                      Effect.flatMap((subject) =>
                        operations.recordBillingPayment(
                          subject,
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )

        const billingCreditPlan = (
          request: HttpServerRequest.HttpServerRequest,
          kind: "user" | "space",
        ) =>
          run(
            complete(
              `admin.${kind}s.billing.credit-plan`,
              AdminBillingPlanResult,
              decodeBody(
                request,
                AdminBillingCreditPlanInput,
              ).pipe(
                Effect.flatMap(({ input, info }) =>
                  withSession((session) =>
                    billingSubject(request, kind).pipe(
                      Effect.flatMap((subject) =>
                        operations.startBillingCreditPlan(
                          subject,
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )

        return groupHandlers
          .handleRaw(
            "adminDevLogin",
            ({ request }) =>
              run(
                complete(
                  "admin.auth.dev-login",
                  AdminSuccess,
                  infoOnly(request).pipe(
                    Effect.flatMap((info) =>
                      operations.devLogin(info),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminSendEmailCode",
            ({ request }) =>
              run(
                complete(
                  "admin.auth.send-email-code",
                  AdminSendEmailCodeResult,
                  decodeBody(
                    request,
                    AdminSendEmailCodeInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      operations.sendEmailCode(
                        input,
                        info,
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminVerifyEmailCode",
            ({ request }) =>
              run(
                complete(
                  "admin.auth.verify-email-code",
                  AdminVerifyEmailCodeResult,
                  decodeBody(
                    request,
                    AdminVerifyEmailCodeInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      operations.verifyEmailCode(
                        input,
                        info,
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminLogin",
            ({ request }) =>
              run(
                complete(
                  "admin.auth.login",
                  AdminSuccess,
                  decodeBody(
                    request,
                    AdminLoginInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      operations.login(input, info),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminSetPassword",
            ({ request }) =>
              run(
                complete(
                  "admin.auth.set-password",
                  AdminSuccess,
                  decodeBody(
                    request,
                    AdminSetPasswordInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.setPassword(
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminChangePassword",
            ({ request }) =>
              run(
                complete(
                  "admin.auth.change-password",
                  AdminSuccess,
                  decodeBody(
                    request,
                    AdminChangePasswordInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.changePassword(
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminSetupTotp",
            () =>
              run(
                complete(
                  "admin.auth.totp.setup",
                  AdminTotpSetupResult,
                  withSession((session) =>
                    operations.setupTotp(session),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminVerifyTotp",
            ({ request }) =>
              run(
                complete(
                  "admin.auth.totp.verify",
                  AdminSuccess,
                  decodeBody(
                    request,
                    AdminTotpCodeInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.verifyTotp(
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminStepUp",
            ({ request }) =>
              run(
                complete(
                  "admin.auth.step-up",
                  AdminStepUpResult,
                  decodeBody(
                    request,
                    AdminStepUpInput,
                  ).pipe(
                    Effect.flatMap(({ input }) =>
                      withSession((session) =>
                        operations.stepUp(
                          input,
                          session,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminLogout",
            () =>
              run(
                complete(
                  "admin.auth.logout",
                  AdminSuccess,
                  withSession((session) =>
                    operations.logout(session),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminMe",
            () =>
              run(
                complete(
                  "admin.me",
                  AdminMeResult,
                  withSession((session) =>
                    operations.me(session),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminTechnicalMetrics",
            () =>
              run(
                complete(
                  "admin.metrics.technical",
                  AdminTechnicalMetricsResult,
                  withSession((session) =>
                    operations.technicalMetrics(session),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminAppMetrics",
            () =>
              run(
                complete(
                  "admin.metrics.app",
                  AdminAppMetricsResult,
                  withSession((session) =>
                    operations.appMetrics(session),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminOverviewMetrics",
            ({ request }) =>
              run(
                complete(
                  "admin.metrics.overview",
                  AdminOverviewMetricsResult,
                  infoOnly(request).pipe(
                    Effect.flatMap((info) =>
                      withSession((session) =>
                        operations.overviewMetrics(
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminActiveUsers",
            ({ request }) =>
              run(
                complete(
                  "admin.metrics.active-users",
                  AdminActiveUsersResult,
                  decodeQuery(
                    request,
                    AdminActiveUsersQuery,
                  ).pipe(
                    Effect.flatMap(({ input }) =>
                      withSession((session) =>
                        operations.activeUsers(
                          input,
                          session,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminWaitlist",
            ({ request }) =>
              run(
                complete(
                  "admin.waitlist",
                  AdminWaitlistResult,
                  decodeQuery(
                    request,
                    AdminSearchQuery,
                  ).pipe(
                    Effect.flatMap(({ input }) =>
                      withSession((session) =>
                        operations.waitlist(
                          input,
                          session,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminReservedUsernames",
            () =>
              run(
                complete(
                  "admin.reserved-usernames.list",
                  AdminReservedUsernamesResult,
                  withSession((session) =>
                    operations.reservedUsernames(session),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminReserveUsername",
            ({ request }) =>
              run(
                complete(
                  "admin.reserved-usernames.reserve",
                  AdminReservedUsernamesResult,
                  decodeBody(request, AdminReservedUsernameInput).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.reserveUsername(input, session, info),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminUnreserveUsername",
            ({ request }) =>
              run(
                complete(
                  "admin.reserved-usernames.unreserve",
                  AdminReservedUsernamesResult,
                  decodeBody(request, AdminReservedUsernameInput).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.unreserveUsername(input, session, info),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminEmailCampaigns",
            () =>
              run(
                complete(
                  "admin.email-campaigns.list",
                  AdminEmailCampaignsResult,
                  withSession((session) =>
                    operations.emailCampaigns(session),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminServerConfig",
            () =>
              run(
                complete(
                  "admin.server-config.list",
                  AdminServerConfigResult,
                  withSession((session) =>
                    operations.serverConfig(session),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminUpdateServerConfig",
            ({ request }) =>
              run(
                complete(
                  "admin.server-config.update",
                  AdminServerConfigSettingResult,
                  decodeBody(request, AdminUpdateServerConfigInput).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.updateServerConfig(input, session, info),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminEmailProviderStatus",
            ({ request }) =>
              run(
                complete(
                  "admin.email-provider-status",
                  AdminEmailProviderStatusResult,
                  decodeQuery(request, AdminEmailProviderStatusQuery).pipe(
                    Effect.flatMap(({ input }) =>
                      withSession((session) =>
                        operations.emailProviderStatus(input, session),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminTestEmailProvider",
            ({ request }) =>
              run(
                complete(
                  "admin.email-provider-test",
                  AdminEmailProviderTestResult,
                  decodeBody(request, AdminEmailProviderTestInput).pipe(
                    Effect.flatMap(({ input }) =>
                      withSession((session) =>
                        operations.testEmailProvider(input, session),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminPreviewEmailCampaign",
            ({ request }) =>
              run(
                complete(
                  "admin.email-campaigns.preview",
                  AdminEmailCampaignPreviewResult,
                  decodeBody(request, AdminEmailCampaignPreviewInput).pipe(
                    Effect.flatMap(({ input }) =>
                      withSession((session) =>
                        operations.previewEmailCampaign(input, session),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminCreateEmailCampaign",
            ({ request }) =>
              run(
                complete(
                  "admin.email-campaigns.create",
                  AdminEmailCampaignResult,
                  decodeBody(request, AdminCreateEmailCampaignInput).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.createEmailCampaign(input, session, info),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminTestEmailCampaign",
            ({ request }) =>
              run(
                complete(
                  "admin.email-campaigns.test",
                  AdminSuccess,
                  decodeBody(request, AdminEmailCampaignTestInput).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        decodePathParam(request, 2, AdminUserIdParam, {
                          status: 400,
                          error: "invalid_campaign",
                        }).pipe(
                          Effect.flatMap((campaignId) =>
                            operations.testEmailCampaign(campaignId, input, session, info),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminSendEmailCampaign",
            ({ request }) =>
              run(
                complete(
                  "admin.email-campaigns.send",
                  AdminEmailCampaignSendResult,
                  decodeBody(request, AdminEmailCampaignSendInput).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        decodePathParam(request, 2, AdminUserIdParam, {
                          status: 400,
                          error: "invalid_campaign",
                        }).pipe(
                          Effect.flatMap((campaignId) =>
                            operations.sendEmailCampaign(campaignId, input, session, info),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminPauseEmailCampaign",
            ({ request }) =>
              run(
                complete(
                  "admin.email-campaigns.pause",
                  AdminSuccess,
                  infoOnly(request).pipe(
                    Effect.flatMap((info) =>
                      withSession((session) =>
                        decodePathParam(request, 2, AdminUserIdParam, {
                          status: 400,
                          error: "invalid_campaign",
                        }).pipe(
                          Effect.flatMap((campaignId) =>
                            operations.pauseEmailCampaign(campaignId, session, info),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminSpaces",
            ({ request }) =>
              run(
                complete(
                  "admin.spaces",
                  AdminSpacesResult,
                  decodeQuery(
                    request,
                    AdminSearchQuery,
                  ).pipe(
                    Effect.flatMap(({ input }) =>
                      withSession((session) =>
                        operations.spaces(
                          input,
                          session,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminUsers",
            ({ request }) =>
              run(
                complete(
                  "admin.users",
                  AdminUsersResult,
                  decodeQuery(
                    request,
                    AdminSearchQuery,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.users(
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminUserAvatar",
            ({ request }) =>
              run(
                complete(
                  "admin.users.avatar",
                  undefined,
                  withSession((session) =>
                    decodePathParam(
                      request,
                      2,
                      AdminUserIdParam,
                      {
                        status: 400,
                        error: "invalid_user",
                        empty: true,
                      },
                    ).pipe(
                      Effect.flatMap((userId) =>
                        operations.avatar(
                          userId,
                          session,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminUserDetail",
            ({ request }) =>
              run(
                complete(
                  "admin.users.detail",
                  AdminUserDetailResult,
                  infoOnly(request).pipe(
                    Effect.flatMap((info) =>
                      withSession((session) =>
                        decodePathParam(
                          request,
                          2,
                          AdminUserIdParam,
                          {
                            status: 400,
                            error: "invalid_user",
                          },
                        ).pipe(
                          Effect.flatMap((userId) =>
                            operations.userDetail(
                              userId,
                              session,
                              info,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminInvites",
            ({ request }) =>
              run(
                complete(
                  "admin.invites",
                  AdminInvitesResult,
                  decodeQuery(
                    request,
                    AdminInvitesQuery,
                  ).pipe(
                    Effect.flatMap(({ input }) =>
                      withSession((session) =>
                        operations.invites(
                          input,
                          session,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminGenerateInvites",
            ({ request }) =>
              run(
                complete(
                  "admin.invites.generate",
                  AdminInviteCodesResult,
                  decodeBody(
                    request,
                    AdminInviteCountInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        operations.generateInvites(
                          input,
                          session,
                          info,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminGrantInvites",
            ({ request }) =>
              run(
                complete(
                  "admin.invites.grant",
                  AdminInviteCodesResult,
                  decodeBody(
                    request,
                    AdminInviteCountInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        decodePathParam(
                          request,
                          2,
                          AdminUserIdParam,
                          {
                            status: 400,
                            error: "invalid_user",
                          },
                        ).pipe(
                          Effect.flatMap((userId) =>
                            operations.grantInvites(
                              userId,
                              input,
                              session,
                              info,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminRevokeSession",
            ({ request }) =>
              run(
                complete(
                  "admin.users.sessions.revoke",
                  AdminRevokeSessionResult,
                  infoOnly(request).pipe(
                    Effect.flatMap((info) =>
                      withSession((session) =>
                        Effect.all([
                          decodePathParam(
                            request,
                            2,
                            AdminUserIdParam,
                            {
                              status: 400,
                              error: "invalid_session",
                            },
                          ),
                          decodePathParam(
                            request,
                            4,
                            AdminSessionIdParam,
                            {
                              status: 400,
                              error: "invalid_session",
                            },
                          ),
                        ]).pipe(
                          Effect.flatMap(
                            ([userId, sessionId]) =>
                              operations.revokeSession(
                                userId,
                                sessionId,
                                session,
                                info,
                              ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminUpdateUser",
            ({ request }) =>
              run(
                complete(
                  "admin.users.update",
                  AdminSuccess,
                  decodeBody(
                    request,
                    AdminUpdateUserInput,
                  ).pipe(
                    Effect.flatMap(({ input, info }) =>
                      withSession((session) =>
                        decodePathParam(
                          request,
                          2,
                          AdminUserIdParam,
                          {
                            status: 400,
                            error: "invalid_user",
                          },
                        ).pipe(
                          Effect.flatMap((userId) =>
                            operations.updateUser(
                              userId,
                              input,
                              session,
                              info,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          )
          .handleRaw(
            "adminUserBilling",
            ({ request }) => billingDetail(request, "user"),
          )
          .handleRaw(
            "adminSpaceBilling",
            ({ request }) => billingDetail(request, "space"),
          )
          .handleRaw(
            "adminUserBillingWallet",
            ({ request }) => billingWallet(request, "user"),
          )
          .handleRaw(
            "adminSpaceBillingWallet",
            ({ request }) => billingWallet(request, "space"),
          )
          .handleRaw(
            "adminUserBillingPlan",
            ({ request }) => billingPlan(request, "user"),
          )
          .handleRaw(
            "adminSpaceBillingPlan",
            ({ request }) => billingPlan(request, "space"),
          )
          .handleRaw(
            "adminUserBillingPlanEnd",
            ({ request }) => billingPlanEnd(request, "user"),
          )
          .handleRaw(
            "adminSpaceBillingPlanEnd",
            ({ request }) => billingPlanEnd(request, "space"),
          )
          .handleRaw(
            "adminUserBillingPayment",
            ({ request }) => billingPayment(request, "user"),
          )
          .handleRaw(
            "adminSpaceBillingPayment",
            ({ request }) => billingPayment(request, "space"),
          )
          .handleRaw(
            "adminUserBillingCreditPlan",
            ({ request }) => billingCreditPlan(request, "user"),
          )
          .handleRaw(
            "adminSpaceBillingCreditPlan",
            ({ request }) => billingCreditPlan(request, "space"),
          )
          .handleRaw(
            "adminFinancials",
            () =>
              run(
                complete(
                  "admin.financials",
                  AdminFinancialsResult,
                  withSession((session) =>
                    operations.financials(session),
                  ),
                ),
              ),
          )
      }),
  )

  return defineHttpRouteGroup({
    apiId: PLATFORM_API_ID,
    document: "platform",
    group: AdminApiGroup,
    handlers,
  })
}

export const AdminRouteGroup = makeAdminRouteGroup()
