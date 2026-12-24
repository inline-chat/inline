import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import { expect, test } from "bun:test"
import postgres from "postgres"
import { setupTestLifecycle } from "../__tests__/database"

// postgres.js is patched (patches/postgres@3.4.7.patch) for a connection that
// ends under it. Without the patch, bytes meant for the closed socket stay
// queued and the next connection never sends its startup message. After a reset,
// "error" comes before "close": a query sent between the two must not stay in
// line for the next connection.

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

/** A client whose one connection runs through a proxy that can reset it. */
async function withProxy(run: (client: postgres.Sql, reset: () => void) => Promise<void>) {
  const url = new URL(process.env["DATABASE_URL"]!)
  let current: Socket | undefined
  const proxy = createServer((near) => {
    const far = connect(Number(url.port || 5432), url.hostname)
    current = near
    near.on("error", () => {})
    far.on("error", () => {})
    near.pipe(far)
    far.pipe(near)
    near.on("close", () => far.destroy())
    far.on("close", () => near.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
  const near = new URL(url)
  near.hostname = "127.0.0.1"
  near.port = String((proxy.address() as AddressInfo).port)
  const client = postgres(near.toString(), { max: 1, ssl: false, connect_timeout: 2 })
  try {
    await run(client, () => current!.resetAndDestroy())
  } finally {
    await client.end({ timeout: 1 })
    proxy.close()
  }
}

/** Several reads at once: each says whether it got its own answer. */
const reads = (sql: postgres.Sql | postgres.TransactionSql) => Promise.all(["a", "b", "c", "d"].map((value) => Promise.race([
  sql<{ value: string }[]>`select ${value}::text as value`.then(
    ([row]) => row?.value === value ? "own answer" : `asked ${value}, got ${row?.value}`,
    (error: { code?: string }) => error.code,
  ),
  Bun.sleep(4_000).then(() => "no answer"),
])))
const allOwn = ["own answer", "own answer", "own answer", "own answer"]

test("after a reset during a read, every later read gets its own answer", async () => {
  await withProxy(async (client, reset) => {
    await client`select 1`
    setTimeout(reset, 20)
    expect(await outcome(client`select pg_sleep(1)`)).toBe("ECONNRESET")
    // Sent before the socket's "close": these fail with it or run on the next connection.
    for (const result of await reads(client)) expect(["own answer", "CONNECTION_CLOSED"]).toContain(result!)
    expect(await reads(client)).toEqual(allOwn)
  })
}, 15_000)

test("after a reset during a transaction, the next transaction gets its own answers", async () => {
  await withProxy(async (client, reset) => {
    expect(await outcome(client.begin(async (tx) => {
      await tx`select 1`
      setTimeout(reset, 20)
      await tx`select pg_sleep(1)`
    }))).toMatch(/^(ECONNRESET|CONNECTION_CLOSED)$/)
    expect(await client.begin((tx) => reads(tx))).toEqual(allOwn)
    expect(await reads(client)).toEqual(allOwn)
  })
}, 15_000)

test("a transaction whose connection closes with the answer to BEGIN sends nothing on the next one", async () => {
  await withClient(async (client, socket) => {
    await client`select 1`
    // Real sockets close later than this; forced so that no promise runs in between.
    const first = socket()
    const emit = first.emit.bind(first)
    first.emit = ((name: string, ...args: unknown[]) => {
      const handled = emit(name, ...args)
      if (name === "data" && String(args[0]).includes("BEGIN")) {
        first.destroy()
        emit("close", false)
      }
      return handled
    }) as typeof first.emit
    let late: string | undefined
    const finished = Promise.withResolvers<void>()
    const transaction = outcome(client.begin(async (tx) => {
      await outcome(client`select 2`)
      late = await outcome(tx`select 3`)
      finished.resolve()
    }))
    expect(await transaction).toBe("CONNECTION_CLOSED")
    await finished.promise
    expect(late).toBe("CONNECTION_CLOSED")
  })
}, 10_000)
