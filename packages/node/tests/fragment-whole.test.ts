import { describe, it, expect, afterAll } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join as nativeJoin, posix } from 'node:path'
import { NodeFS } from '../src/node-fs.js'
import { Manifest } from '../../core/src/manifest.js'
import { MemoryFS } from '../../core/src/memory-fs.js'
import { MemoryStore } from '../../core/src/memory-store.js'
import { ObservableManifest } from '../../core/src/observable.js'
import { encode } from '../../core/src/encoder.js'
import { decode } from '../../core/src/decoder.js'
import { diff, merge, applyPatch, patchDiff } from '../../core/src/diff.js'
import { plan, apply } from '../../core/src/reconcile.js'
import { Workspace } from '../../core/src/workspace.js'
import { verify } from '../../core/src/verify.js'
import { pool } from '../../core/src/pool.js'
import { scan } from '../../core/src/scanner.js'
import type { FileSystem } from '../../core/src/filesystem.js'

// A fragment is never made to read as whole (c4ts fragment-1028).
//
// A c4m whose first line is a bare C4 ID is a fragment: a patch over a base
// kept elsewhere. It describes no tree by itself, and c4ts reads no store
// for the base, so nothing public may turn a fragment into a manifest that
// reads as whole, or apply one:
//   - encode/dumps write the base line first, so a fragment written out
//     parses back as the same fragment, which reconcile refuses;
//   - every public function that reads a manifest as a tree refuses one
//     whose base is set, naming the base: filter, merge, patchDiff, diff,
//     applyPatch, computeC4ID, canonical, canonicalize, the lookups (get,
//     has, getByName, entryPath, children, parent, root), files,
//     directories, iteration, duplicates, summary, verify, pool, and the
//     ObservableManifest wrappers over them; validate throws "fragment";
//   - the one way to make it whole is to parse the base's c4m followed by
//     the fragment: the chain's checkpoint is checked against the base.
// Through the 1.0.28 gate (eec7ad8) encode dropped the base line, and
// filter, merge and pool returned or wrote the section alone with no base;
// reconcile then made a folder that section, removing every file only the
// base held.

const A_FILES = { 'one.txt': '1', 'two.txt': '2', 'sub/s.txt': 's' }
const B_FILES = { 'one.txt': 'ONE', 'two.txt': '2', 'sub/s.txt': 's', 'sub/new.txt': 'n' }
const T = new Date(Date.UTC(2026, 0, 2, 9, 4, 0))

const temps: string[] = []
afterAll(async () => {
  for (const d of temps) await rm(d, { recursive: true, force: true })
})

// MemoryFS paths are '/'-separated on every platform; NodeFS takes the
// platform's own. Through c5da497 the MemoryFS world was built with the
// platform's join, so on Windows its paths were single names holding '\\'.
type Join = (...parts: string[]) => string

async function write(fs: FileSystem, root: string, files: Record<string, string>, join: Join): Promise<string> {
  await fs.mkdir(root, { recursive: true })
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel)
    await fs.mkdir(join(p, '..'), { recursive: true })
    await fs.writeFile(p, new TextEncoder().encode(text))
  }
  for (const rel of [...Object.keys(files), 'sub', '']) await fs.setMeta?.(join(root, rel), { mtime: T })
  return root
}

// The whole folder, as a scan states it: every path, size, mode and C4 ID.
const whole = async (fs: FileSystem, root: string) => encode(await scan(fs, root))

interface World {
  fs: FileSystem
  join: Join
  store: MemoryStore
  a: Manifest
  b: Manifest
  frag: Manifest
  text: string
  root: string
  fresh: (name: string) => Promise<string>
}

async function world(kind: 'NodeFS' | 'MemoryFS'): Promise<World> {
  const fs: FileSystem = kind === 'NodeFS' ? new NodeFS() : new MemoryFS()
  const join: Join = kind === 'NodeFS' ? nativeJoin : posix.join
  const root = kind === 'NodeFS' ? await mkdtemp(join(tmpdir(), 'c4ts-frag-')) : '/w'
  if (kind === 'NodeFS') temps.push(root)
  const store = new MemoryStore()
  const a = await scan(fs, await write(fs, join(root, 'A'), A_FILES, join), { store })
  const b = await scan(fs, await write(fs, join(root, 'B'), B_FILES, join), { store })
  const { oldID, patch } = await patchDiff(a, b)
  const text = `${oldID.toString()}\n${encode(patch)}`
  const frag = await Manifest.parse(text)
  expect(frag.base?.toString()).toBe((await a.computeC4ID()).toString())
  let n = 0
  const fresh = async () => write(fs, join(root, `dest${n++}`), A_FILES, join)
  return { fs, join, store, a, b, frag, text, root, fresh }
}

async function refused(run: () => unknown): Promise<string> {
  let result: unknown
  try {
    result = await run()
  } catch (e) {
    return String(e)
  }
  throw new Error(`no refusal: returned ${String(result)}`)
}

// The refusal names the base; given `what`, it is the guard at that entry
// point (named, and saying how to make the fragment whole), not one deeper
// down. reconcile's own refusal (unchanged) lists every problem at once.
const namesBase = (err: string, w: World, what = '') => {
  expect(err).toContain(`unresolved external base ${w.frag.base!.toString()}`)
  if (!what) return
  expect(err).toContain('make it whole first')
  expect(err).toContain(`${w.frag.base!.toString()}: ${what} can't use`)
}

async function reconcile(w: World, m: Manifest, dest: string) {
  return apply(await plan(m, w.fs, dest, w.store), w.fs, dest, w.store)
}

for (const kind of ['NodeFS', 'MemoryFS'] as const) {
  describe(`a fragment never reads as whole (${kind})`, () => {
    it('encode writes the base line first; parsing it back gives the same fragment', async () => {
      const w = await world(kind)
      for (const pretty of [false, true]) {
        const text = encode(w.frag, { pretty })
        expect(text.split('\n')[0]).toBe(w.frag.base!.toString())
        const again = await Manifest.parse(text)
        expect(again.base?.toString()).toBe(w.frag.base!.toString())
        expect(again.entries.length).toBe(w.frag.entries.length)
      }
      expect(w.frag.encode()).toBe(w.text)
    })

    it('encode, parse, then reconcile: refused, the folder unchanged', async () => {
      const w = await world(kind)
      const dest = await w.fresh('d')
      const before = await whole(w.fs, dest)
      const again = await Manifest.parse(w.frag.encode())
      const err = await refused(() => reconcile(w, again, dest))
      namesBase(err, w)
      // reconcile's own refusal, unchanged: its base check comes first and it
      // reads the lines past the iteration guard, naming every problem at once.
      expect(err).toContain('nothing was written or removed')
      expect(err).toContain('c4ts reads from no store')
      expect(await whole(w.fs, dest)).toBe(before)
    })

    it('filter refuses, naming the base; the folder is never touched', async () => {
      const w = await world(kind)
      const dest = await w.fresh('d')
      const before = await whole(w.fs, dest)
      namesBase(await refused(() => reconcile(w, w.frag.filter(() => true), dest)), w, 'filter')
      expect(await whole(w.fs, dest)).toBe(before)
    })

    it('merge refuses a fragment in any place; the folder is never touched', async () => {
      const w = await world(kind)
      const dest = await w.fresh('d')
      const before = await whole(w.fs, dest)
      for (const args of [[w.a, w.a, w.frag], [w.frag, w.a, w.b], [w.a, w.frag, w.b]] as const) {
        namesBase(await refused(() => reconcile(w, merge(args[0], args[1], args[2]).merged, dest)), w, 'merge')
      }
      expect(await whole(w.fs, dest)).toBe(before)
    })

    it('pool refuses, writing nothing; no checkout can follow', async () => {
      const w = await world(kind)
      const out = w.join(w.root, 'pool')
      namesBase(await refused(() => pool(w.frag, out, w.fs, w.store)), w, 'pool')
      await expect(w.fs.stat(out)).rejects.toThrow()
    })

    it('Workspace.checkout of the fragment is refused, the folder unchanged', async () => {
      const w = await world(kind)
      const dest = await w.fresh('d')
      const before = await whole(w.fs, dest)
      const err = await refused(() => new Workspace(dest, w.fs, w.store).checkout(w.frag))
      namesBase(err, w)
      expect(err).toContain('c4ts reads from no store')
      expect(await whole(w.fs, dest)).toBe(before)
    })

    it('applyPatch refuses a patch naming a base, onto any state, even its own', async () => {
      const w = await world(kind)
      for (const onto of [w.a, w.b, new Manifest()]) {
        const err = await refused(() => applyPatch(onto, w.frag))
        expect(err).toContain(`the patch names base ${w.frag.base!.toString()}`)
        expect(err).toContain("applyPatch can't check")
        expect(err).toContain('make it whole first')
      }
      namesBase(await refused(() => applyPatch(w.frag, w.a)), w, 'applyPatch')
    })

    it("parsing the base's c4m followed by the fragment makes it whole: B, and reconcile makes the folder B", async () => {
      const w = await world(kind)
      const made = await Manifest.parse(w.a.encode() + w.text)
      expect(made.base).toBe(null)
      expect((await made.computeC4ID()).toString()).toBe((await w.b.computeC4ID()).toString())
      const dest = await w.fresh('d')
      await reconcile(w, made, dest)
      const got = await scan(w.fs, dest)
      expect([...got.files()].map(([p, e]) => [p, e.c4id?.toString()])).toEqual(
        [...w.b.files()].map(([p, e]) => [p, e.c4id?.toString()]),
      )
    })

    it('the base chain onto the wrong state is refused by its checkpoint, naming both C4 IDs', async () => {
      const w = await world(kind)
      const err = await refused(() => Manifest.parse(w.b.encode() + w.text))
      expect(err).toContain('patch ID does not match prior content')
      expect(err).toContain(`it names ${w.frag.base!.toString()}`) // the base the patch names
      expect(err).toContain(`the sections before it make ${(await w.b.computeC4ID()).toString()}`) // the state given
    })
  })
}

// Every public reader of a manifest as a tree, with the name its refusal gives.
const READERS: Record<string, [string, (m: Manifest, w: World) => unknown]> = {
  iteration: ['iteration', m => [...m]],
  'iteration (for of)': ['iteration', m => { for (const _ of m) void _ }],
  computeC4ID: ['computeC4ID', m => m.computeC4ID()],
  canonical: ['canonical', m => m.canonical()],
  canonicalize: ['canonicalize', m => m.copy().canonicalize()],
  get: ['get', m => m.get('two.txt')],
  has: ['has', m => m.has('two.txt')],
  getByName: ['getByName', m => m.getByName('two.txt')],
  entryPath: ['entryPath', m => m.entryPath(m.entries[0])],
  children: ['children', m => m.children(m.entries.find(e => e.name === 'sub/')!)],
  parent: ['parent', m => m.parent(m.entries[0])],
  root: ['root', m => m.root()],
  files: ['files', m => m.files()],
  directories: ['directories', m => m.directories()],
  filter: ['filter', m => m.filter(() => true)],
  duplicates: ['duplicates', m => m.duplicates()],
  summary: ['summary', m => m.summary()],
  'diff (old)': ['diff', (m, w) => diff(m, w.b)],
  'diff (new)': ['diff', (m, w) => diff(w.a, m)],
  'patchDiff (old)': ['patchDiff', (m, w) => patchDiff(m, w.b)],
  'patchDiff (new)': ['patchDiff', (m, w) => patchDiff(w.a, m)],
  'merge (base)': ['merge', (m, w) => merge(m, w.a, w.b)],
  'merge (local)': ['merge', (m, w) => merge(w.a, m, w.b)],
  'merge (remote)': ['merge', (m, w) => merge(w.a, w.a, m)],
  verify: ['verify', (m, w) => verify(m, w.fs, w.join(w.root, 'B'))],
  pool: ['pool', (m, w) => pool(m, w.join(w.root, 'pool2'), w.fs, w.store)],
  'ObservableManifest.computeC4ID': ['computeC4ID', m => new ObservableManifest(m).computeC4ID()],
  'ObservableManifest.has': ['has', m => new ObservableManifest(m).has('two.txt')],
  'ObservableManifest.filter': ['filter', m => new ObservableManifest(m).filter(() => true)],
  'ObservableManifest.summary': ['summary', m => new ObservableManifest(m).summary()],
  'Workspace.diffFromCurrent': ['diff', async (m, w) => {
    const dest = await w.fresh('ws')
    const ws = new Workspace(dest, w.fs, w.store)
    ;(ws as unknown as { currentManifest: Manifest }).currentManifest = m
    return ws.diffFromCurrent()
  }],
}

describe('every public reader of a manifest as a tree refuses a fragment, naming the base and itself', () => {
  for (const [name, [what, call]] of Object.entries(READERS)) {
    it(name, async () => {
      const w = await world('MemoryFS')
      namesBase(await refused(() => call(w.frag, w)), w, what)
      await call(w.b, w) // a whole manifest is still read
    })
  }

  it('validate says "fragment", never valid', async () => {
    const w = await world('MemoryFS')
    const err = await refused(() => w.frag.validate())
    expect(err).toContain(`fragment: a patch over base ${w.frag.base!.toString()}`)
    w.b.validate()
  })

  // Lines-level, and so open to a fragment: entries (its lines), copy,
  // hasNullValues, sortEntries, addEntry, removeEntry, invalidateIndex. None
  // gives a line a path or reads the lines as a tree.
  it('what a fragment may still do: parse, encode, its base, copy, its lines', async () => {
    const w = await world('MemoryFS')
    expect(w.frag.copy().base?.toString()).toBe(w.frag.base!.toString())
    expect(w.frag.entries.map(e => e.name)).toEqual(['one.txt', 'sub/', 'new.txt'])
    expect(w.frag.hasNullValues()).toBe(false)
    const sorted = w.frag.copy()
    sorted.sortEntries()
    expect(sorted.entries.length).toBe(3)
    expect((await Manifest.parse(w.frag.encode())).base?.toString()).toBe(w.frag.base!.toString())
  })
})

// A c4m holding CR is refused, as core refuses it ("line N: CR (0x0D) not
// allowed"), whether every line ends CRLF, one line holds only CR, or only
// the last line ends CR. The texts are built here, so this runs alike on
// every platform. Through the 1.0.28 gate a line holding only CR was
// skipped as blank, and the rest was read.
describe('a c4m holding CR is refused, naming the line', () => {
  it('a fragment, a whole c4m and a base followed by a fragment', async () => {
    const w = await world('MemoryFS')
    const texts = { fragment: w.text, whole: w.a.encode(), chain: w.a.encode() + w.text }
    for (const [name, text] of Object.entries(texts)) {
      const lines = text.split('\n').length - 1
      const forms: Record<string, [string, number]> = {
        CRLF: [text.replace(/\n/g, '\r\n'), 1],
        'a line holding only CR': [text.replace('\n', '\n\r\n'), 2],
        'CR on the last line only': [text.replace(/\n$/, '\r\n'), lines],
      }
      for (const [form, [crText, line]] of Object.entries(forms)) {
        for (const read of [decode, Manifest.parse]) {
          const err = await refused(() => read(crText))
          expect(err, `${name}, ${form}`).toContain(`line ${line}: CR (0x0D) not allowed`)
        }
      }
    }
  })
})
