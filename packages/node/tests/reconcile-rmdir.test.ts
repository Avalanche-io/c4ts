import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFS } from '../src/node-fs.js'
import { MemoryFS } from '../../core/src/memory-fs.js'
import type { FileSystem } from '../../core/src/filesystem.js'
import { joinPath, streamToBytes } from '../../core/src/filesystem.js'
import { MemoryStore } from '../../core/src/memory-store.js'
import { plan, apply, type ReconcilePlan } from '../../core/src/reconcile.js'
import { scan } from '../../core/src/scanner.js'

// reconcile removes a folder only when it is empty. A folder the target
// lacks that still holds anything (a file whose removal failed, or one the
// plan never removed) is kept and named in the result's errors. The rule
// lives in reconcile, so it holds for every filesystem: the same cases run
// over NodeFS on real folders and over MemoryFS.
//
// Through 1.0.26 apply's rmdir removed the folder with everything in it
// (`remove(path, { recursive: true })`). On NodeFS, where file removal
// failed (`recursive: undefined`, rejected by Node), that deleted files the
// result reported as not removed: the only copy of a file the store didn't
// hold, with an error saying its removal failed.
//
// The two filesystems still differ in one thing, which this change leaves
// alone: MemoryFS removes a file, and NodeFS doesn't. Where that changes
// the outcome, each backend's own result is pinned below, so a change to
// either is seen.

type Backend = { name: string; fs: FileSystem; root: () => Promise<string>; cleanup: () => Promise<void> }

let tmp = ''
const backends: Backend[] = [
  {
    name: 'NodeFS',
    fs: new NodeFS(),
    root: async () => (tmp = await mkdtemp(join(tmpdir(), 'c4ts-rmdir-'))),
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

async function write(fs: FileSystem, root: string, files: Record<string, string>, dirs: string[] = []) {
  await fs.mkdir(root, { recursive: true })
  for (const d of dirs) await fs.mkdir(joinPath(root, d), { recursive: true })
  for (const [rel, text] of Object.entries(files)) {
    const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
    if (parent) await fs.mkdir(joinPath(root, parent), { recursive: true })
    await fs.writeFile(joinPath(root, rel), new TextEncoder().encode(text))
  }
  return root
}

// Every path under root: files with their text, folders as "name/".
async function snapshot(fs: FileSystem, root: string, rel = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for await (const e of fs.readDir(rel ? joinPath(root, rel) : root)) {
    const p = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory) {
      out[p + '/'] = ''
      Object.assign(out, await snapshot(fs, root, p))
    } else {
      out[p] = new TextDecoder().decode(await streamToBytes(await fs.readFile(joinPath(root, p))))
    }
  }
  return out
}

async function exists(fs: FileSystem, path: string): Promise<boolean> {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

async function store(...texts: string[]): Promise<MemoryStore> {
  const s = new MemoryStore()
  for (const t of texts) await s.put(new TextEncoder().encode(t))
  return s
}

// An honest result: no error names a path that is gone.
async function errorsNameOnlyWhatIsThere(fs: FileSystem, root: string, errors: { path: string }[]) {
  for (const e of errors) expect(await exists(fs, joinPath(root, e.path)), `${e.path} is named in errors but gone`).toBe(true)
}

for (const b of backends) {
  describe(`reconcile removes only empty folders (${b.name})`, () => {
    afterEach(() => b.cleanup())

    it('a planned rmdir of a folder that still holds entries keeps it and names it', async () => {
      const root = await write(b.fs, await b.root(), { 'full/a.txt': 'a\n', 'full/sub/b.txt': 'b\n' })
      const before = await snapshot(b.fs, root)
      const p: ReconcilePlan = { operations: [{ type: 'rmdir', path: 'full' }], missing: [], skipped: [], directories: [] }
      const r = await apply(p, b.fs, root)
      expect(await snapshot(b.fs, root)).toEqual(before)
      expect(r.removed).toBe(0)
      expect(r.errors.map(e => [e.path, String(e.error.message)])).toEqual([['full', 'kept full: it still holds 2 entries']])
    })

    it('an empty folder the target lacks is removed', async () => {
      const top = await b.root()
      const target = await scan(b.fs, await write(b.fs, joinPath(top, 'after'), { 'keep.txt': 'keep\n' }))
      const root = await write(b.fs, joinPath(top, 'work'), { 'keep.txt': 'keep\n' }, ['empty'])
      const r = await apply(await plan(target, b.fs, root), b.fs, root)
      expect(r.errors).toEqual([])
      expect(await snapshot(b.fs, root)).toEqual({ 'keep.txt': 'keep\n' })
    })

    it('the ordinary case: a folder holding a file it could not remove is kept and named', async () => {
      const top = await b.root()
      const after = { 'keep.txt': 'keep\n', 'new.txt': 'new\n', 'edit.txt': 'v2\n' }
      const target = await scan(b.fs, await write(b.fs, joinPath(top, 'after'), after))
      const root = await write(b.fs, joinPath(top, 'work'), {
        'keep.txt': 'keep\n', 'edit.txt': 'v1\n', 'old.txt': 'old\n', 'sub/x.txt': 'x\n',
      })
      const s = await store(...Object.values(after))
      const r = await apply(await plan(target, b.fs, root, s), b.fs, root, s)
      await errorsNameOnlyWhatIsThere(b.fs, root, r.errors)
      const now = await snapshot(b.fs, root)
      expect([now['new.txt'], now['edit.txt']]).toEqual(['new\n', 'v2\n'])
      if (b.name === 'NodeFS') {
        // File removal fails on NodeFS, so sub/ still holds sub/x.txt.
        expect(now).toEqual({ ...after, 'old.txt': 'old\n', 'sub/': '', 'sub/x.txt': 'x\n' })
        expect(r.errors.map(e => e.path).sort()).toEqual(['old.txt', 'sub', 'sub/x.txt'])
        expect(String(r.errors.find(e => e.path === 'sub')!.error.message)).toBe('kept sub: it still holds 1 entry')
      } else {
        // MemoryFS removes files, so sub/ is empty when its rmdir runs.
        expect(now).toEqual(after)
        expect(r.errors).toEqual([])
      }
    })

    it('case (c) in a folder: the only copy of a file in a folder the target lacks', async () => {
      const top = await b.root()
      const target = await scan(b.fs, await write(b.fs, joinPath(top, 'after'), { 'keep.txt': 'keep\n' }))
      const root = await write(b.fs, joinPath(top, 'work'), { 'keep.txt': 'keep\n', 'old/only.txt': 'only copy\n' })
      const r = await apply(await plan(target, b.fs, root, new MemoryStore()), b.fs, root, new MemoryStore())
      await errorsNameOnlyWhatIsThere(b.fs, root, r.errors)
      if (b.name === 'NodeFS') {
        expect(await snapshot(b.fs, root)).toEqual({ 'keep.txt': 'keep\n', 'old/': '', 'old/only.txt': 'only copy\n' })
        expect(r.errors.map(e => e.path).sort()).toEqual(['old', 'old/only.txt'])
      } else {
        // MemoryFS removes the file itself (whether reconcile should remove
        // a file whose bytes nothing keeps is a separate, open question).
        expect(await snapshot(b.fs, root)).toEqual({ 'keep.txt': 'keep\n' })
        expect(r.errors).toEqual([])
      }
    })
  })
}
