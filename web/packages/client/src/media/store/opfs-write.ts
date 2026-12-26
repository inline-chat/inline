/**
 * Writing a file in the origin private file system. Browsers have
 * `createWritable`, which commits a swap file on `close`; Safari before 26
 * has only `createSyncAccessHandle`, in workers, which writes in place.
 */

/** What we use of it: TypeScript's DOM types leave it to workers. */
export type SyncAccess = {
  write(data: Uint8Array, options: { at: number }): number
  truncate(size: number): void
  flush(): void
  close(): void
}

type MovableFileHandle = FileSystemFileHandle & { move?: (parent: FileSystemDirectoryHandle, name: string) => Promise<void> }

const CHUNK = 1024 * 1024

export const hasWritableStreams = (handle: FileSystemFileHandle): boolean => typeof handle.createWritable === "function"

/** All of `chunk` at `at`. A disk without room ends a write short in some browsers. */
export const writeAt = (access: SyncAccess, chunk: Uint8Array, at: number): void => {
  if (access.write(chunk, { at }) < chunk.length) {
    throw new DOMException("The disk took only a part of the write", "QuotaExceededError")
  }
}

export const openSyncAccess = (handle: FileSystemFileHandle): Promise<SyncAccess> =>
  (handle as unknown as { createSyncAccessHandle(): Promise<SyncAccess> }).createSyncAccessHandle()

const fill = async (handle: FileSystemFileHandle, data: Blob) => {
  const access = await openSyncAccess(handle)
  try {
    access.truncate(0)
    for (let at = 0; at < data.size; at += CHUNK) {
      writeAt(access, new Uint8Array(await data.slice(at, at + CHUNK).arrayBuffer()), at)
    }
    access.flush()
  } finally {
    access.close()
  }
}

/** Puts a file in the place of another one; false where the browser cannot move files, or not there. */
export const moveOpfsFile = async (handle: FileSystemFileHandle, parent: FileSystemDirectoryHandle, name: string): Promise<boolean> => {
  const movable = handle as MovableFileHandle
  if (typeof movable.move !== "function") return false
  try {
    await movable.move(parent, name)
  } catch {
    // Not every browser moves over a file that is there.
    await parent.removeEntry(name).catch(() => undefined)
    try {
      await movable.move(parent, name)
    } catch {
      return false
    }
  }
  return true
}

const DRAFT = ".writing"

/** A write its worker did not live to finish. Whoever lists a folder before it writes to it removes these. */
export const isUnfinishedWrite = (path: string): boolean => path.endsWith(DRAFT)

/** Replaces the file: a reader sees the old bytes or all of the new ones. */
export const writeOpfsFile = async (parent: FileSystemDirectoryHandle, name: string, data: Blob): Promise<void> => {
  const handle = await parent.getFileHandle(name, { create: true })
  if (hasWritableStreams(handle)) {
    const writable = await handle.createWritable({ keepExistingData: false })
    try {
      await writable.write(data)
      await writable.close()
    } catch (error) {
      await writable.abort().catch(() => {})
      throw error
    }
    return
  }
  const draft = `${name}.${crypto.randomUUID()}${DRAFT}`
  const written = await parent.getFileHandle(draft, { create: true })
  try {
    await fill(written, data)
    if (!(await moveOpfsFile(written, parent, name))) {
      // Not `handle`: a move that failed may have taken its file away.
      await fill(await parent.getFileHandle(name, { create: true }), data)
      await parent.removeEntry(draft)
    }
  } catch (error) {
    await parent.removeEntry(draft).catch(() => {})
    throw error
  }
}
