import type { SearchGifsInput, SearchGifsResult, UpdateGifLibraryInput } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { gifs, libraryGifs, users } from "@in/server/db/schema"
import { isStaffEmail } from "@in/server/modules/billing/service"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { and, desc, eq, isNotNull, like, lt, or } from "drizzle-orm"
import { encodeGifs, requireGifsEnabled } from "./gifsModel"
import { searchWords } from "./searchWords"

export const LIBRARY_PAGE = 30
const MAX_QUERY_LENGTH = 100
const MAX_TITLE_LENGTH = 100
const MAX_KEYWORDS = 30
const MAX_KEYWORD_LENGTH = 50
const MAX_GIF_ID = 2n ** 63n - 1n

/** The last GIF of a page: when it was published, in milliseconds, and its ID. Clients keep these. */
type Position = { publishedAt: Date; gifId: bigint }

const cursorOf = ({ publishedAt, gifId }: Position): string => `${publishedAt.getTime()}.${gifId}`

function positionOf(cursor: string): Position {
  const [, publishedAt, id] = /^(\d{1,13})\.(\d{1,19})$/.exec(cursor) ?? []
  const gifId = BigInt(id ?? 0)
  if (!publishedAt || gifId <= 0n || gifId > MAX_GIF_ID) throw RealtimeRpcError.BadRequest()
  return { publishedAt: new Date(Number(publishedAt)), gifId }
}

const isAfter = ({ publishedAt, gifId }: Position) => or(
  lt(libraryGifs.publishedAt, publishedAt),
  and(eq(libraryGifs.publishedAt, publishedAt), lt(libraryGifs.gifId, gifId)),
)

/** Published GIFs with a word starting with each word of the query, last published first. */
export async function searchLibrary({ query, cursor }: SearchGifsInput): Promise<SearchGifsResult> {
  if (query.length > MAX_QUERY_LENGTH) throw RealtimeRpcError.BadRequest()
  const words = searchWords(query)
  if (query.trim() && !words.length) return { gifs: [] }
  const rows = await db.select({ gifId: libraryGifs.gifId, publishedAt: libraryGifs.publishedAt }).from(libraryGifs)
    .where(and(
      isNotNull(libraryGifs.publishedAt),
      cursor === undefined ? undefined : isAfter(positionOf(cursor)),
      // Words are letters and digits only, so none of them is a pattern.
      ...words.map((word) => like(libraryGifs.searchText, `% ${word}%`)),
    ))
    .orderBy(desc(libraryGifs.publishedAt), desc(libraryGifs.gifId))
    .limit(LIBRARY_PAGE + 1)
  const page = rows.slice(0, LIBRARY_PAGE)
  const last = page.at(-1)
  return {
    gifs: await encodeGifs(page.map((row) => row.gifId)),
    nextCursor: rows.length > LIBRARY_PAGE && last?.publishedAt
      ? cursorOf({ gifId: last.gifId, publishedAt: last.publishedAt }) : undefined,
  }
}

/** Inline's own team changes the library. */
export async function canEditLibrary(userId: number): Promise<boolean> {
  const [user] = await db.select({ email: users.email, verified: users.emailVerified, bot: users.bot })
    .from(users).where(eq(users.id, userId)).limit(1)
  return user?.verified === true && user.bot !== true && isStaffEmail(user.email)
}

export async function updateLibrary({ change }: UpdateGifLibraryInput, userId: number): Promise<void> {
  if (!await canEditLibrary(userId)) throw RealtimeRpcError.BadRequestWithReason("Only Inline's team can change this library.")
  switch (change.oneofKind) {
    case "put": {
      requireGifsEnabled()
      const title = change.put.title.trim()
      const keywords = [...new Set(change.put.keywords.map((keyword) => keyword.trim()).filter(Boolean))]
      if (!title || title.length > MAX_TITLE_LENGTH || keywords.length > MAX_KEYWORDS ||
          keywords.some((keyword) => keyword.length > MAX_KEYWORD_LENGTH)) {
        throw RealtimeRpcError.BadRequest()
      }
      const [gif] = await db.select({ id: gifs.id, provider: gifs.provider }).from(gifs)
        .where(eq(gifs.id, change.put.gifId)).limit(1)
      if (!gif) throw RealtimeRpcError.BadRequestWithReason("This GIF isn't available.")
      if (gif.provider !== null) throw RealtimeRpcError.BadRequestWithReason("A GIF from another site can't be published.")
      const listing = { title, keywords, searchText: searchWords([title, ...keywords].join(" ")).map((word) => ` ${word}`).join("") }
      // Changing the words of a published GIF leaves it where it is in the library.
      await db.insert(libraryGifs)
        .values({ gifId: gif.id, ...listing, addedBy: userId, publishedAt: new Date() })
        .onConflictDoUpdate({ target: libraryGifs.gifId, set: listing })
      break
    }
    case "remove":
      await db.delete(libraryGifs).where(eq(libraryGifs.gifId, change.remove))
      break
    default:
      throw RealtimeRpcError.BadRequest()
  }
}
