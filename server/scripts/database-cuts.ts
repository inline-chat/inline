// Ends every connection to a local database at four moments, 20 times each,
// and measures how long the pool needs until a plain read is answered again.
//   DATABASE_URL=postgres://localhost:5432/inline_test bun --no-env-file scripts/database-cuts.ts [rounds]
// Exits with 1 when a read was blocked for over 3 seconds or an error went uncaught.
import postgres from "postgres"

const url = new URL(process.env["DATABASE_URL"] ?? "")
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)) throw new Error("Only for a database on this machine")
const database = url.pathname.slice(1)
const rounds = Number(process.argv[2] ?? 20)
const giveUpAfterMs = 20_000

const client = postgres(url.toString(), { max: 3, connect_timeout: 5 })
const adminUrl = new URL(url)
adminUrl.pathname = "/postgres"
const admin = postgres(adminUrl.toString(), { max: 1 })

const uncaught = new Map<string, number>()
const note = (error: unknown) => {
  const text = String(error instanceof Error ? error.message : error).slice(0, 90)
  uncaught.set(text, (uncaught.get(text) ?? 0) + 1)
}
process.on("uncaughtException", note)
process.on("unhandledRejection", note)

const cut = () => admin`select count(pg_terminate_backend(pid)) from pg_stat_activity where datname = ${database} and pid <> pg_backend_pid()`

const moments: Record<string, () => Promise<unknown>> = {
  "between two statements of a transaction": () => client.begin(async (tx) => {
    await tx`select 1`
    await cut()
    await tx`select 1`
  }),
  "during a statement of a transaction": () => client.begin(async (tx) => {
    await tx`select 1`
    const cutting = cut()
    await tx`select pg_sleep(1)`
    await cutting
  }),
  "with three transactions open": () => Promise.allSettled([1, 2, 3].map((index) => client.begin(async (tx) => {
    await tx`select 1`
    if (index === 1) await cut()
    else await Bun.sleep(60)
    await tx`select 1`
  }))),
  "with no transaction open": async () => {
    await client`select 1`
    await cut()
  },
}

const answeredAfter = async (): Promise<number> => {
  const started = performance.now()
  while (performance.now() - started < giveUpAfterMs) {
    const answered = await Promise.race([
      client`select 1`.then(() => true, () => false),
      Bun.sleep(giveUpAfterMs).then(() => false),
    ])
    if (answered) return performance.now() - started
    await Bun.sleep(50)
  }
  return Number.POSITIVE_INFINITY
}

let blocked = 0
for (const [moment, run] of Object.entries(moments)) {
  const times: number[] = []
  for (let round = 0; round < rounds; round++) {
    // All three connections must be back before the next cut.
    await Promise.all([1, 2, 3].map(answeredAfter))
    await run().catch(() => {})
    times.push(Math.max(...await Promise.all([1, 2, 3].map(answeredAfter))))
  }
  const slow = times.filter((time) => time > 3_000).length
  blocked += slow
  console.log(`${moment}: ${rounds} cuts, longest ${Math.round(Math.max(...times))} ms, over 3 s: ${slow}`)
}
console.log(`uncaught errors: ${uncaught.size === 0 ? "none" : JSON.stringify(Object.fromEntries(uncaught))}`)
process.exit(blocked > 0 || uncaught.size > 0 ? 1 : 0)
