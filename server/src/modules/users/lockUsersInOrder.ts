import { users } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { asc, inArray } from "drizzle-orm"

/**
 * Locks these people until the transaction ends, in one step and in ascending
 * id order, so transactions with people in common take turns. No user key
 * changes under this lock, so rows naming a person may still be stored
 * meanwhile; FOR UPDATE would deadlock with them. Returns the ids that exist.
 */
export async function lockUsersInOrder(tx: Transaction, userIds: readonly number[]): Promise<number[]> {
  const locked = await tx
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, [...userIds]))
    .orderBy(asc(users.id))
    .for("no key update")
  return locked.map(({ id }) => id)
}
