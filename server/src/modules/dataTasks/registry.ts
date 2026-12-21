import type { DataTask } from "./dataTask"
import closeGrandfatheredBots from "./tasks/2026-11-21-close-grandfathered-bots"
import profilePhotoGraphs from "./tasks/2026-11-29-profile-photo-graphs"
import profilePhotoTransparency from "./tasks/2026-12-20-profile-photo-transparency"

/** Every data task, oldest first. Keep finished tasks: the ledger and `revert` refer to them by ID. */
export const dataTasks: readonly DataTask[] = [
  closeGrandfatheredBots,
  profilePhotoGraphs,
  profilePhotoTransparency,
]

export function findDataTask(id: string): DataTask | undefined {
  return dataTasks.find((task) => task.id === id)
}
