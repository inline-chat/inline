import { hasErrorNamed } from "../../error-named"
import type { ByteStore } from "./byte-store"

/**
 * A store that, told the disk is full, frees what can be downloaded again and
 * writes once more: a file somebody sends matters more than those.
 */
export const makingRoom = (store: ByteStore, makeRoom: () => Promise<number>): ByteStore => ({
  write: async (path, data) => {
    try {
      await store.write(path, data)
    } catch (error) {
      if (!hasErrorNamed(error, "QuotaExceededError") || (await makeRoom()) === 0) throw error
      await store.write(path, data)
    }
  },
  read: (path, offset, length) => store.read(path, offset, length),
  blob: (path) => store.blob(path),
  stat: (path) => store.stat(path),
  list: (prefix) => store.list(prefix),
  openWriter: (path, options) => store.openWriter(path, options),
  rename: (from, to) => store.rename(from, to),
  remove: (path) => store.remove(path),
  removePrefix: (prefix) => store.removePrefix(prefix),
})
