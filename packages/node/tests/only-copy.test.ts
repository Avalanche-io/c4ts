import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, rm, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFS } from '../src/node-fs.js'
import { MemoryFS } from '../../core/src/memory-fs.js'
import type { FileSystem } from '../../core/src/filesystem.js'
import { joinPath, streamToBytes } from '../../core/src/filesystem.js'
import { MemoryStore } from '../../core/src/memory-store.js'
import type { Store } from '../../core/src/store.js'
import { plan, apply } from '../../core/src/reconcile.js'
import { scan } from '../../core/src/scanner.js'
import { identifyBytes, type C4ID } from '../../core/src/id.js'
import { Workspace } from '../../core/src/workspace.js'

// No reconcile loses a file's bytes unless the caller says so for that call.
// A file's bytes are lost when apply removes it or writes other bytes over
// it and its C4 ID is among none of the target's files, or when it can't be
// read (the same meaning the Go reference's c4 patch gives "lost"). With a
// store, apply puts those bytes in it and reads them back before its first
// change; with none, it refuses before any change, naming them, unless
// withoutKeeping is set. Moving bytes between names (a rename, swap,
// renumber or rotation) loses none. The same cases run over NodeFS on real
// folders and over MemoryFS.
//
// Through 1.0.27 apply kept nothing: on MemoryFS a removed or overwritten
// file's bytes were gone; on NodeFS a file removal always failed (Node
// rejected `recursive: undefined`), and an overwrite lost the old bytes.

type Backend = { name: string; fs: FileSystem; root: () => Promise<string>; cleanup: () => Promise<void> }

let tmp = ''
const backends: Backend[] = [
  {
    name: 'NodeFS',
    fs: new NodeFS(),
    root: async () => (tmp = await mkdtemp(join(tmpdir(), 'c4ts-only-copy-'))),
    cleanup: async () => {
      if (tmp) await rm(tmp, { recursive: true, force: true })
      tmp = ''
    },
  },
  {
    name: 'MemoryFS',
    fs: new MemoryFS(),
    root: async () => `run-${Math.random().toString(36).slice(2)}`,
    cleanup: async () => {},
  },
]

const enc = new TextEncoder()
const dec = new TextDecoder()

async function write(fs: FileSystem, root: string, files: Record<string, string>) {
  await fs.mkdir(root, { recursive: true })
  for (const [rel, text] of Object.entries(files)) {
    await fs.writeFile(joinPath(root, rel), enc.encode(text))
  }
  return root
}

async function read(fs: FileSystem, root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for await (const e of fs.readDir(root)) {
    if (e.isDirectory) continue
    out[e.name] = dec.decode(await streamToBytes(await fs.readFile(joinPath(root, e.name))))
  }
  return out
}

// A target scanned from a tree written beside the destination, with its
// content in a store.
async function target(fs: FileSystem, root: string, files: Record<string, string>, store?: Store) {
  const dir = await write(fs, joinPath(root, 'T'), files)
  const m = await scan(fs, dir)
  if (store) for (const text of Object.values(files)) await store.put(enc.encode(text))
  return m
}

const idOf = (text: string): Promise<C4ID> => identifyBytes(enc.encode(text))

for (const b of backends) {
  describe(`${b.name}: no file's only copy is lost unless the caller says so`, () => {
    afterEach(() => b.cleanup())

    it('with no store, a run that would lose bytes is refused before any change, naming them', async () => {
      const root = await b.root()
      const m = await target(b.fs, root, { a: 'same\n' })
      const D = await write(b.fs, joinPath(root, 'D'), { a: 'same\n', b: 'old-b\n', extra: 'mine\n' })
      const p = await plan(m, b.fs, D)
      const err = await apply(p, b.fs, D).then(() => null, e => e)
      expect(String(err?.message)).toContain('b')
      expect(String(err?.message)).toContain('extra')
      expect(String(err?.message)).toContain('withoutKeeping')
      expect(await read(b.fs, D)).toEqual({ a: 'same\n', b: 'old-b\n', extra: 'mine\n' })
    })

    it('with no store and withoutKeeping, it goes on', async () => {
      const root = await b.root()
      const m = await target(b.fs, root, { a: 'same\n' })
      const D = await write(b.fs, joinPath(root, 'D'), { a: 'same\n', b: 'old-b\n', extra: 'mine\n' })
      const p = await plan(m, b.fs, D)
      const r = await apply(p, b.fs, D, undefined, { withoutKeeping: true })
      expect(r.errors).toEqual([])
      expect(await read(b.fs, D)).toEqual({ a: 'same\n' })
    })

    // With no store apply writes no file, so bytes count as kept only where
    // a file already the target's holds them: a duplicate's removal goes
    // on; a rename, whose new name can't be written, is refused.
    it('with no store, removing a duplicate the target keeps goes on; a rename is refused', async () => {
      const root = await b.root()
      const m = await target(b.fs, root, { a: 'same\n' })
      const D = await write(b.fs, joinPath(root, 'D'), { a: 'same\n', twin: 'same\n' })
      const r = await apply(await plan(m, b.fs, D), b.fs, D)
      expect(r.errors).toEqual([])
      expect(await read(b.fs, D)).toEqual({ a: 'same\n' })

      const m2 = await target(b.fs, joinPath(root, 'R'), { y: 'X\n' })
      const D2 = await write(b.fs, joinPath(root, 'D2'), { x: 'X\n' })
      await expect(apply(await plan(m2, b.fs, D2), b.fs, D2)).rejects.toThrow('no store was given')
      expect(await read(b.fs, D2)).toEqual({ x: 'X\n' })
    })

    // c4ts reads a file's content only from a store, so with no store a run
    // that would write a file (a create or an overwrite) is refused before
    // any change, saying no store was given and naming each entry: nothing
    // is written and nothing reported done. Content absent from a store
    // that was given is "missing content". Through 1.0.27 a no-store run
    // wrote no file and reported the creates and updates done, errors 0.
    it('with no store, a run that would write a file is refused, saying no store was given, even under withoutKeeping', async () => {
      const root = await b.root()
      const m = await target(b.fs, root, { a: 'same\n', b: 'new-b\n', c: 'new-c\n' })
      const D = await write(b.fs, joinPath(root, 'D'), { a: 'same\n', b: 'old-b\n' })
      for (const opts of [{}, { withoutKeeping: true }]) {
        const p = await plan(m, b.fs, D)
        const err = await apply(p, b.fs, D, undefined, opts).then(() => null, e => e)
        expect(String(err?.message)).toContain('no store was given')
        expect(String(err?.message)).not.toContain('missing content')
        expect(String(err?.message)).toContain('b:')
        expect(String(err?.message)).toContain('c:')
        expect(await read(b.fs, D)).toEqual({ a: 'same\n', b: 'old-b\n' })
      }
      // A store that was given and lacks the content: "missing content".
      const empty = new MemoryStore()
      const err = await apply(await plan(m, b.fs, D, empty), b.fs, D, empty).then(() => null, e => e)
      expect(String(err?.message)).toContain('missing content')
      expect(await read(b.fs, D)).toEqual({ a: 'same\n', b: 'old-b\n' })
    })

    it('with no store, a run where every file is already right goes on, doing nothing', async () => {
      const root = await b.root()
      const m = await target(b.fs, root, { a: 'same\n', b: 'kept\n' })
      const D = await write(b.fs, joinPath(root, 'D'), { a: 'same\n', b: 'kept\n' })
      const r = await apply(await plan(m, b.fs, D), b.fs, D)
      expect(r.errors).toEqual([])
      expect([r.created, r.updated, r.removed]).toEqual([0, 0, 0])
      expect(await read(b.fs, D)).toEqual({ a: 'same\n', b: 'kept\n' })
    })

    it('with a store, the lost bytes are kept in it before the first change', async () => {
      const root = await b.root()
      const store = new MemoryStore()
      const m = await target(b.fs, root, { a: 'same\n', b: 'new-b\n' }, store)
      const D = await write(b.fs, joinPath(root, 'D'), { a: 'same\n', b: 'old-b\n', extra: 'mine\n' })
      const p = await plan(m, b.fs, D, store)
      const r = await apply(p, b.fs, D, store)
      expect(r.errors).toEqual([])
      expect(await read(b.fs, D)).toEqual({ a: 'same\n', b: 'new-b\n' })
      expect(await store.has(await idOf('old-b\n'))).toBe(true)
      expect(await store.has(await idOf('mine\n'))).toBe(true)
    })

    it('a store that takes the bytes and cannot give them back refuses the run before any change', async () => {
      const root = await b.root()
      const inner = new MemoryStore()
      const m = await target(b.fs, root, { a: 'same\n', b: 'new-b\n' }, inner)
      const oldB = (await idOf('old-b\n')).toString()
      const lossy: Store = {
        has: id => inner.has(id),
        put: data => inner.put(data),
        get: async id => {
          if (id.toString() === oldB) throw new Error('not readable')
          return inner.get(id)
        },
      }
      const D = await write(b.fs, joinPath(root, 'D'), { a: 'same\n', b: 'old-b\n' })
      const p = await plan(m, b.fs, D, lossy)
      await expect(apply(p, b.fs, D, lossy)).rejects.toThrow('b')
      expect(await read(b.fs, D)).toEqual({ a: 'same\n', b: 'old-b\n' })
    })

    for (const c of [
      { name: 'a rename', prior: { x: 'X\n' }, want: { y: 'X\n' } },
      { name: 'a swap', prior: { x: 'X\n', y: 'Y\n' }, want: { x: 'Y\n', y: 'X\n' } },
      { name: 'a renumber', prior: { 'f.0001': 'F1\n', 'f.0002': 'F2\n', 'f.0003': 'F3\n' }, want: { 'f.0002': 'F1\n', 'f.0003': 'F2\n', 'f.0004': 'F3\n' } },
      { name: 'a rotation', prior: { a: 'A\n', b: 'B\n', c: 'C\n' }, want: { a: 'C\n', b: 'A\n', c: 'B\n' } },
    ]) {
      it(`${c.name} loses nothing, and goes on`, async () => {
        const root = await b.root()
        const store = new MemoryStore()
        const m = await target(b.fs, root, c.want, store)
        const D = await write(b.fs, joinPath(root, 'D'), c.prior)
        const p = await plan(m, b.fs, D, store)
        const r = await apply(p, b.fs, D, store)
        expect(r.errors).toEqual([])
        expect(await read(b.fs, D)).toEqual(c.want)
      })
    }

    it('Workspace.checkout keeps the lost bytes in its store', async () => {
      const root = await b.root()
      const store = new MemoryStore()
      const m = await target(b.fs, root, { a: 'same\n' }, store)
      const D = await write(b.fs, joinPath(root, 'D'), { a: 'same\n', extra: 'mine\n' })
      const ws = new Workspace(D, b.fs, store)
      await ws.checkout(m)
      expect(await store.has(await idOf('mine\n'))).toBe(true)
    })
  })
}

describe('NodeFS: an unreadable file is lost, since nothing says where else its bytes are', () => {
  afterEach(() => backends[0].cleanup())
  it.skipIf(process.platform === 'win32')('refuses, naming it, with a store or without', async () => {
    const b = backends[0]
    const root = await b.root()
    const store = new MemoryStore()
    const m = await target(b.fs, root, { x: 'Y\n', y: 'X\n' }, store)
    const D = await write(b.fs, joinPath(root, 'D'), { x: 'X\n', y: 'Y\n' })
    const p = await plan(m, b.fs, D, store)
    await chmod(join(D, 'y'), 0o000)
    try {
      await expect(apply(p, b.fs, D, store)).rejects.toThrow('y')
      await expect(apply(p, b.fs, D)).rejects.toThrow('y')
    } finally {
      await chmod(join(D, 'y'), 0o644)
    }
    expect(await read(b.fs, D)).toEqual({ x: 'X\n', y: 'Y\n' })
  })
})
