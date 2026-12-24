import { connect, type Socket } from "node:net"
import { expect, test } from "bun:test"
import postgres from "postgres"
import { setupTestLifecycle } from "../__tests__/database"

// postgres.js is patched (patches/postgres@3.4.7.patch) for a connection the
// database closes: without it, bytes meant for the closed socket stay queued,
// and the next connection never sends its startup message.

setupTestLifecycle()

async function withClient(run: (client: postgres.Sql, socket: () => Socket) => Promise<void>) {
  const url = new URL(process.env["DATABASE_URL"]!)
  let current: Socket | undefined
  const options = {
    max: 1,
    ssl: false,
    fetch_types: false,
    connect_timeout: 2,
    socket: () => new Promise<Socket>((resolve, reject) => {
      const socket = connect(Number(url.port || 5432), url.hostname, () => resolve(socket))
      socket.once("error", reject)
      current = socket
    }),
  }
  const client = postgres(url.toString(), options as postgres.Options<{}>)
  try {
    await run(client, () => current!)
  } finally {
    await client.end({ timeout: 1 })
  }
}

const closed = (socket: Socket) => new Promise<void>((resolve) => socket.once("close", () => resolve()))
const outcome = (query: Promise<unknown>) => query.then(() => "answered", (error: { code?: string }) => error.code)

test("a statement still waiting to be sent when the connection closes does not block the next one", async () => {
  await withClient(async (client, socket) => {
    await client`select 1`
    const waiting = outcome(client`select 2`.execute())
    socket().destroy()
    expect(await waiting).toBe("CONNECTION_CLOSED")
    expect(await outcome(client`select 3`)).toBe("answered")
  })
}, 10_000)

test("a transaction that lost its connection sends nothing more, and the next query is answered", async () => {
  await withClient(async (client, socket) => {
    let late: string | undefined
    const finished = Promise.withResolvers<void>()
    const transaction = outcome(client.begin(async (tx) => {
      await tx`select 1`
      const gone = closed(socket())
      socket().destroy()
      await gone
      late = await outcome(tx`select 2`)
      finished.resolve()
    }))
    expect(await transaction).toBe("CONNECTION_CLOSED")
    await finished.promise
    expect(late).toBe("CONNECTION_CLOSED")
    expect(await outcome(client`select 3`)).toBe("answered")
  })
}, 10_000)
