import { expect, test } from "bun:test"
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import { sql } from "drizzle-orm"
import { setupTestLifecycle } from "../__tests__/database"
import { createWireProxy } from "../__tests__/performance/wire"
import { prepareQueries } from "./preparedQueries"

// postgres.js is patched (patches/postgres@3.4.7.patch) to remember the
// parameter types the server described for an unnamed statement. A repeat
// then needs one round trip instead of Describe first and Bind after.

setupTestLifecycle()

async function withClient(run: (client: postgres.Sql, proxy: Awaited<ReturnType<typeof createWireProxy>>) => Promise<void>) {
  const url = new URL(process.env["DATABASE_URL"]!)
  const proxy = await createWireProxy({ host: url.hostname, port: Number(url.port || 5432) }, 0)
  url.hostname = "127.0.0.1"
  url.port = String(proxy.port)
  const client = postgres(url.toString(), { max: 1, ssl: false })
  prepareQueries(client)
  try {
    await client`select 1`
    await run(client, proxy)
  } finally {
    await client.end()
    await proxy.close()
  }
}

test("a repeated unprepared statement skips the describe round trip and is still parsed per execution", async () => {
  await withClient(async (client, proxy) => {
    const db = drizzle(client)
    const read = async (value: number) => (await db.execute(sql`select ${value}::int + 1 as value`))[0]?.["value"]
    proxy.reset()
    expect(await read(1)).toBe(2)
    expect(proxy.snapshot().exchangeBoundaries).toBe(2)
    expect(proxy.snapshot().frames["H"]).toBe(1)
    proxy.reset()
    expect(await read(2)).toBe(3)
    expect(proxy.snapshot().exchangeBoundaries).toBe(1)
    expect(proxy.snapshot().frames["H"] ?? 0).toBe(0)
    expect(proxy.snapshot().frames["P"]).toBe(1)
    const retained = await client`select count(*)::int as count from pg_prepared_statements where statement like '%+ 1 as value'`
    expect(retained[0]?.["count"]).toBe(0)
  })
})

test("repeats overlap: queued statements are sent without waiting on a describe", async () => {
  await withClient(async (client, proxy) => {
    const query = "select $1::int * 2 as value"
    await client.unsafe(query, [1])
    proxy.setDelay(20)
    try {
      const started = performance.now()
      const rows = await Promise.all([1, 2, 3, 4].map((value) => client.unsafe(query, [value])))
      expect(rows.map((result) => result[0]?.["value"])).toEqual([2, 4, 6, 8])
      // Four describe-first statements on one connection take at least eight
      // delayed round trips; pipelined repeats share about one.
      expect(performance.now() - started).toBeLessThan(4 * 20)
    } finally { proxy.setDelay(0) }
  })
})

test("cached types keep the serializer the server chose for arrays, booleans, bytea and json", async () => {
  await withClient(async (client, proxy) => {
    await client`create temporary table described_types_test (ids int4[], flag boolean, data bytea, doc jsonb, at timestamptz)`
    const insert = "insert into described_types_test (ids, flag, data, doc, at) values ($1, $2, $3, $4, $5)"
    const at = "2026-12-11T00:00:00.000Z"
    for (let run = 0; run < 3; run++) {
      proxy.reset()
      await client.unsafe(insert, [[1, 2, run], run % 2 === 0, Buffer.from([0, 255, run]), { run } as never, at])
      expect(proxy.snapshot().exchangeBoundaries).toBe(run === 0 ? 2 : 1)
    }
    const rows = await client.unsafe(
      "select to_json(ids) as ids, flag, encode(data, 'hex') as hex, doc, at from described_types_test where $1 = any(ids) order by ids[3]",
      [2],
    )
    expect(rows.map((row) => [row["ids"], row["flag"], row["hex"], row["doc"]])).toEqual([
      [[1, 2, 0], true, "00ff00", { run: 0 }],
      [[1, 2, 1], false, "00ff01", { run: 1 }],
      [[1, 2, 2], true, "00ff02", { run: 2 }],
    ])
    const any = "select count(*)::int as count from described_types_test where ids[3] = any($1)"
    for (const ids of [[0], [0, 1], [], [2, 9, 1]]) {
      expect((await client.unsafe(any, [ids]))[0]?.["count"]).toBe(ids.filter((id) => id <= 2).length)
    }
  })
})

test("a type changed under a cached statement is described again without failing the caller", async () => {
  await withClient(async (client) => {
    await client`create temporary table described_stale_test (v int)`
    await client`insert into described_stale_test values (1)`
    const query = "select count(*)::int as count from described_stale_test where v = $1"
    expect((await client.unsafe(query, ["1"]))[0]?.["count"]).toBe(1)
    expect((await client.unsafe(query, ["1"]))[0]?.["count"]).toBe(1)
    await client`alter table described_stale_test alter column v type text using v::text`
    // The remembered int4 no longer parses against text; the driver forgets it and describes again.
    expect((await client.unsafe(query, ["1"]))[0]?.["count"]).toBe(1)
    expect((await client.unsafe(query, ["1"]))[0]?.["count"]).toBe(1)
  })
})

test("a cached statement that fails inside a transaction still rolls back with its own error", async () => {
  await withClient(async (client) => {
    await client`create temporary table described_tx_test (id int primary key)`
    const insert = "insert into described_tx_test values ($1)"
    await client.unsafe(insert, [1])
    await expect(client.begin(async (tx) => {
      await tx.unsafe(insert, [2])
      await tx.unsafe(insert, [1])
    })).rejects.toMatchObject({ code: "23505" })
    const rows = await client`select id from described_tx_test order by id`
    expect(rows.map((row) => row["id"])).toEqual([1])
    // A failure after parsing keeps nothing stale: the next repeat still works.
    await client.unsafe(insert, [3])
    expect((await client`select count(*)::int as count from described_tx_test`)[0]?.["count"]).toBe(2)
  })
})
