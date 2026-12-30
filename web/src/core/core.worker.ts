/// <reference lib="webworker" />
/**
 * The account core's dedicated worker. It owns the replica (SQLite on OPFS)
 * and the connection; UI contexts reach it through `@inline/link`.
 */
import { addSqliteLogSink, CoreHost, eraseOpfsHostStorage, openOpfsHostStorage } from "@inline/client/host"
import { getServerUrl } from "@inline/config"
import { serveCore } from "@inline/link"
import { Log, LogRingBuffer } from "@inline/log"
import { BUILD_ID } from "./build"

/** Separates replicas of one account ID that belong to different servers. */
const storageNamespace = () => {
  try {
    return new URL(getServerUrl()).host
  } catch {
    return "default"
  }
}

// The page asks for these lines when somebody copies the diagnostics.
const logs = new LogRingBuffer(500)
addSqliteLogSink(logs)

serveCore(self, () => {
  const namespace = storageNamespace()
  const host = new CoreHost({
    buildId: BUILD_ID,
    logger: new Log("Core.Host", { recordSinks: [logs] }),
    openStorage: (userId) => openOpfsHostStorage(userId, { namespace }),
    eraseStorage: (userId) => eraseOpfsHostStorage(userId, { namespace }),
  })
  return {
    open: () => host.openContext(),
    close: () => host.shutdown(),
  }
}, { log: new Log("Link", { recordSinks: [logs] }), logs })
