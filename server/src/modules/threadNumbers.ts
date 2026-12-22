import { spaces, users } from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import type { ScopeRef } from "@in/server/modules/scopes"
import { eq, sql } from "drizzle-orm"

export function allocateThreadNumber(tx: Transaction, scope: ScopeRef): Promise<number> {
  return allocateThreadNumbers(tx, scope, 1)
}

/** Takes `count` numbers in a row and returns the first. */
export async function allocateThreadNumbers(tx: Transaction, scope: ScopeRef, count: number): Promise<number> {
  if (scope.type === "space") {
    const [owner] = await tx
      .update(spaces)
      .set({ nextThreadNumber: sql`${spaces.nextThreadNumber} + ${count}` })
      .where(eq(spaces.id, scope.id))
      .returning({ nextThreadNumber: spaces.nextThreadNumber })

    if (!owner) throw new Error(`Space scope ${scope.id} does not exist`)
    return owner.nextThreadNumber - count
  }

  const [owner] = await tx
    .update(users)
    .set({ nextThreadNumber: sql`${users.nextThreadNumber} + ${count}` })
    .where(eq(users.id, scope.id))
    .returning({ nextThreadNumber: users.nextThreadNumber })

  if (!owner) throw new Error(`User scope ${scope.id} does not exist`)
  return owner.nextThreadNumber - count
}
