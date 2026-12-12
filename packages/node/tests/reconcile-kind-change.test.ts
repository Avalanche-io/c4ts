import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFS } from '../src/node-fs.js'
import { MemoryFS } from '../../core/src/memory-fs.js'
import type { FileSystem } from '../../core/src/filesystem.js'
import { joinPath, streamToBytes } from '../../core/src/filesystem.js'
import { MemoryStore } from '../../core/src/memory-store.js'
import { encode } from '../../core/src/encoder.js'
import { plan, apply } from '../../core/src/reconcile.js'
import { applyPatch, patchDiff } from '../../core/src/diff.js'
import { scan } from '../../core/src/scanner.js'

// reconcile turns a file into a folder of the same name, and a folder into a
// file. The order: a non-folder is removed just before a folder is made at
// its path, and a file is created just after the emptied folder at its path
// is removed. Nothing else moves.
//
// Through 1.0.26 the plan got both wrong:
// - file -> folder: it looked for the folder with its trailing slash
//   ("x/"), which NodeFS reads as absent when x is a file (ENOTDIR), so it
//   planned the mkdir alone, and removed the file last, after the mkdir and
//   the create under it had failed;
// - folder -> file: it planned a file removal of the folder and the create
//   before the folder's contents were removed, and never removed the folder
//   itself (its name matched the file's), so the create met the folder.
//
// The trees are the ones the Go reference's kind-change check uses: t0
// holds a file x and keep; t1 holds a folder x/ with y in it and the same
// keep, all at settled times. The plan order is pinned on both filesystems.
// Removing a file through NodeFS still fails (Node's rm rejects
// `recursive: undefined`; a separate, held change), so a round trip that
// removes a file is shown on MemoryFS; on NodeFS each such case pins that
// the destination is left as it was. Folder -> file with an empty folder
// removes no file, and round-trips on both.

type Backend = { name: string; fs: FileSystem; root: () => Promise<string>; cleanup: () => Promise<void> }

let tmp = ''
const backends: Backend[] = [
  {
    name: 'NodeFS',
    fs: new NodeFS(),
    root: async () => (tmp = await mkdtemp(join(tmpdir(), 'c4ts-kind-'))),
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

const FILE_TIME = new Date('2026-01-02T03:04:00Z')
const DIR_TIME = new Date('2025-01-01T01:01:00Z')

const T0 = { x: 'a file named x\n', keep: 'other\n' }
const T1 = { 'x/y': 'inside the folder x\n', keep: 'other\n' }

// A tree of files (and empty folders), every path at its settled time.
async function tree(fs: FileSystem, root: string, files: Record<string, string>, dirs: string[] = []) {
  await fs.mkdir(root, { recursive: true })
  const folders = new Set<string>(dirs)
  for (const rel of Object.keys(files)) {
    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'))
  }
  for (const d of [...folders].sort()) await fs.mkdir(joinPath(root, d), { recursive: true })
  for (const [rel, text] of Object.entries(files)) {
    await fs.writeFile(joinPath(root, rel), new TextEncoder().encode(text))
    await fs.setMeta!(joinPath(root, rel), { mtime: FILE_TIME })
  }
  for (const d of [...folders].sort().reverse()) await fs.setMeta!(joinPath(root, d), { mtime: DIR_TIME })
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

async function setup(b: Backend, start: Record<string, string>, target: Record<string, string>, startDirs: string[] = []) {
  const top = await b.root()
  const want = await scan(b.fs, await tree(b.fs, joinPath(top, 'target'), target))
  const root = await tree(b.fs, joinPath(top, 'work'), start, startDirs)
  const s = new MemoryStore()
  for (const t of Object.values(target)) await s.put(new TextEncoder().encode(t))
  return { want, root, s }
}

async function ops(b: Backend, start: Record<string, string>, target: Record<string, string>, startDirs: string[] = []) {
  const { want, root, s } = await setup(b, start, target, startDirs)
  return (await plan(want, b.fs, root, s)).operations.map(o => [o.type, o.path])
}

// One apply reaches the target: no errors, a scan equals it, keep untouched.
async function reaches(b: Backend, start: Record<string, string>, target: Record<string, string>, startDirs: string[] = []) {
  const { want, root, s } = await setup(b, start, target, startDirs)
  const keepBefore = await b.fs.stat(joinPath(root, 'keep'))
  const r = await apply(await plan(want, b.fs, root, s), b.fs, root, s)
  expect(r.errors.map(e => `${e.path}: ${e.error.message}`)).toEqual([])
  expect(encode(await scan(b.fs, root))).toBe(encode(want))
  expect((await b.fs.stat(joinPath(root, 'keep'))).mtime).toEqual(keepBefore.mtime)
  return root
}

// On NodeFS a file can't be removed: the destination is left as it was.
async function leftAsItWas(b: Backend, start: Record<string, string>, target: Record<string, string>) {
  const { want, root, s } = await setup(b, start, target)
  const before = await snapshot(b.fs, root)
  const r = await apply(await plan(want, b.fs, root, s), b.fs, root, s)
  expect(await snapshot(b.fs, root)).toEqual(before)
  expect(r.removed).toBe(0)
  expect(r.created).toBe(0)
  return r.errors.map(e => e.path)
}

for (const b of backends) {
  describe(`reconcile changes a name's kind in one run (${b.name})`, () => {
    afterEach(() => b.cleanup())

    it('plans the file removed before the folder is made', async () => {
      expect(await ops(b, T0, T1)).toEqual([['remove', 'x'], ['mkdir', 'x/'], ['create', 'x/y']])
    })

    it('plans the folder emptied and removed before the file is created', async () => {
      expect(await ops(b, T1, T0)).toEqual([['remove', 'x/y'], ['rmdir', 'x'], ['create', 'x']])
    })

    it('plans a deeper folder removed, deepest first, before the file is created', async () => {
      const start = { 'x/y': 'y\n', 'x/sub/z': 'z\n', keep: 'other\n' }
      const o = (await ops(b, start, T0)).map(([t, p]) => `${t} ${p}`)
      expect(o.indexOf('rmdir x')).toBeGreaterThan(o.indexOf('rmdir x/sub'))
      expect(o.indexOf('rmdir x')).toBeGreaterThan(o.indexOf('remove x/y'))
      expect(o.indexOf('rmdir x/sub')).toBeGreaterThan(o.indexOf('remove x/sub/z'))
      expect(o.indexOf('create x')).toBe(o.indexOf('rmdir x') + 1)
      expect(o.filter(l => l.endsWith(' x'))).toEqual(['rmdir x', 'create x'])
    })

    it('an empty folder becomes a file of the same name', async () => {
      expect(await ops(b, { keep: 'other\n' }, T0, ['x'])).toEqual([['rmdir', 'x'], ['create', 'x']])
      const root = await reaches(b, { keep: 'other\n' }, T0, ['x'])
      expect((await snapshot(b.fs, root)).x).toBe(T0.x)
    })

    it('a file becomes a folder of the same name', async () => {
      if (b.name === 'NodeFS') {
        expect(await leftAsItWas(b, T0, T1)).toContain('x')
        return
      }
      const root = await reaches(b, T0, T1)
      expect((await snapshot(b.fs, root))['x/y']).toBe(T1['x/y'])
    })

    it('a folder becomes a file of the same name', async () => {
      if (b.name === 'NodeFS') {
        expect(await leftAsItWas(b, T1, T0)).toContain('x/y')
        return
      }
      const root = await reaches(b, T1, T0)
      expect((await snapshot(b.fs, root)).x).toBe(T0.x)
    })

    it('a file becomes a folder while its bytes move to another name', async () => {
      const target = { 'x/y': 'inside the folder x\n', z: T0.x, keep: 'other\n' }
      const o = (await ops(b, T0, target)).map(([t, p]) => `${t} ${p}`)
      expect(o.indexOf('remove x')).toBe(o.indexOf('mkdir x/') - 1)
      expect(o).toContain('create z')
      if (b.name === 'MemoryFS') expect((await snapshot(b.fs, await reaches(b, T0, target))).z).toBe(T0.x)
    })

    it('a folder becomes the file that was inside it', async () => {
      const target = { x: T1['x/y'], keep: 'other\n' }
      expect(await ops(b, T1, target)).toEqual([['remove', 'x/y'], ['rmdir', 'x'], ['create', 'x']])
      if (b.name === 'MemoryFS') expect((await snapshot(b.fs, await reaches(b, T1, target))).x).toBe(T1['x/y'])
    })

    it('content the store lacks for a file at a folder\'s path refuses the run before anything changes', async () => {
      const top = await b.root()
      const want = await scan(b.fs, await tree(b.fs, joinPath(top, 'target'), T0))
      const root = await tree(b.fs, joinPath(top, 'work'), T1)
      const before = await snapshot(b.fs, root)
      const empty = new MemoryStore()
      const p = await plan(want, b.fs, root, empty)
      expect(p.missing).toHaveLength(1)
      await expect(apply(p, b.fs, root, empty)).rejects.toThrow(/x/)
      expect(await snapshot(b.fs, root)).toEqual(before)
    })

    it('an empty hidden folder becomes a hidden file of the same name', async () => {
      // The walk of what exists skips hidden names, so the folder is not
      // among the removals; it is still removed before the create.
      const top = await b.root()
      const want = await scan(b.fs, await tree(b.fs, joinPath(top, 'target'), { '.x': 'hidden\n', keep: 'other\n' }), { skipHidden: false })
      const root = await tree(b.fs, joinPath(top, 'work'), { keep: 'other\n' }, ['.x'])
      const s = new MemoryStore()
      await s.put(new TextEncoder().encode('hidden\n'))
      const p = await plan(want, b.fs, root, s)
      expect(p.operations.map(o => [o.type, o.path])).toEqual([['rmdir', '.x'], ['create', '.x']])
      const r = await apply(p, b.fs, root, s)
      expect(r.errors.map(e => `${e.path}: ${e.error.message}`)).toEqual([])
      expect(await snapshot(b.fs, root)).toEqual({ '.x': 'hidden\n', keep: 'other\n' })
    })

    it('a description naming one path both as a file and as a folder is refused, nothing changed', async () => {
      // t0 = {o, x as a file} with the patch from {o} to {o, x/ = {y}} applied:
      // the four entries c4ts reads from `cat t0.c4m; c4 diff tb.c4m t1.c4m`
      // written by the Go reference's CLI.
      const top = await b.root()
      const t0 = await scan(b.fs, await tree(b.fs, joinPath(top, 't0'), { o: 'o\n', x: T0.x }))
      const tb = await scan(b.fs, await tree(b.fs, joinPath(top, 'tb'), { o: 'o\n' }))
      const t1 = await scan(b.fs, await tree(b.fs, joinPath(top, 't1'), { o: 'o\n', 'x/y': T1['x/y'] }))
      const both = applyPatch(t0, (await patchDiff(tb, t1)).patch)
      expect([...both].map(([p]) => p)).toEqual(['o', 'x', 'x/', 'x/y'])
      const s = new MemoryStore()
      for (const t of [T0.x, T1['x/y'], 'o\n']) await s.put(new TextEncoder().encode(t))
      for (const [name, start] of [['folder', { o: 'o\n', 'x/y': T1['x/y'] }], ['file', { o: 'o\n', x: T0.x }]] as const) {
        const root = await tree(b.fs, joinPath(top, `onto-${name}`), start)
        const before = await snapshot(b.fs, root)
        await expect(plan(both, b.fs, root, s)).rejects.toThrow(
          'nothing was written or removed: 1 name is given both as a file and as a folder: x',
        )
        expect(await snapshot(b.fs, root)).toEqual(before)
      }
    })

    it('with no change of kind the plan keeps the released order', async () => {
      const start = { 'old/f': 'f\n', gone: 'g\n', keep: 'other\n' }
      const target = { 'new/n': 'n\n', add: 'a\n', keep: 'other\n' }
      expect(await ops(b, start, target)).toEqual([
        ['mkdir', 'new/'],
        ['create', 'add'],
        ['create', 'new/n'],
        ['remove', 'old/f'],
        ['remove', 'gone'],
        ['rmdir', 'old'],
      ])
    })
  })
}
