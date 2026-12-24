// Ends this script's own connections to a local database at four moments, in two
// ways, 20 times each, and measures how long the pool needs until every read is
// answered again, with its own answer.
//   createdb inline_cuts
//   DATABASE_URL=postgres://localhost:5432/inline_cuts bun --no-env-file scripts/database-cuts.ts [rounds]
// Exits with 1 when a read was blocked for over 3 seconds, a read got another
// one's answer, or an error went uncaught.
import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import postgres from "postgres"

const url = new URL(process.env["DATABASE_URL"] ?? "")
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)) throw new Error("Only for a database on this machine")
const rounds = Number(process.argv[2] ?? 20)
const giveUpAfterMs = 20_000
const name = `database-cuts-${process.pid}`

// The client goes through a proxy, which can reset a connection. The database
// itself always closes one in order.
const open = new Set<Socket>()
const proxy = createServer((near) => {
  const far = connect(Number(url.port || 5432), url.hostname.replace(/[[\]]/g, ""))
  open.add(near)
  near.on("error", () => {})
  far.on("error", () => {})
  near.pipe(far)
  far.pipe(near)
  near.on("close", () => {
    open.delete(near)
    far.destroy()
  })
  far.on("close", () => near.destroy())
})
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
const near = new URL(url)
near.hostname = "127.0.0.1"
near.port = String((proxy.address() as AddressInfo).port)

const client = postgres(near.toString(), { max: 3, connect_timeout: 5, ssl: false, connection: { application_name: name } })
const admin = postgres(url.toString(), { max: 1 })

const uncaught = new Map<string, number>()
const note = (error: unknown) => {
  const text = String(error instanceof Error ? error.message : error).slice(0, 90)
  uncaught.set(text, (uncaught.get(text) ?? 0) + 1)
}
process.on("uncaughtException", note)
process.on("unhandledRejection", note)

const ways: Record<string, () => Promise<unknown>> = {
  "ended by the database": () => admin`select count(pg_terminate_backend(pid)) from pg_stat_activity where application_name = ${name}`,
  "reset on the way": async () => {
    for (const socket of open) socket.resetAndDestroy()
  },
}

const moments: Record<string, (cut: () => Promise<unknown>) => Promise<unknown>> = {
  "between two statements of a transaction": (cut) => client.begin(async (tx) => {
    await tx`select 1`
    await cut()
    await tx`select 1`
  }),
  "during a statement of a transaction": (cut) => client.begin(async (tx) => {
    await tx`select 1`
    const cutting = Bun.sleep(20).then(cut)
    await tx`select pg_sleep(1)`
    await cutting
  }),
  "with three transactions open": (cut) => Promise.allSettled([1, 2, 3].map((index) => client.begin(async (tx) => {
    await tx`select 1`
    if (index === 1) await cut()
    else await Bun.sleep(60)
    await tx`select 1`
  }))),
  "during a plain read": async (cut) => {
    const reading = client`select pg_sleep(1)`.execute()
    const cutting = Bun.sleep(20).then(cut)
    await reading
    await cutting
  },
}

const stop = (what: string): never => {
  console.log(`${what} within ${giveUpAfterMs / 1_000} s: the pool is blocked. Uncaught errors so far: ${JSON.stringify(Object.fromEntries(uncaught))}`)
  process.exit(1)
}

let asked = 0
let wrong = 0
const answeredAfter = async (): Promise<number> => {
  const started = performance.now()
  while (performance.now() - started < giveUpAfterMs) {
    const value = ++asked
    const answer = await Promise.race([
      client<{ value: number }[]>`select ${value}::int as value`.then(([row]) => row?.value === value ? "own" : "wrong", () => "failed"),
      Bun.sleep(giveUpAfterMs).then(() => "none"),
    ])
    if (answer === "own") return performance.now() - started
    if (answer === "wrong") wrong++
    await Bun.sleep(50)
  }
  return stop("a read was not answered")
}
const readsAnsweredAfter = async () => Math.max(...await Promise.all([1, 2, 3, 4, 5, 6].map(answeredAfter)))

let blocked = 0
for (const [way, cut] of Object.entries(ways)) {
  for (const [moment, run] of Object.entries(moments)) {
    const times: number[] = []
    for (let round = 0; round < rounds; round++) {
      // The connections must be back before the next cut.
      await readsAnsweredAfter()
      const ended = await Promise.race([run(cut).then(() => true, () => true), Bun.sleep(giveUpAfterMs).then(() => false)])
      if (!ended) stop(`${way}, ${moment}: the cut query or transaction did not end`)
      times.push(await readsAnsweredAfter())
    }
    const slow = times.filter((time) => time > 3_000).length
    blocked += slow
    console.log(`${way}, ${moment}: ${rounds} cuts, longest ${Math.round(Math.max(...times))} ms, over 3 s: ${slow}`)
  }
}
console.log(`reads with another one's answer: ${wrong}`)
console.log(`uncaught errors: ${uncaught.size === 0 ? "none" : JSON.stringify(Object.fromEntries(uncaught))}`)
process.exit(blocked > 0 || wrong > 0 || uncaught.size > 0 ? 1 : 0)
