import { hasWritableStreams, moveOpfsFile, openSyncAccess, writeAt, writeOpfsFile, type SyncAccess } from "./opfs-write"
import { validatePath, validatePrefix, type ByteStore, type ByteWriter, type StoredItem } from "./byte-store"

/**
 * `ByteStore` over the origin private file system.
 *
 * A file is replaced as a whole, and a writer's `checkpoint` is where its
 * bytes count: the commit of a writable stream, or the flush of a sync access
 * handle in a Safari that has no such streams (`opfs-write.ts`).
 */

type DirectoryEntries = AsyncIterable<[string, FileSystemHandle]>

const entriesOf = (directory: FileSystemDirectoryHandle): DirectoryEntries =>
  (directory as unknown as { entries(): DirectoryEntries }).entries()

const isNotFound = (error: unknown): boolean =>
  error instanceof DOMException && (error.name === "NotFoundError" || error.name === "TypeMismatchError")

/** Writes in place, and lets go of the file at each checkpoint: a handle that is open keeps others out. */
const syncWriter = async (handle: FileSystemFileHandle, from: number): Promise<ByteWriter> => {
  let committed = from
  let written = 0
  let access: SyncAccess | undefined
  let open = true
  const ensure = async () => {
    if (!open) throw new Error("Writer is closed")
    if (!access) {
      access = await openSyncAccess(handle)
      access.truncate(committed)
    }
    return access
  }
  const release = () => {
    access?.close()
    access = undefined
  }
  const checkpoint = async () => {
    if (!open) throw new Error("Writer is closed")
    if (!access) return
    access.flush()
    release()
    committed += written
    written = 0
  }
  await ensure()
  await checkpoint()
  return {
    get size() {
      return committed + written
    },
    async write(chunk) {
      writeAt(await ensure(), chunk, committed + written)
      written += chunk.length
    },
    checkpoint,
    async close() {
      await checkpoint()
      open = false
    },
    async abort() {
      open = false
      access?.truncate(committed)
      release()
    },
  }
}

export class OpfsByteStore implements ByteStore {
  constructor(
    private readonly root: () => Promise<FileSystemDirectoryHandle> = () => navigator.storage.getDirectory(),
  ) {}

  async #directory(segments: readonly string[], create: boolean): Promise<FileSystemDirectoryHandle | undefined> {
    let directory = await this.root()
    for (const segment of segments) {
      try {
        directory = await directory.getDirectoryHandle(segment, { create })
      } catch (error) {
        if (!create && isNotFound(error)) return undefined
        throw error
      }
    }
    return directory
  }

  async #file(path: string, create: boolean): Promise<{ parent: FileSystemDirectoryHandle; handle: FileSystemFileHandle; name: string } | undefined> {
    const segments = validatePath(path)
    const name = segments.at(-1)!
    const parent = await this.#directory(segments.slice(0, -1), create)
    if (!parent) return undefined
    try {
      return { parent, handle: await parent.getFileHandle(name, { create }), name }
    } catch (error) {
      if (!create && isNotFound(error)) return undefined
      throw error
    }
  }

  async write(path: string, data: Blob | Uint8Array): Promise<void> {
    const segments = validatePath(path)
    const parent = (await this.#directory(segments.slice(0, -1), true))!
    await writeOpfsFile(parent, segments.at(-1)!, data instanceof Uint8Array ? new Blob([data as Uint8Array<ArrayBuffer>]) : data)
  }

  async read(path: string, offset = 0, length?: number): Promise<Uint8Array | undefined> {
    const blob = await this.blob(path)
    if (!blob) return undefined
    const end = length === undefined ? blob.size : Math.min(blob.size, offset + length)
    return new Uint8Array(await blob.slice(offset, end).arrayBuffer())
  }

  async blob(path: string): Promise<Blob | undefined> {
    const file = await this.#file(path, false)
    return file ? await file.handle.getFile() : undefined
  }

  async stat(path: string): Promise<StoredItem | undefined> {
    const blob = (await this.blob(path)) as File | undefined
    return blob ? { path, size: blob.size, modifiedAt: blob.lastModified } : undefined
  }

  async list(prefix: string): Promise<StoredItem[]> {
    const directory = await this.#directory(validatePrefix(prefix), false)
    if (!directory) return []
    // Side by side: one after another, a start with some thousand cached files waited over a second for this.
    const files: Promise<StoredItem>[] = []
    const walk = async (current: FileSystemDirectoryHandle, base: string): Promise<void> => {
      for await (const [name, handle] of entriesOf(current)) {
        if (handle.kind === "directory") {
          await walk(handle as FileSystemDirectoryHandle, `${base}${name}/`)
        } else {
          const path = `${base}${name}`
          files.push((handle as FileSystemFileHandle).getFile().then(({ size, lastModified }) => ({ path, size, modifiedAt: lastModified })))
        }
      }
    }
    await walk(directory, prefix)
    return (await Promise.all(files)).sort((left, right) => (left.path < right.path ? -1 : 1))
  }

  async openWriter(path: string, options: { truncateTo?: number } = {}): Promise<ByteWriter> {
    const file = (await this.#file(path, true))!
    let committed = (await file.handle.getFile()).size
    if (options.truncateTo !== undefined && options.truncateTo < committed) committed = options.truncateTo
    if (!hasWritableStreams(file.handle)) return syncWriter(file.handle, committed)
    let writable: FileSystemWritableFileStream | undefined
    let written = 0
    let open = true
    const ensure = async () => {
      if (!open) throw new Error("Writer is closed")
      if (!writable) {
        writable = await file.handle.createWritable({ keepExistingData: true })
        await writable.truncate(committed)
        await writable.seek(committed)
      }
      return writable
    }
    const checkpoint = async () => {
      if (!open) throw new Error("Writer is closed")
      if (!writable) return
      await writable.close()
      writable = undefined
      committed += written
      written = 0
    }
    if (options.truncateTo !== undefined) {
      await ensure()
      await checkpoint()
    }
    return {
      get size() {
        return committed + written
      },
      async write(chunk) {
        const stream = await ensure()
        await stream.write(new Blob([chunk as Uint8Array<ArrayBuffer>]))
        written += chunk.length
      },
      checkpoint,
      async close() {
        await checkpoint()
        open = false
      },
      async abort() {
        open = false
        await writable?.abort().catch(() => {})
        writable = undefined
      },
    }
  }

  async rename(from: string, to: string): Promise<void> {
    const source = await this.#file(from, false)
    if (!source) throw new Error(`No file at ${from}`)
    const segments = validatePath(to)
    const parent = (await this.#directory(segments.slice(0, -1), true))!
    if (await moveOpfsFile(source.handle, parent, segments.at(-1)!)) return
    await this.write(to, await source.handle.getFile())
    await source.parent.removeEntry(source.name)
  }

  async remove(path: string): Promise<void> {
    const segments = validatePath(path)
    const parent = await this.#directory(segments.slice(0, -1), false)
    try {
      await parent?.removeEntry(segments.at(-1)!)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  async removePrefix(prefix: string): Promise<void> {
    const segments = validatePrefix(prefix)
    const parent = await this.#directory(segments.slice(0, -1), false)
    try {
      await parent?.removeEntry(segments.at(-1)!, { recursive: true })
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }
}
