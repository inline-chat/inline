import { MemoryByteStore, type ByteStore, type ByteWriter, type StoredItem } from "./byte-store"
import { OpfsByteStore } from "./opfs-byte-store"

/**
 * Whether this worker may use the origin private file system, decided once by
 * the first `getDirectory()` that answers. A browser can have the function and
 * still refuse it (blocked site data, some private windows); OPFS then counts
 * as absent for the worker's whole life, for the files here and for the
 * replica (`database/sqlite/openers.ts`). Deciding once matters: a refusal
 * hides the erase marker, so a replica must not be opened from OPFS after it,
 * and a refusal after OPFS has worked is an error, never a switch to memory.
 * Any other error decides nothing and is thrown.
 */
let decided: Promise<ByteStore> | undefined
let denied = false

/** The browser refused OPFS: nothing on disk can be read, written or erased by this worker. */
export const isOpfsDenied = (): boolean => denied

const isDenial = (error: unknown): boolean => {
  const name = (error as { name?: unknown } | null | undefined)?.name
  return name === "SecurityError" || name === "NotAllowedError"
}

const decide = async (): Promise<ByteStore> => {
  try {
    await navigator.storage.getDirectory()
    return new OpfsByteStore()
  } catch (error) {
    if (!isDenial(error)) throw error
    denied = true
    return new MemoryByteStore()
  }
}

const opfsOrMemory = (): Promise<ByteStore> => {
  if (!decided) {
    const attempt = decide()
    decided = attempt
    attempt.catch(() => {
      if (decided === attempt) decided = undefined
    })
  }
  return decided
}

/** OPFS, or memory shared by the worker when the browser refuses OPFS. */
export class BrowserByteStore implements ByteStore {
  async write(path: string, data: Blob | Uint8Array): Promise<void> {
    return (await opfsOrMemory()).write(path, data)
  }
  async read(path: string, offset?: number, length?: number): Promise<Uint8Array | undefined> {
    return (await opfsOrMemory()).read(path, offset, length)
  }
  async blob(path: string): Promise<Blob | undefined> {
    return (await opfsOrMemory()).blob(path)
  }
  async stat(path: string): Promise<StoredItem | undefined> {
    return (await opfsOrMemory()).stat(path)
  }
  async list(prefix: string): Promise<StoredItem[]> {
    return (await opfsOrMemory()).list(prefix)
  }
  async openWriter(path: string, options?: { truncateTo?: number }): Promise<ByteWriter> {
    return (await opfsOrMemory()).openWriter(path, options)
  }
  async rename(from: string, to: string): Promise<void> {
    return (await opfsOrMemory()).rename(from, to)
  }
  async remove(path: string): Promise<void> {
    return (await opfsOrMemory()).remove(path)
  }
  async removePrefix(prefix: string): Promise<void> {
    return (await opfsOrMemory()).removePrefix(prefix)
  }
}
