import { db } from "@in/server/db"
import { eq, and, isNull } from "drizzle-orm"
import { members, spaces } from "@in/server/db/schema"
import { InlineError } from "@in/server/types/errors"
import { type Static, Type } from "@sinclair/typebox"
import { encodeMemberInfo, encodeSpaceInfo, TMemberInfo, TSpaceInfo } from "@in/server/api-types"
import { TInputId } from "@in/server/types/methods"
import { Authorize } from "../utils/authorize"

export const Input = Type.Object({
  id: TInputId,
})

type Input = Static<typeof Input>

type Context = {
  currentUserId: number
}

export const Response = Type.Object({
  space: TSpaceInfo,
  members: Type.Array(TMemberInfo),
  // chats: Type.Array(TChatInfo),
  // dialogs: Type.Array(TDialogInfo),
})

type Response = Static<typeof Response>

export const handler = async (input: Input, context: Context): Promise<Response> => {
  const spaceId = Number(input.id)
  if (isNaN(spaceId)) {
    throw new InlineError(InlineError.ApiError.BAD_REQUEST)
  }

  // Check if current user is a member of the space
  await Authorize.spaceMember(spaceId, context.currentUserId)

  const spaceResult = await db
    .select()
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), isNull(spaces.deleted)))
    .limit(1)

  if (!spaceResult[0]) {
    throw new InlineError(InlineError.ApiError.INTERNAL)
  }

  const membersResult = await db.select().from(members).where(eq(members.spaceId, spaceId))

  return {
    space: encodeSpaceInfo(spaceResult[0], { currentUserId: context.currentUserId }),
    members: membersResult.map((member) => encodeMemberInfo(member)),
  }
}
