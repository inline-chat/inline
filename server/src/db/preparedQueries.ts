import type postgres from "postgres"
import { accessQueryComment, accessQuerySources } from "./databaseDiagnostics"
import { tagQuery } from "./queryTags"

// postgres.js retains admitted names until the physical connection closes. Do not
// pretend that evicting an application entry would deallocate those statements.
export const MAX_PREPARED_QUERY_SHAPES = 200
export const MAX_BROAD_PREPARED_QUERY_SHAPES = 100
/** Reserved for registered hot statements so access batch lengths cannot crowd them out. */
export const MAX_REGISTERED_PREPARED_SHAPES = 48
export type PreparedQueryPolicy = { mode: "access" | "all-custom" }
const accessComments = accessQuerySources.map(accessQueryComment)
const registeredShapes = new Set<string>()
const registeredKeys = new Set<string>()

/**
 * Admits one fixed-text Drizzle statement to preparation under the default
 * plan cache, so repeated executions reuse its plan instead of parsing and
 * planning every call. Only statements whose plan is right for every binding
 * belong here: primary or unique key lookups, and ordered index ranges. The
 * text is read once per key; any later variant of the same key, and every
 * other statement, keeps its unnamed execution. Rows and authority are never
 * cached; identical text from other call sites shares the plan.
 */
export function preparedShape<Q extends { toSQL(): { sql: string } }>(key: string, query: Q): Q {
  if (!registeredKeys.has(key) && registeredKeys.size < MAX_REGISTERED_PREPARED_SHAPES) {
    registeredKeys.add(key)
    registeredShapes.add(query.toSQL().sql)
  }
  return query
}

/** Pads an id list to a fixed set of lengths by repeating its last id, so a
 * prepared IN-list statement has a bounded number of shapes. IN semantics
 * ignore the duplicates. Longer lists are returned unchanged. */
const ID_LIST_BUCKETS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 80, 100] as const
export function padIdList<T>(ids: readonly T[]): T[] {
  const bucket = ID_LIST_BUCKETS.find((size) => size >= ids.length)
  if (bucket === undefined || ids.length === 0) return [...ids]
  const padded = [...ids]
  while (padded.length < bucket) padded.push(ids[ids.length - 1]!)
  return padded
}
const MAX_QUERY_LENGTH = 32_768
const MAX_PARAMETERS = 301
const installed = new WeakSet<postgres.Sql>()
type TransactionCallback<T> = (sql: postgres.TransactionSql) => T | Promise<T>

/** Drizzle uses unsafe(), whose call-level default disables preparation even
 * when the pool enables it. Apply the same bounded policy to borrowed/transaction
 * clients, including savepoints. Cache plans only, never rows or authority.
 * Broad preparation requires force_custom_plan on every backend serving the
 * application role. The connection policy activates it only after startup checks.
 * Requires protocol-level prepared statement support when using PgBouncer. */
export function prepareQueries(client: postgres.Sql, policy: PreparedQueryPolicy = { mode: "access" }): void {
  const shapes = new Set<string>()
  const broadShapes = new Set<string>()
  let accessCount = 0
  let registeredCount = 0
  // Only candidates are evicted: they have never created retained statements.
  const candidates = new Set<string>()
  const wrap = <T extends postgres.Sql>(scope: T): T => {
    if (installed.has(scope)) return scope
    installed.add(scope)
    const unsafe = scope.unsafe
    scope.unsafe = (query, parameters, options) => {
      // Request tags (SQLCommenter) ride only on statements that are parsed per
      // execution. Prepared statements keep their exact text so one shape stays
      // one server-side statement regardless of who issued it.
      if (options?.prepare !== undefined || !parameters?.length || parameters.length > MAX_PARAMETERS ||
          query.length > MAX_QUERY_LENGTH || !/^\s*(select|insert|update|delete|with)\b/i.test(query)) {
        return unsafe(options?.prepare === true ? query : tagQuery(query), parameters, options)
      }
      const registered = registeredShapes.has(query)
      const access = !registered && accessComments.some((comment) => query.trimEnd().endsWith(comment))
      if (!registered && !access && policy.mode !== "all-custom") return unsafe(tagQuery(query), parameters, options)
      // Match the driver's ordinary scalar/array type categories. Custom typed
      // parameters retain their original execution path rather than admitting
      // unbounded type variants under one SQL-text entry.
      const types = parameters.map(parameterType)
      if (types.some((type) => type === undefined)) return unsafe(tagQuery(query), parameters, options)
      const signature = `${types.join(",")}\0${query}`
      if (shapes.has(signature)) return unsafe(query, parameters, { ...options, prepare: true })
      // Registered hot statements keep a reserved slice. Access batch lengths
      // take the rest; in broad mode other shapes are held to 100 so they
      // cannot crowd out access, even when many IN lengths arrive first.
      const capacity = shapes.size < MAX_PREPARED_QUERY_SHAPES && (registered
        ? registeredCount < MAX_REGISTERED_PREPARED_SHAPES
        : access
          ? accessCount < MAX_PREPARED_QUERY_SHAPES - MAX_REGISTERED_PREPARED_SHAPES
          : broadShapes.size < MAX_BROAD_PREPARED_QUERY_SHAPES)
      if (!capacity) return unsafe(tagQuery(query), parameters, options)
      if (!registered && !access && !candidates.has(signature)) {
        candidates.add(signature)
        if (candidates.size > MAX_PREPARED_QUERY_SHAPES) candidates.delete(candidates.values().next().value!)
        return unsafe(tagQuery(query), parameters, options)
      }
      candidates.delete(signature)
      shapes.add(signature)
      if (registered) registeredCount++
      else if (access) accessCount++
      else broadShapes.add(signature)
      return unsafe(query, parameters, { ...options, prepare: true })
    }
    if (typeof scope.begin === "function") {
      const begin = scope.begin
      scope.begin = <R>(first: string | TransactionCallback<R>, callback?: TransactionCallback<R>) => {
        if (typeof first === "function") return begin((tx) => first(wrap(tx)))
        if (!callback) throw new Error("Missing transaction callback")
        return begin(first, (tx) => callback(wrap(tx)))
      }
    }
    if ("savepoint" in scope && typeof scope.savepoint === "function") {
      const savepoint = scope.savepoint as postgres.TransactionSql["savepoint"]
      scope.savepoint = <R>(first: string | TransactionCallback<R>, callback?: TransactionCallback<R>) => {
        if (typeof first === "function") return savepoint((tx) => first(wrap(tx)))
        if (!callback) throw new Error("Missing savepoint callback")
        return savepoint(first, (tx) => callback(wrap(tx)))
      }
    }
    if (typeof scope.reserve === "function") {
      const reserve = scope.reserve
      scope.reserve = async () => wrap(await reserve())
    }
    return scope
  }
  wrap(client)
}

function parameterType(value: unknown): number | undefined {
  // postgres.js infers ordinary arrays from their first element. Bound the
  // traversal so malformed/cyclic inputs do not recurse inside this policy.
  for (let depth = 0; Array.isArray(value); depth++) {
    if (depth >= 32) return undefined
    value = value[0] ?? null
  }
  if (value instanceof Date) return 1184
  if (value instanceof Uint8Array) return 17
  if (typeof value === "boolean") return 16
  if (typeof value === "bigint") return 20
  if (value === null || typeof value === "string" || typeof value === "number") return 0
  return undefined
}
