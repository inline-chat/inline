import type { DbBotAvatarAsset, DbFile, DbUser } from "@in/server/db/schema"
import { type FocusStatus, User, type UserProfilePhoto, UserBadge_Kind, UserStatus_Status } from "@inline-chat/protocol/core"
import { encodeDate } from "@in/server/realtime/encoders/helpers"
import { getSignedMediaPhotoUrl } from "@in/server/modules/files/path"
import { encodeBotAvatar } from "@in/server/realtime/encoders/encodeBotAvatar"

export const encodeUser = ({
  user,
  photoFile,
  botAvatar,
  botAvatarFile,
  min = false,
  includeTimeZone = false,
  timeZoneVisible,
  focus,
  includeBotStatus = false,
  viewerUserId,
}: {
  user: DbUser
  photoFile?: DbFile
  botAvatar?: DbBotAvatarAsset
  botAvatarFile?: DbFile
  min?: boolean
  includeTimeZone?: boolean
  /**
   * The viewer's resolved access to the time zone rule, from
   * resolveTimeZoneVisibility. Without it only a rule open to everyone shows it.
   */
  timeZoneVisible?: boolean
  /**
   * This viewer's Focus value, from resolveFocusForViewer. When set, status is
   * sent even in a min projection; when absent, clients keep their Focus value.
   */
  focus?: FocusStatus
  /** Bot presence in a min projection, for viewers with a DM with the bot or its owner. */
  includeBotStatus?: boolean
  viewerUserId?: number
}): User => {
  let cdnUrl: string | undefined = undefined
  if (photoFile) {
    cdnUrl = getSignedMediaPhotoUrl(photoFile) ?? undefined
  }

  // Contact details are private to their owner. Only an explicitly identified
  // self view carries them; every other viewer gets the profile without them.
  const includeContact = !min && viewerUserId !== undefined && viewerUserId === user.id

  return {
    id: BigInt(user.id),
    username: user.username ?? undefined,
    firstName: user.firstName ?? undefined,
    lastName: user.lastName ?? undefined,
    bio: min ? undefined : user.bio ?? undefined,
    email: includeContact ? user.email ?? undefined : undefined,
    phoneNumber: includeContact ? user.phoneNumber ?? undefined : undefined,
    // Personal Pro is the owner's own billing state; other viewers never see it.
    isPro: includeContact && typeof user.isPro === "boolean" ? user.isPro : undefined,
    // The badge is public, unlike the billing state behind it, and rides min projections too.
    badge: encodeBadge(user.badge),
    pendingSetup: min ? undefined : user.pendingSetup === true ? true : undefined,
    min: min ?? false,
    status: min && !(includeBotStatus && user.bot === true) && !focus
      ? undefined
      : {
          online: user.online ? UserStatus_Status.ONLINE : UserStatus_Status.OFFLINE,
          lastOnline: { date: user.lastOnline ? encodeDate(user.lastOnline) : undefined },
          focus,
        },
    timeZone:
      (min && !includeTimeZone) ||
      (viewerUserId !== user.id && !(timeZoneVisible ?? user.shareTimeZone !== false))
        ? undefined
        : user.timeZone ?? undefined,
    bot: user.bot === true ? true : undefined,
    // Who a bot acts for. Public, like the bot itself, so everyone sees "Mo's Claude".
    botInfo:
      user.bot === true && user.botCreatorId != null
        ? { owner: { oneofKind: "ownerUserId", ownerUserId: BigInt(user.botCreatorId) } }
        : undefined,
    profilePhoto: encodeProfilePhoto(user, photoFile, cdnUrl),
    botAvatar:
      !min && botAvatar && botAvatarFile
        ? encodeBotAvatar({ avatar: botAvatar, file: botAvatarFile })
        : undefined,
  }
}

/**
 * The compact photo comes from the users row (photo_id, stripped, transparent), so it needs no join; clients
 * download sizes by (peer, photo_id, size). The legacy original rides along for older clients; it
 * needs the original's file, which loaders that don't join it leave out.
 */
const encodeProfilePhoto = (
  user: DbUser,
  photoFile: DbFile | undefined,
  cdnUrl: string | undefined,
): UserProfilePhoto | undefined => {
  if (user.photoFileId == null) return undefined
  if (user.photoId == null && !cdnUrl) return undefined
  return {
    photoId: user.photoId != null ? BigInt(user.photoId) : undefined,
    strippedThumb: user.photoId != null ? user.photoStripped ?? undefined : undefined,
    transparent: user.photoId != null ? user.photoTransparent ?? undefined : undefined,
    cdnUrl,
    fileUniqueId: cdnUrl ? photoFile?.fileUniqueId : undefined,
  }
}

const encodeBadge = (badge: string | null | undefined): User["badge"] => {
  switch (badge) {
    case "pro":
      return { kind: UserBadge_Kind.PRO }
    case "believer":
      return { kind: UserBadge_Kind.BELIEVER }
    default:
      return undefined
  }
}
