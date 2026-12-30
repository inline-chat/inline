/// <reference lib="webworker" />
/**
 * The demo account's core worker: `core.worker.ts` with the wire replaced.
 * The real `CoreHost` (replica, realtime client, sync, outbox, queries)
 * talks to a `DemoWorld` in this worker through a scripted transport; the
 * world holds a seeded, lazily generated server model and answers control
 * commands on the demo's own `BroadcastChannel`.
 *
 * Configuration comes in the worker's name (see `connect-demo.ts`). Storage
 * and channel names are the demo's own (`demoNames`), never a real
 * account's. Development only: nothing in `main.tsx` reaches this file.
 */
import { addSqliteLogSink, CoreHost, eraseOpfsHostStorage, openOpfsHostStorage, type HostStorage } from "@inline/client/host"
import { createSqliteMemoryPersistenceStore } from "@inline/client/sqlite"
import type { CoreEndpoint } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { Log, LogRingBuffer } from "@inline/log"
import { serveCore } from "@inline/link"
import {
  demoNames,
  isDemoCommand,
  parseDemoConfig,
  type DemoEvent,
} from "../../../packages/client/src/testing/demo-protocol"
import { DemoWorld } from "../../../packages/client/src/testing/demo-world"
import { BUILD_ID } from "../build"
import { opfsWorldStore } from "./opfs-world-store"

const config = parseDemoConfig(self.name)
const names = demoNames(config)
const logs = new LogRingBuffer(500)
const log = new Log("Demo", { level: "info", recordSinks: [logs] })
addSqliteLogSink(logs)

const memoryStorage = (): HostStorage => ({
  store: createSqliteMemoryPersistenceStore(),
  kind: "memory",
  erase: async () => undefined,
})

/** The next turn of the event loop, at once (nested timers wait 4 ms). */
const nextTurn = () =>
  new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      port1.close()
      resolve()
    }
    port2.postMessage(null)
  })

serveCore(self, () => {
  const channel = new BroadcastChannel(names.channel)
  const post = (event: DemoEvent) => {
    try {
      channel.postMessage(event)
    } catch (error) {
      log.warn("channel.post.failed", { error })
    }
  }
  let core: CoreEndpoint | undefined
  const world = new DemoWorld({
    seed: config.seed,
    scale: config.scale,
    storage: config.storage,
    ...(config.storage === "opfs" ? { store: opfsWorldStore(names.namespace) } : {}),
    logger: log,
    // Other members type now and then, as the scale's preset says (`activity` control to change it).
    activity: "preset",
    onEvent: post,
    // Back online: the connection retries now instead of after its backoff.
    onWake: () => core?.post({ kind: "signal", signal: { kind: "wake" } }),
    // As from a socket: what the page asks meanwhile is not kept waiting by a long catch-up.
    turn: nextTurn,
  })
  const host = new CoreHost({
    buildId: BUILD_ID,
    logger: log.withScope("Core"),
    openStorage: (userId: UserID) =>
      config.storage === "opfs"
        ? openOpfsHostStorage(userId, { namespace: names.namespace })
        : memoryStorage(),
    ...(config.storage === "opfs"
      ? { eraseStorage: (userId: UserID) => eraseOpfsHostStorage(userId, { namespace: names.namespace }) }
      : {}),
    createTransport: () => world.transport,
    media: {
      // The demo's own media directory, never a real account's.
      accountKey: () => names.namespace,
      // Demo files carry no URLs: every byte comes over the simulated socket
      // (`GET_FILE_PART`). Nothing in the demo may reach the network.
      fetch: async (input) => {
        log.warn("media.fetch.refused", { url: String(input) })
        throw new TypeError("The demo core never fetches from the network")
      },
    },
  })
  const onCommand = (event: MessageEvent<unknown>) => {
    const command = event.data
    // Other contexts' events (status, results) share the channel: ignore them.
    if (!isDemoCommand(command)) return
    void world.handle(command).then(post)
  }
  channel.addEventListener("message", onCommand)
  world.emitStatus()

  core = host.openContext({ page: false })
  return {
    open: () => host.openContext(),
    close: async () => {
      channel.removeEventListener("message", onCommand)
      // The core first, so its last requests are answered; then the server.
      await host.shutdown()
      await world.dispose()
      channel.close()
    },
  }
}, { log: log.withScope("Link"), logs })
