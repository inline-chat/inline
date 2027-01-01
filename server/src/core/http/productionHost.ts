import {
  BunFileSystem,
  BunHttpServer,
  BunPath,
} from "@effect/platform-bun"
import type {
  Server,
} from "bun"
import {
  Cause,
  Data,
  Effect,
  Exit,
  Layer,
} from "effect"
import {
  HttpRouter,
} from "effect/unstable/http"
import {
  ErrorReporterLive,
} from "../errors/errorReporterLive"
import {
  ProductionProcessServicesLive,
} from "../effect/productionRuntime"
import {
  BotWebhookDeliveryProcess,
} from "../../modules/botUpdates/delivery.effect"
import { McpEventsProcess } from "../../modules/mcpEvents/worker.effect"
import { CloudSearchProcess } from "../../modules/search/cloudWorker.effect"
import { ChatAccessVerifierProcess } from "../../modules/authorization/chatAccessVerifier.effect"
import {
  BlockContentImageProcess,
} from "../../modules/message/blockContentImageWorker.effect"
import {
  NativeUploadProcess,
} from "../../modules/uploads/worker.effect"
import { GridProviderEffectsProcess } from "../../modules/grid/providerEffects.effect"
import { DatabaseHealthMonitorProcess } from "../../modules/monitoring/databaseHealthMonitor.effect"
import { UserSettingsCleanupProcess } from "../../modules/cache/userSettings.effect"
import {
  markServerShuttingDown,
  type ShutdownSignal,
} from "../../lifecycle/shutdownState"
import { applicationBackgroundWork } from "../../lifecycle/backgroundWork"
import { botUpdateWaiters } from "../../db/models/botUpdateWaiters"
import { botChatSettingsBroker } from "../../modules/botChatSettings/broker"
import { botFilesystemBroker } from "../../modules/botFilesystem/broker"
import { waitForPostCommitHooks } from "../../db/commitHooks"
import { internalMessaging } from "../../modules/internalMessaging/service"
import { outboundPublications } from "../../modules/internalMessaging/outbound"
import { connectionDirectory } from "../../modules/internalMessaging/directory"
import { connectedUserRepair } from "../../modules/internalMessaging/repair"
import { recentRealtimeRepair } from "../../modules/internalMessaging/recentRepair"
import { liveRealtimeDelivery } from "../../modules/internalMessaging/liveDelivery"
import { subscribeBotPresenceHints } from "../../modules/botPresence/cluster"
import { subscribeGridCredentialHints } from "../../functions/grid"
import { subscribeGridChangeHints } from "../../modules/grid/realtime"
import { subscribePrivateBotRequests } from "../../modules/internalMessaging/privateBot"
import { subscribeClusterCaches } from "../../modules/cache/cluster"
import { subscribeTransientRealtime } from "../../modules/internalMessaging/transient"
import { connectionManager } from "../../ws/connections"
import { sessionAuthority } from "../../modules/auth/sessionAuthority"
import {
  makeRuntimeBridge,
} from "../effect/runtimeBridge"
import type {
  HttpApplicationLayer,
} from "./application"
import {
  makeCoreHttpRequestHandler,
} from "./bunRequestHandler"
import {
  installCoreShutdownHandlers,
  type CoreShutdownSignal,
} from "./shutdownSignals"
import type {
  TrustedClientIpHeader,
} from "./middleware"
import type { IngressPolicy } from "./ingress"
import {
  DEFAULT_CORE_GRACEFUL_SHUTDOWN_MILLIS,
} from "./shutdownTimeout"
import {
  makeCoreRealtimeTransport,
} from "./realtimeHost"
import {
  makeInlineProtocolRealtimeTransport,
  makeInlineProtocolRuntime,
  type InlineProtocolRealtimeTransport,
} from "./realtimeV3Host"
import {
  loadInlineProtocolConfiguration,
  type InlineProtocolConfiguration,
} from "../../modules/inlineProtocol/config"

import { makeCombinedWebsocket, type CoreWebSocketData } from "./combinedWebsocket"
import { MAX_HTTP_UPLOAD_BYTES } from "../../modules/files/limits"
import { httpRequestBodyCaps, isLegacyFileUploadRequest, limitHttpRequestBody } from "./requestBodyLimit"
import { startAgentRuntimeSweeper, stopAgentRuntimeSweeper } from "@in/server/modules/agents/runtime"
import { startBotOnlineSweeper, stopBotOnlineSweeper } from "@in/server/modules/bots/online"
import { startBillingSweeper, stopBillingSweeper } from "@in/server/modules/billing/sweeper"
import { startAutoDeleteSweeper, stopAutoDeleteSweeper } from "@in/server/modules/autoDelete/sweeper"
import { startQuietBadgeSweeper, stopQuietBadgeSweeper } from "@in/server/modules/notifications/quietBadge"
import { startDataTaskWorker, stopDataTaskWorker } from "@in/server/modules/dataTasks/worker"
import { SessionsModel } from "@in/server/db/models/sessions"
import { Log } from "@in/server/utils/log"
export type { CoreWebSocketData } from "./combinedWebsocket"

export interface CoreHttpDrain {
  readonly begin: () => void
  readonly enter: () => () => void
  readonly isDraining: () => boolean
  readonly wait: () => Promise<void>
}

export const makeCoreHttpDrain =
  (): CoreHttpDrain => {
    let draining = false
    let active = 0
    let resolveDrained:
      | (() => void)
      | undefined
    let drained:
      | Promise<void>
      | undefined

    const complete = (): void => {
      active -= 1
      if (
        draining &&
        active === 0
      ) {
        resolveDrained?.()
        resolveDrained = undefined
      }
    }

    return {
      begin: () => {
        draining = true
        if (active === 0) {
          resolveDrained?.()
          resolveDrained = undefined
        }
      },
      enter: () => {
        active += 1
        let completed = false
        return () => {
          if (completed) {
            return
          }
          completed = true
          complete()
        }
      },
      isDraining: () => draining,
      wait: () => {
        if (active === 0) {
          return Promise.resolve()
        }
        drained ??=
          new Promise<void>((resolve) => {
            resolveDrained = resolve
          })
        return drained
      },
    }
  }

export class CoreProductionStartupError extends
  Data.TaggedError(
    "CoreProductionStartupError",
  )<{
    readonly cause: Cause.Cause<unknown>
  }> {
  override readonly message =
    "The Effect production server failed to start."
}

export class CoreProductionShutdownError extends
  Data.TaggedError(
    "CoreProductionShutdownError",
  )<{
    readonly cause: unknown
  }> {
  override readonly message =
    "The Effect production server failed to shut down cleanly."
}

export const coreProductionStartupErrorDetails = (
  error: unknown,
): string | undefined => {
  if (
    !(
      error instanceof CoreProductionStartupError ||
      (
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        error._tag ===
          "CoreProductionStartupError" &&
        "cause" in error
      )
    )
  ) {
    return undefined
  }

  try {
    return Cause.pretty(
      error.cause as Cause.Cause<unknown>,
    )
  } catch {
    return undefined
  }
}

export interface StartCoreProductionServerOptions<
  ApplicationError,
  ApplicationRequirements,
> {
  readonly application: HttpApplicationLayer<
    ApplicationError,
    ApplicationRequirements
  >
  readonly ingressPolicy?: IngressPolicy | undefined
  readonly bindRealtimeServer?:
    | ((
      server: Server<
        CoreWebSocketData
      >,
    ) => void | Promise<void>)
    | undefined
  readonly clientIpHeader?:
    | TrustedClientIpHeader
    | undefined
  readonly gracefulShutdownMillis?:
    | number
    | undefined
  readonly hostname?: string | undefined
  readonly inlineProtocolConfiguration?:
    | InlineProtocolConfiguration
    | undefined
  readonly installSignalHandlers?:
    | boolean
    | undefined
  readonly markShuttingDown?:
    | ((
      signal: ShutdownSignal,
    ) => void)
    | undefined
  readonly port?: number | undefined
  /**
   * Answers every request still waiting on a locally connected bot. Draining
   * sockets refuse the bot's reply, so the waiters can only time out.
   */
  readonly releasePendingBotRequests?:
    | (() => void)
    | undefined
  readonly startBackgroundProcesses?:
    | boolean
    | undefined
  readonly startClusterServices?: boolean | undefined
}

export interface CoreProductionServerHandle {
  readonly hostname: string
  readonly port: number
  readonly server: Server<
    CoreWebSocketData
  >
  readonly shutdown: (
    signal?: CoreShutdownSignal,
  ) => Promise<void>
}

const bindCurrentRealtimeServer = async (
  server: Server<
    CoreWebSocketData
  >,
): Promise<void> => {
  const { connectionManager } =
    await import("../../ws/connections")

  // TODO(effect-cutover): inject the publish capability into the realtime
  // registry and remove this final singleton binding compatibility edge.
  connectionManager.setServer(server)
}

const releaseCurrentPendingBotRequests = (): void => {
  botChatSettingsBroker.shutdown()
  botFilesystemBroker.shutdown()
}

const releaseBotRequestsSafely = (
  release: () => void,
): void => {
  try {
    release()
  } catch (error) {
    Log.shared.error("Failed to release pending bot requests during shutdown", { error })
  }
}

const startupCause = (
  cause: unknown,
): Cause.Cause<unknown> =>
  cause instanceof CoreProductionStartupError
    ? cause.cause
    : Cause.die(cause)

export const shutdownWithDeadline = async (
  operation: (
    signal: AbortSignal,
  ) => Promise<void>,
  timeoutMillis: number,
  onTimeout: () => void,
  currentStage: () => string,
): Promise<void> => {
  const controller = new AbortController()
  let timeout:
    | ReturnType<typeof setTimeout>
    | undefined

  try {
    await Promise.race([
      operation(controller.signal),
      new Promise<never>(
        (_resolve, reject) => {
          timeout = setTimeout(() => {
            controller.abort()
            onTimeout()
            reject(
              new Error(
                `Effect production shutdown exceeded ${timeoutMillis}ms during ${currentStage()}.`,
              ),
            )
          }, timeoutMillis)
        },
      ),
    ])
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout)
    }
  }
}

const NETWORK_DRAIN_POLL_MILLIS = 5

export const isBotLongPollRequest = (request: Request): boolean => {
  if (request.method !== "GET") return false
  const path = new URL(request.url).pathname
  return path === "/bot/getUpdates" || /^\/bot[^/]+\/getUpdates$/.test(path)
}

export interface CoreHttpNetworkDrainServer {
  readonly pendingRequests: number
}

const waitForAbortOrTimeout = (
  signal: AbortSignal,
  timeoutMillis: number,
): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timeout = setTimeout(complete, timeoutMillis)
    const abort = () => complete()
    function complete(): void {
      clearTimeout(timeout)
      signal.removeEventListener("abort", abort)
      resolve()
    }
    signal.addEventListener("abort", abort, { once: true })
  })

/**
 * Bun's `pendingRequests` can remain nonzero briefly after the request
 * handler/fiber has completed while the final response is still flushing to
 * the client. Keep that final flush inside the existing shutdown deadline.
 */
export const waitForCoreHttpNetworkDrain = async (
  server: CoreHttpNetworkDrainServer,
  signal: AbortSignal,
): Promise<void> => {
  while (!signal.aborted && server.pendingRequests > 0) {
    await waitForAbortOrTimeout(
      signal,
      NETWORK_DRAIN_POLL_MILLIS,
    )
  }
}

/**
 * Starts the complete replacement server on one Bun listener and one built
 * Effect Layer context.
 *
 * HTTP, raw protobuf realtime, workers, and their scoped finalizers all share
 * the runtime bridge. The production entry delegates listener and process
 * ownership here.
 */
export const startCoreProductionServer = async <
  ApplicationError,
  ApplicationRequirements,
>({
  application,
  bindRealtimeServer =
    bindCurrentRealtimeServer,
  clientIpHeader,
  ingressPolicy,
  gracefulShutdownMillis =
    DEFAULT_CORE_GRACEFUL_SHUTDOWN_MILLIS,
  hostname = "0.0.0.0",
  inlineProtocolConfiguration:
    providedInlineProtocolConfiguration,
  installSignalHandlers = false,
  markShuttingDown =
    markServerShuttingDown,
  port = 0,
  releasePendingBotRequests =
    releaseCurrentPendingBotRequests,
  startBackgroundProcesses = false,
  startClusterServices = false,
}: StartCoreProductionServerOptions<
  ApplicationError,
  ApplicationRequirements
>): Promise<CoreProductionServerHandle> => {
  const platform = Layer.mergeAll(
    BunHttpServer.layerHttpServices,
    BunFileSystem.layer,
    BunPath.layer,
  )
  const httpApplication =
    application.pipe(
      Layer.provideMerge(HttpRouter.layer),
    )
  const runtimeLayer = Layer.mergeAll(
    httpApplication,
    ProductionProcessServicesLive,
    platform,
  ).pipe(
    Layer.provideMerge(ErrorReporterLive),
  )
  // Effect beta currently retains the request-context service supplied by the
  // global middleware in the Layer requirement channel. The served request
  // tests prove the middleware supplies it at runtime.
  const runnableRuntimeLayer =
    runtimeLayer as Layer.Layer<
      Layer.Success<typeof runtimeLayer>,
      Layer.Error<typeof runtimeLayer>
    >
  const bridge = makeRuntimeBridge(
    runnableRuntimeLayer,
  )
  let runtimeDisposePromise: Promise<void> | undefined
  const disposeRuntime = (): Promise<void> =>
    runtimeDisposePromise ??= bridge.dispose()
  const contextExit =
    await bridge.runPromiseExit(
      Effect.context<
        Layer.Success<
          typeof runnableRuntimeLayer
        >
      >(),
    )

  if (Exit.isFailure(contextExit)) {
    await disposeRuntime()
    throw new CoreProductionStartupError({
      cause: contextExit.cause,
    })
  }

  const context = contextExit.value
  let producerStopPromise: Promise<void> | undefined
  const producerStopFailures: unknown[] = []
  const stopBackgroundProducers = (): Promise<void> => producerStopPromise ??= (async () => {
    if (!startBackgroundProcesses) return
    await Promise.all([
      stopAgentRuntimeSweeper(),
      stopBotOnlineSweeper(),
      stopBillingSweeper(),
      stopAutoDeleteSweeper(),
      stopQuietBadgeSweeper(),
      stopDataTaskWorker(),
    ])
    // Stop all producers before any application/hint drain. Disposing the
    // runtime first would also close the database those drains still require.
    const result = await bridge.runPromiseExit(Effect.all([
      BotWebhookDeliveryProcess.use((process) => process.stop).pipe(Effect.exit),
      McpEventsProcess.use((process) => process.stop).pipe(Effect.exit),
      CloudSearchProcess.use((process) => process.stop).pipe(Effect.exit),
      ChatAccessVerifierProcess.use((process) => process.stop).pipe(Effect.exit),
      BlockContentImageProcess.use((process) => process.stop).pipe(Effect.exit),
      NativeUploadProcess.use((process) => process.stop).pipe(Effect.exit),
      GridProviderEffectsProcess.use((process) => process.stop).pipe(Effect.exit),
      DatabaseHealthMonitorProcess.use((process) => process.stop).pipe(Effect.exit),
      UserSettingsCleanupProcess.use((process) => process.stop).pipe(Effect.exit),
    ], { concurrency: 8 }))
    if (Exit.isFailure(result)) producerStopFailures.push(result.cause)
    else for (const stopped of result.value) {
      if (Exit.isFailure(stopped)) producerStopFailures.push(stopped.cause)
    }
  })()
  const httpHandler =
    makeCoreHttpRequestHandler(context)
  const realtime =
    makeCoreRealtimeTransport(
      context,
      { clientIpHeader },
    )
  const httpDrain =
    makeCoreHttpDrain()

  let server:
    | Server<CoreWebSocketData>
    | undefined
  let realtimeV3:
    | InlineProtocolRealtimeTransport
    | undefined
  let unsubscribeRevocations = (): void => {}
  let unsubscribeDurable = (): void => {}
  let unsubscribeBotPresence = async (): Promise<void> => {}
  let unsubscribeGridCredentials = (): void => {}
  let unsubscribeGridChanges = (): void => {}
  let unsubscribePrivateBot = (): void => {}
  let unsubscribeCaches = (): void => {}
  let unsubscribeDirectoryReady = (): void => {}
  let unsubscribeRepairContinuity = (): void => {}
  let unsubscribeTransient = (): void => {}
  let sessionAuthorityStarted = false
  let admitting = false

  try {
    outboundPublications.start()
    const inlineProtocolConfiguration =
      providedInlineProtocolConfiguration ??
        loadInlineProtocolConfiguration()
    realtimeV3 = inlineProtocolConfiguration.enabled
      ? makeInlineProtocolRealtimeTransport(
        makeInlineProtocolRuntime(
          inlineProtocolConfiguration,
        ),
        { clientIpHeader },
      )
      : undefined
    const websocket = makeCombinedWebsocket(realtime.websocket, realtimeV3?.websocket)
    server = Bun.serve<
      CoreWebSocketData
    >({
      hostname,
      port,
      // The upload parser separately caps file/thumbnail/total bytes and keeps
      // path-backed multipart files. Other routes are capped by path and sign-in.
      maxRequestBodySize: MAX_HTTP_UPLOAD_BYTES,
      fetch: (request, bunServer) => {
        const ingressRejection = ingressPolicy?.(request)
        if (ingressRejection) return ingressRejection
        // Admission waits for local recovery and authority ownership, not for
        // broker availability. Readiness must obey that same startup gate.
        if (!admitting || httpDrain.isDraining()) {
          return new Response(
            httpDrain.isDraining() ? "Server shutting down." : "Server starting.",
            { status: 503 },
          )
        }
        const inlineProtocolVerification =
          realtimeV3?.handleVerification(
            request,
          )
        if (inlineProtocolVerification !== undefined) {
          return inlineProtocolVerification
        }
        if (
          realtimeV3?.tryUpgrade(
            request,
            bunServer as never,
          )
        ) {
          return undefined
        }
        const unsupportedV3 =
          realtimeV3
            ?.rejectUnsupportedUpgrade(
              request,
            )
        if (unsupportedV3 !== undefined) {
          return unsupportedV3
        }
        const realtimeUpgrade = realtime.tryUpgrade(request, bunServer as never)
        if (realtimeUpgrade instanceof Response) return realtimeUpgrade
        if (realtimeUpgrade) return undefined

        if (isBotLongPollRequest(request)) bunServer.timeout(request, 65)
        const upload = isLegacyFileUploadRequest(request)
        if (upload) bunServer.timeout(request, 65)
        const bounded = upload ? undefined : limitHttpRequestBody(request, ...httpRequestBodyCaps(request))
        if (bounded instanceof Response) return bounded

        const completeRequest =
          httpDrain.enter()
        const response = httpHandler(
          bounded?.request ?? request,
          bunServer.requestIP(request)
            ?.address,
          completeRequest,
        ).catch((cause) => {
          completeRequest()
          throw cause
        })
        return bounded ? Promise.race([response, bounded.limitReached]) : response
      },
      websocket,
    })

    await bindRealtimeServer(server)
    if (
      server.hostname === undefined ||
      server.port === undefined
    ) {
      throw new Error(
        "The Effect production listener did not bind a TCP address.",
      )
    }
    // The broker is an at-most-once hint. Local session authority starts as
    // soon as the listener is bound so invalidation races and missed broker
    // events remain bounded even while Redis is reconnecting.
    sessionAuthority.start({
      connectedSessions: () =>
        connectionManager.getAuthenticatedSessionIdentities(),
      closeSession: ({ userId, sessionId }, reason) => {
        connectionManager.closeConnectionForSession(
          userId,
          sessionId,
          { authenticationInvalidated: reason === "revoked" },
        )
      },
    })
    sessionAuthorityStarted = true

    if (startClusterServices) {
      connectionDirectory.resume()
      unsubscribeDurable = internalMessaging.on("DurableUpdatesAvailable", ({ event }) =>
        recentRealtimeRepair.observeBucket(event))
      liveRealtimeDelivery.start()
      unsubscribeRevocations = internalMessaging.on("SessionRevoked", ({ event }) => {
        sessionAuthority.invalidate({
          userId: event.userId,
          sessionId: event.sessionId,
        })
        connectionManager.closeConnectionForSession(event.userId, event.sessionId, { authenticationInvalidated: true })
      })
      unsubscribeBotPresence = subscribeBotPresenceHints()
      unsubscribeGridCredentials = subscribeGridCredentialHints()
      unsubscribeGridChanges = subscribeGridChangeHints()
      unsubscribePrivateBot = subscribePrivateBotRequests()
      unsubscribeTransient = subscribeTransientRealtime()
      unsubscribeCaches = subscribeClusterCaches()
      unsubscribeDirectoryReady = internalMessaging.onReady(() => {
        void connectionDirectory.recoverFromBrokerRestart()
      })
      unsubscribeRepairContinuity = internalMessaging.onContinuityLost(() => {
        // Pub/Sub is only a wake-up path. Promptly rescan local users after a
        // gap; the durable repair loop owns the source of truth and does not
        // make a healthy listener unavailable merely because Redis restarted.
        connectedUserRepair.observeConnectedUsers()
      })
      await connectedUserRepair.start()
      await internalMessaging.start()
      recentRealtimeRepair.start()
    }

    if (startBackgroundProcesses) {
      // Preserve the pre-Effect production contract: the listener and
      // realtime registry bind before any worker launches its first poll.
      const processStartExit =
        await bridge.runPromiseExit(
          Effect.all(
            [
              BotWebhookDeliveryProcess.use(
                (process) => process.start,
              ),
              McpEventsProcess.use((process) => process.start),
              ChatAccessVerifierProcess.use((process) => process.start),
              CloudSearchProcess.use((process) => process.start),
              BlockContentImageProcess.use(
                (process) => process.start,
              ),
              NativeUploadProcess.use(
                (process) => process.start,
              ),
              GridProviderEffectsProcess.use(
                (process) => process.start,
              ),
              DatabaseHealthMonitorProcess.use(
                (process) => process.start,
              ),
              UserSettingsCleanupProcess.use(
                (process) => process.start,
              ),
            ],
            { concurrency: 1 },
          ),
        )
      if (Exit.isFailure(processStartExit)) {
        throw new CoreProductionStartupError({
          cause: processStartExit.cause,
        })
      }
      // Agent runtimes that stop heartbeating go offline even when no bot
      // reaches this process after a restart.
      startAgentRuntimeSweeper()
      // Bots seen only over HTTP go offline once their activity lapses.
      startBotOnlineSweeper()
      // Billing periods lapse by time, so they need a sweep as well as webhooks.
      startBillingSweeper()
      // Chats with an auto-delete period lose history past it by time alone.
      startAutoDeleteSweeper()
      // Quiet hours start and end by time alone; the phone's badge follows.
      startQuietBadgeSweeper()
      // Pending data tasks (server/docs/data-tasks.md) apply on their own, like migrations.
      startDataTaskWorker()
      // Push tokens registered before fingerprints existed get one live owner each. Idempotent.
      applicationBackgroundWork.track(
        SessionsModel.backfillPushTokenFingerprints().catch((error: unknown) => {
          Log.shared.error("Push token fingerprint backfill failed", { error })
        }),
      )
    }
    admitting = true
  } catch (cause) {
    const botPresenceStopped = unsubscribeBotPresence()
    await stopBackgroundProducers()
    if (startClusterServices) await internalMessaging.stopIncoming()
    await botPresenceStopped
    unsubscribeDurable()
    unsubscribeRevocations()
    unsubscribeGridCredentials()
    unsubscribeGridChanges()
    unsubscribePrivateBot()
    unsubscribeCaches()
    unsubscribeDirectoryReady()
    unsubscribeRepairContinuity()
    unsubscribeTransient()
    if (sessionAuthorityStarted) {
      await sessionAuthority.stop()
    }
    await realtimeV3?.shutdown()
    await realtime.shutdown()
    await connectionManager.shutdown()
    await applicationBackgroundWork.waitForIdle()
    await waitForPostCommitHooks()
    await outboundPublications.stop()
    await liveRealtimeDelivery.stop()
    await recentRealtimeRepair.stop()
    if (startClusterServices) {
      await connectedUserRepair.stop()
      await connectionDirectory.shutdown()
      await internalMessaging.close()
    }
    // Bun stops the listener synchronously, but its bookkeeping Promise may
    // remain pending after WebSocket callbacks. Startup rollback must still
    // release the Effect runtime and surface the original failure.
    if (server) {
      void Promise.resolve(server.stop(true)).catch(() => {})
      server.unref()
    }
    await disposeRuntime()
    throw new CoreProductionStartupError({
      cause: startupCause(cause),
    })
  }

  let shutdownPromise:
    | Promise<void>
    | undefined
  let removeSignalHandlers = (): void => {}
  const shutdown = (
    signal: CoreShutdownSignal = "manual",
  ): Promise<void> => {
    if (shutdownPromise !== undefined) {
      return shutdownPromise
    }

    removeSignalHandlers()
    markShuttingDown(signal)
    admitting = false
    httpDrain.begin()
    realtime.beginDrain()
    realtimeV3?.beginDrain()
    // Empty Bot polls should not hold a one-Machine deployment drain open.
    botUpdateWaiters.wakeAll()
    // A local bot's answer arrives as a realtime frame, which draining sockets
    // now refuse. Answer the waiting RPCs with "try again" while their callers'
    // sockets are still open instead of holding the realtime drain for the
    // brokers' 10s timeout.
    releaseBotRequestsSafely(releasePendingBotRequests)
    // Bun stops accepting new connections synchronously. Its graceful-stop
    // Promise is deliberately not awaited because async WebSocket close
    // callbacks can keep that bookkeeping Promise pending on Bun 1.3.1.
    void Promise.resolve(
      server.stop(false),
    ).catch(() => {
      process.exitCode = 1
    })
    let shutdownStage =
      "listener drain"
    shutdownPromise =
      shutdownWithDeadline(
        async (signal) => {
          shutdownStage =
            "in-flight HTTP drain"
          await httpDrain.wait()
          shutdownStage =
            "HTTP network response flush"
          await waitForCoreHttpNetworkDrain(
            server,
            signal,
          )
          // A deadline forces the listener closed but cannot cancel arbitrary
          // DB/provider promises. Manual callers observe the timeout while
          // this owner continues joining work before disposing dependencies.
          shutdownStage =
            "active connection closure"
          // Requests admitted just before the drain may have registered with
          // a broker after the first release.
          releaseBotRequestsSafely(releasePendingBotRequests)
          const authorityStopped = sessionAuthority.stop()
          await realtimeV3?.shutdown()
          await realtime.shutdown()
          unsubscribeDirectoryReady()
          unsubscribeRepairContinuity()
          const incomingStopped = startClusterServices ? internalMessaging.stopIncoming() : Promise.resolve()
          const repairStopped = startClusterServices ? connectedUserRepair.stop() : Promise.resolve()
          const recentRepairStopped = recentRealtimeRepair.stop()
          const botPresenceStopped = unsubscribeBotPresence()
          shutdownStage = "background producer stop"
          await stopBackgroundProducers()
          await Promise.all([authorityStopped, incomingStopped, repairStopped, recentRepairStopped, botPresenceStopped])
          // V3 admission deliberately starts membership and client-type reads
          // outside its protocol callback. Bun may deliver a socket's close
          // callback after the transport has finished draining, so close the
          // shared registry and await those reads before its runtime can go
          // away.
          shutdownStage = "connection background work drain"
          await connectionManager.shutdown()
          // Detached application work may still hold database resources or
          // commit user updates. Keep the broker available until it settles.
          shutdownStage = "application background work drain"
          await applicationBackgroundWork.waitForIdle()
          // Transactions have drained; finish their best-effort publications
          // while the broker is still available. The host deadline bounds this.
          shutdownStage = "post-commit notification drain"
          await waitForPostCommitHooks()
          shutdownStage = "outbound publication drain"
          await outboundPublications.stop()
          await liveRealtimeDelivery.stop()
          if (startClusterServices) await connectionDirectory.shutdown()
          unsubscribeDurable()
          unsubscribeRevocations()
          unsubscribeGridCredentials()
          unsubscribeGridChanges()
          unsubscribePrivateBot()
          unsubscribeCaches()
          unsubscribeDirectoryReady()
          unsubscribeRepairContinuity()
          unsubscribeTransient()
          if (startClusterServices) {
            await internalMessaging.close()
          }
          // TODO(effect-cutover): retry Bun's graceful stop(false) once its
          // Promise no longer retains a server after any async WebSocket close
          // callback. On Bun 1.3.1 even stop(true) can leave its Promise
          // pending after such a close although it synchronously stops the
          // listener. Unref the stopped listener and do not let that Bun
          // bookkeeping Promise deadlock the owned Effect finalizers.
          server.unref()
          void Promise.resolve(
            server.stop(true),
          ).catch(() => {
            process.exitCode = 1
          })
          shutdownStage =
            "Effect runtime disposal"
          await disposeRuntime()
          if (producerStopFailures.length > 0) {
            throw new AggregateError(producerStopFailures, "Background producers failed to stop cleanly")
          }
        },
        gracefulShutdownMillis,
        () => {
          markShuttingDown("timeout")
          sessionAuthority.stop()
          try {
            void Promise.resolve(server.stop(true)).catch(() => {
              process.exitCode = 1
            })
          } catch {
            process.exitCode = 1
          }
          server.unref()
          // Do not dispose the runtime concurrently with the still-running
          // teardown. Signal handlers force process exit on this failure;
          // manual shutdown retains dependencies until the join completes.
          if (signal !== "manual") {
            process.exitCode = 1
          }
        },
        () => shutdownStage,
      ).catch((cause) => {
        throw new CoreProductionShutdownError({
          cause,
        })
      })

    return shutdownPromise
  }

  if (installSignalHandlers) {
    removeSignalHandlers =
      installCoreShutdownHandlers(
        shutdown,
        { exitProcess: true },
      )
  }

  return {
    hostname: server.hostname!,
    port: server.port!,
    server,
    shutdown,
  }
}
