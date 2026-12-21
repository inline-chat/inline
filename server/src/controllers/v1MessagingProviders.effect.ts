import { Effect } from "effect"
import { HttpServerRequest } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { makePlatformApiBase, PLATFORM_API_ID } from "../core/http/openApi"
import { defineHttpRouteGroup } from "../core/http/routeGroup"
import { SessionAuthentication } from "./plugins.effect"
import {
  V1MessagingProvidersApiGroup,
  type V1MessagingProvidersOperation,
} from "./v1MessagingProvidersContracts.effect"
import { executeV1MessagingProviders } from "./v1MessagingProvidersExecution.effect"
import { V1MessagingOperations } from "./v1MessagingOperations.effect"
import { V1ProviderOperations } from "./v1ProviderOperations.effect"
import { V1UploadOperations } from "./v1UploadOperations.effect"

export const makeV1MessagingProvidersRouteGroup = () => {
  const api = makePlatformApiBase("https://api.inline.chat").add(V1MessagingProvidersApiGroup)
  const handlers = HttpApiBuilder.group(api, "v1MessagingProviders", (groupHandlers) =>
    Effect.gen(function* () {
      const services = yield* Effect.context<
        V1MessagingOperations | V1ProviderOperations | V1UploadOperations | SessionAuthentication
      >()
      const execute = (
        operation: V1MessagingProvidersOperation,
        request: HttpServerRequest.HttpServerRequest,
      ) => Effect.provide(executeV1MessagingProviders(operation, request), services)

      return groupHandlers
        .handleRaw("getAddReaction", ({ request }) => execute("addReaction", request))
        .handleRaw("postAddReaction", ({ request }) => execute("addReaction", request))
        .handleRaw("getCreateLinearIssue", ({ request }) => execute("createLinearIssue", request))
        .handleRaw("postCreateLinearIssue", ({ request }) => execute("createLinearIssue", request))
        .handleRaw("getCreateNotionTask", ({ request }) => execute("createNotionTask", request))
        .handleRaw("postCreateNotionTask", ({ request }) => execute("createNotionTask", request))
        .handleRaw("getCreatePrivateChat", ({ request }) => execute("createPrivateChat", request))
        .handleRaw("postCreatePrivateChat", ({ request }) => execute("createPrivateChat", request))
        .handleRaw("getCreateThread", ({ request }) => execute("createThread", request))
        .handleRaw("postCreateThread", ({ request }) => execute("createThread", request))
        .handleRaw("getDeleteAttachment", ({ request }) => execute("deleteAttachment", request))
        .handleRaw("postDeleteAttachment", ({ request }) => execute("deleteAttachment", request))
        .handleRaw("getDeleteMessage", ({ request }) => execute("deleteMessage", request))
        .handleRaw("postDeleteMessage", ({ request }) => execute("deleteMessage", request))
        .handleRaw("getGetChatHistory", ({ request }) => execute("getChatHistory", request))
        .handleRaw("postGetChatHistory", ({ request }) => execute("getChatHistory", request))
        .handleRaw("getGetDialogs", ({ request }) => execute("getDialogs", request))
        .handleRaw("postGetDialogs", ({ request }) => execute("getDialogs", request))
        .handleRaw("getGetIntegrations", ({ request }) => execute("getIntegrations", request))
        .handleRaw("postGetIntegrations", ({ request }) => execute("getIntegrations", request))
        .handleRaw("getGetLinearTeams", ({ request }) => execute("getLinearTeams", request))
        .handleRaw("postGetLinearTeams", ({ request }) => execute("getLinearTeams", request))
        .handleRaw("getGetNotionDatabases", ({ request }) => execute("getNotionDatabases", request))
        .handleRaw("postGetNotionDatabases", ({ request }) => execute("getNotionDatabases", request))
        .handleRaw("getGetPrivateChats", ({ request }) => execute("getPrivateChats", request))
        .handleRaw("postGetPrivateChats", ({ request }) => execute("getPrivateChats", request))
        .handleRaw("getReadMessages", ({ request }) => execute("readMessages", request))
        .handleRaw("postReadMessages", ({ request }) => execute("readMessages", request))
        .handleRaw("getSaveLinearTeamId", ({ request }) => execute("saveLinearTeamId", request))
        .handleRaw("postSaveLinearTeamId", ({ request }) => execute("saveLinearTeamId", request))
        .handleRaw("getSaveNotionDatabaseId", ({ request }) => execute("saveNotionDatabaseId", request))
        .handleRaw("postSaveNotionDatabaseId", ({ request }) => execute("saveNotionDatabaseId", request))
        .handleRaw("getSendComposeAction", ({ request }) => execute("sendComposeAction", request))
        .handleRaw("postSendComposeAction", ({ request }) => execute("sendComposeAction", request))
        .handleRaw("getSendMessage", ({ request }) => execute("sendMessage", request))
        .handleRaw("postSendMessage", ({ request }) => execute("sendMessage", request))
        .handleRaw("getSendMessage20250509", ({ request }) => execute("sendMessage20250509", request))
        .handleRaw("postSendMessage20250509", ({ request }) => execute("sendMessage20250509", request))
        .handleRaw("getUpdateDialog", ({ request }) => execute("updateDialog", request))
        .handleRaw("postUpdateDialog", ({ request }) => execute("updateDialog", request))
        .handleRaw("postUploadFile", ({ request }) => execute("uploadFile", request))
    }),
  )

  return defineHttpRouteGroup({
    apiId: PLATFORM_API_ID,
    document: "platform",
    group: V1MessagingProvidersApiGroup,
    handlers,
  })
}

export const V1MessagingProvidersRouteGroup = makeV1MessagingProvidersRouteGroup()

