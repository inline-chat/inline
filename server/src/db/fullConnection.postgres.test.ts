import { afterEach, expect, test } from "bun:test"
import postgres from "postgres"
import { setupTestLifecycle } from "../__tests__/database"

// The patch (patches/postgres@3.4.7.patch) gives a transaction its connection as
// soon as its BEGIN is sent. These tests run one next to many plain reads.

setupTestLifecycle()

const clients: postgres.Sql[] = []
const connect = (max: number) => {
  const client = postgres(process.env["DATABASE_URL"]!, { max, ssl: false, onnotice: () => {} })
  clients.push(client)
  return client
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.end({ timeout: 1 })))
})

const outcome = (query: Promise<unknown>) => Promise.race([
  query.then(() => "done", (error: { code?: string; message?: string }) => error.code ?? error.message),
  Bun.sleep(3_000).then(() => "no answer"),
])

for (const max of [1, 2]) {
  test(`a transaction next to many reads has its own connection (pool of ${max})`, async () => {
    const other = connect(1)
    await other`create table if not exists full_connection (value int)`
    await other`truncate full_connection`
    for (const ahead of [99, 100, 101]) {
      const client = connect(max)
      await Promise.all(Array.from({ length: max }, () => client`select pg_sleep(0.02)`))
      const reads = Array.from({ length: max * ahead }, (_, index) =>
        outcome(index < max ? client`select pg_sleep(0.1)` : client`select 1`))
      const inside = await outcome(client.begin((tx) => tx`insert into full_connection values (${ahead})`))
      expect({ ahead, inside }).toEqual({ ahead, inside: "done" })
      expect(new Set(await Promise.all(reads))).toEqual(new Set(["done"]))
      for (let index = 0; index < max * 2; index++) {
        expect(await outcome(client`insert into full_connection values (${ahead})`)).toBe("done")
      }
      const [stored] = await other<{ count: number }[]>`select count(*)::int as count from full_connection where value = ${ahead}`
      expect({ ahead, stored: stored!.count }).toEqual({ ahead, stored: 1 + max * 2 })
    }
    await other`drop table full_connection`
  }, 20_000)
}
