/**
 * An origin private file system in memory, with sync access handles, so the
 * real SAH-pool VFS and `OpfsByteStore` run on it. `grow` is asked before a
 * file gets longer and throws as a browser would.
 */
import { vi } from "vitest"

const notFound = () => new DOMException("not found", "NotFoundError")

export class FakeOpfs {
  /** Called before a write that makes a file longer. */
  grow: (() => void) | undefined
  /**
   * Called before every write and resize. A small commit fits in the space
   * its files have, so `grow` alone may not see it.
   */
  write: (() => void) | undefined
  /** Thrown by `getDirectory()` while set. */
  refuse: Error | undefined
  /** Thrown when a sync access handle is asked for (the SAH pool) while set; other files still work. */
  refusePool: Error | undefined
  estimate = { usage: 0, quota: 1e12 }
  /** Whether files have writable streams, and can be moved: a Safari before 26 has no streams. */
  streams = true
  moves = false
  /** Writes end short at the end of the file instead of throwing. */
  short = false
  readonly root = new FakeDirectory("", this)

  /** Whether any file contains this text. */
  holds(text: string): boolean {
    const within = (directory: FakeDirectory): boolean =>
      Array.from(directory.children.values()).some((child) =>
        child instanceof FakeDirectory ? within(child) : Buffer.from(child.bytes).includes(text),
      )
    return within(this.root)
  }

  directories(from: FakeDirectory = this.root): FakeDirectory[] {
    return [from, ...Array.from(from.children.values()).flatMap((child) => (child instanceof FakeDirectory ? this.directories(child) : []))]
  }

  /** The same files on another disk. */
  copy(): FakeOpfs {
    const other = new FakeOpfs()
    const into = (from: FakeDirectory, to: FakeDirectory) => {
      for (const [name, child] of from.children) {
        if (child instanceof FakeDirectory) {
          const directory = new FakeDirectory(name, other)
          to.children.set(name, directory)
          into(child, directory)
        } else {
          const file = new FakeFile(name, other)
          file.bytes = child.bytes.slice()
          to.children.set(name, file)
        }
      }
    }
    into(this.root, other.root)
    return other
  }

  /** Make it the global `navigator.storage`, with the interfaces the openers look for. */
  install() {
    vi.stubGlobal("navigator", {
      storage: {
        getDirectory: async () => {
          if (this.refuse) throw this.refuse
          return this.root
        },
        estimate: async () => this.estimate,
      },
    })
    vi.stubGlobal("FileSystemHandle", class {})
    vi.stubGlobal("FileSystemDirectoryHandle", FakeDirectory)
    vi.stubGlobal("FileSystemFileHandle", FakeFile)
  }
}

class FakeFile {
  readonly kind = "file"
  bytes = new Uint8Array()
  move?: (to: FakeDirectory, name: string) => Promise<void>
  constructor(readonly name: string, private readonly fs: FakeOpfs) {
    if (!fs.streams) Object.assign(this, { createWritable: undefined })
    if (fs.moves) {
      this.move = async (to, next) => {
        for (const directory of fs.directories()) {
          for (const [at, child] of directory.children) if (child === this) directory.children.delete(at)
        }
        to.children.set(next, this)
      }
    }
  }

  async createSyncAccessHandle() {
    if (this.fs.refusePool) throw this.fs.refusePool
    return {
      getSize: () => this.bytes.length,
      flush: () => undefined,
      close: () => undefined,
      truncate: (size: number) => {
        this.fs.write?.()
        const next = new Uint8Array(size)
        next.set(this.bytes.subarray(0, size))
        this.bytes = next
      },
      read: (into: ArrayBufferView, { at = 0 } = {}) => {
        const part = this.bytes.subarray(at, at + into.byteLength)
        new Uint8Array(into.buffer, into.byteOffset, into.byteLength).set(part)
        return part.length
      },
      write: (from: ArrayBufferView, { at = 0 } = {}) => {
        const end = at + from.byteLength
        this.fs.write?.()
        if (end > this.bytes.length) {
          if (this.fs.short) return 0
          this.fs.grow?.()
          const next = new Uint8Array(end)
          next.set(this.bytes)
          this.bytes = next
        }
        this.bytes.set(new Uint8Array(from.buffer, from.byteOffset, from.byteLength), at)
        return from.byteLength
      },
    }
  }

  async getFile() {
    return new File([this.bytes], this.name)
  }

  async createWritable() {
    let data = new Uint8Array()
    return {
      write: async (blob: Blob) => {
        data = new Uint8Array(await blob.arrayBuffer())
      },
      close: async () => {
        this.bytes = data
      },
      abort: async () => undefined,
    }
  }
}

class FakeDirectory {
  readonly kind = "directory"
  readonly children = new Map<string, FakeDirectory | FakeFile>()
  constructor(readonly name: string, private readonly fs: FakeOpfs) {}

  async getDirectoryHandle(name: string, { create = false } = {}) {
    let child = this.children.get(name)
    if (!child && create) this.children.set(name, (child = new FakeDirectory(name, this.fs)))
    if (!(child instanceof FakeDirectory)) throw notFound()
    return child
  }
  async getFileHandle(name: string, { create = false } = {}) {
    let child = this.children.get(name)
    if (!child && create) this.children.set(name, (child = new FakeFile(name, this.fs)))
    if (!(child instanceof FakeFile)) throw notFound()
    return child
  }
  async removeEntry(name: string) {
    if (!this.children.delete(name)) throw notFound()
  }
  async *entries() {
    yield* Array.from(this.children)
  }
  [Symbol.asyncIterator]() {
    return this.entries()
  }
}
