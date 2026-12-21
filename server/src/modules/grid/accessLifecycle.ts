import { notifyGridChanged } from "@in/server/modules/grid/realtime"
import { type GridPresenceRemovalState } from "@in/server/modules/grid/roomLifecycle"
import { sendMessageToRealtimeUser } from "@in/server/realtime/message"
import { Log } from "@in/server/utils/log"

const log = new Log("grid.accessLifecycle")

/** Queues only the affected user's socket event synchronously; performs no I/O await. */
export function publishGridMemberAccessRevoked(spaceId: number, userId: number): Promise<void> {
  return sendMessageToRealtimeUser(userId, {
    oneofKind: "grid",
    grid: {
      event: {
        oneofKind: "accessRevoked",
        accessRevoked: { spaceId: BigInt(spaceId) },
      },
    },
  }).catch((error: unknown) => {
    log.warn("Failed to send committed Grid access-revoked notification", { spaceId, userId, error })
  })
}

/** Publishes realtime effects after transactional presence/provider ownership commits. */
export async function finishGridSessionAccess(
  state: GridPresenceRemovalState,
  userId: number,
  ownerSessionId: number,
) {
  if (!state.removedPresence) return
  await notifyGridChanged(state)
  log.info("GRID_TRACE phase=session_access_revoked", {
    roomId: state.changedRoomId,
    userId,
    ownerSessionId,
    hadActiveConnection: state.activeConnection !== undefined,
  })
}
