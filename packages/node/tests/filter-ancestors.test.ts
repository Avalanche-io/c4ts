import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFS } from '../src/node-fs.js'
import { MemoryFS } from '../../core/src/memory-fs.js'
import type { FileSystem } from '../../core/src/filesystem.js'
import { joinPath } from '../../core/src/filesystem.js'
import { MemoryStore } from '../../core/src/memory-store.js'
import { Manifest, setFilterClock } from '../../core/src/manifest.js'
import { encode } from '../../core/src/encoder.js'
import { isDir, type Entry } from '../../core/src/entry.js'
import { plan, apply } from '../../core/src/reconcile.js'
import { scan } from '../../core/src/scanner.js'

// Manifest.filter gives the c4m of the filesystem holding what it selects:
// every selected entry and every folder above one, each the source's line.
// An unchanged folder keeps its line; a folder the filter changes takes the
// time of the call. filter is synchronous and c4ts hashes asynchronously,
// so a changed folder's C4 ID is null, and its size is null when a folder
// under it changed too; materialising the result and scanning it states
// them. The Go reference and c4py derive them in the filter.
//
// Through 1.0.26 filter kept only the selected entries, at their depths,
// with none of the folders above them, so the encoded text read back at
// other paths: under a file, under no folder, or (a predicate keeping a
// folder and a deeper file) silently under that folder.
//
// fixtures/filter-ancestors-vector is what the Go reference's filters
// (c4 #257) write for one tree, with the clock fixed; its README and
// gen_test.go.txt say how it was made.

// Windows can't hold POSIX modes, so a NodeFS scan there doesn't read
// Go's modes; as in the other vector tests, that one comparison is skipped.
const win = process.platform === 'win32'
const VEC = join(__dirname, '..', '..', 'core', 'tests', 'fixtures', 'filter-ancestors-vector')
const CLOCK = new Date('2026-12-12T10:00:00Z')
const CONTENT: Record<string, string> = {
  'top.txt': 't\n', 'sub/gone.txt': 'g\n', 'sub/mid.txt': 'm\n', 'sub/deep/leaf.txt': 'l\n', 'sub/deep/other.txt': 'o\n',
}

const read = async (name: string) => Manifest.parse(await readFile(join(VEC, name + '.c4m'), 'utf8'))

const prefix = (p: string) => (path: string) => path.startsWith(p)
const named = (test: (name: string, e: Entry) => boolean) => (_: string, e: Entry) => test(e.name, e)
const SELECTIONS: Array<[string, (path: string, e: Entry) => boolean]> = [
  ['prefix-sub', prefix('sub/')],
  ['prefix-sub-deep', prefix('sub/deep/')],
  ['prefix-sub-deep-leaf', prefix('sub/deep/leaf.txt')],
  ['prefix-top', prefix('top.txt')],
  ['path-all-txt', named((n, e) => !isDir(e) && n.endsWith('.txt'))],
  ['path-leaf', named(n => n === 'leaf.txt')],
  ['path-mid', named(n => n === 'mid.txt')],
  ['path-deep', named(n => n === 'deep/')],
  // sub/ keeps all its children, but deep/ under it changed: sub/ changed too.
  ['path-not-o', named((n, e) => !isDir(e) && !n.startsWith('o'))],
]

// Which folders, in each result, the filter can't state: [null C4 ID, null size].
const NULLS: Record<string, Array<[string, boolean]>> = {
  'prefix-sub': [],
  'prefix-sub-deep': [['sub/', false]],
  'prefix-sub-deep-leaf': [['sub/', true], ['sub/deep/', false]],
  'prefix-top': [],
  'path-all-txt': [],
  'path-leaf': [['sub/', true], ['sub/deep/', false]],
  'path-mid': [['sub/', false]],
  'path-deep': [['sub/', false]],
  'path-not-o': [['sub/', true], ['sub/deep/', false]],
}

const withClock = () => {
  setFilterClock(() => new Date(CLOCK.getTime() + 300))
}
afterEach(() => setFilterClock(() => new Date()))

const paths = (m: Manifest) => [...m].map(([p]) => p).sort()

describe('Manifest.filter keeps every folder above what it selects', () => {
  for (const [name, pred] of SELECTIONS) {
    it(`${name}: reads back where meant, and every non-null field is Go's`, async () => {
      withClock()
      const src = await read('source')
      const go = await read(name)
      const r = src.filter(pred)
      expect(paths(r)).toEqual(paths(go))
      expect(paths(await Manifest.parse(encode(r)))).toEqual(paths(go))
      const goAt = new Map([...go])
      const nulls = new Map(NULLS[name])
      for (const [p, e] of r) {
        const g = goAt.get(p)!
        expect([e.name, e.depth, e.mode, e.timestamp.getTime()], p).toEqual([g.name, g.depth, g.mode, g.timestamp.getTime()])
        if (nulls.has(p)) {
          expect(e.c4id, `${p} C4 ID`).toBeNull()
          if (nulls.get(p)) expect(e.size, `${p} size`).toBe(-1)
          else expect(e.size, `${p} size`).toBe(g.size)
        } else {
          expect(e.c4id?.toString(), `${p} C4 ID`).toBe(g.c4id?.toString())
          expect(e.size, `${p} size`).toBe(g.size)
        }
      }
    })
  }

  it('a predicate keeping a folder and a deeper file reads back where meant', async () => {
    // Through 1.0.26 this kept sub/ at depth 0 and leaf.txt at depth 2,
    // written four spaces in under sub/: it read back as sub/leaf.txt.
    withClock()
    const r = (await read('source')).filter((p) => p === 'sub/' || p.endsWith('/leaf.txt'))
    expect(paths(await Manifest.parse(encode(r)))).toEqual(['sub/', 'sub/deep/', 'sub/deep/leaf.txt'])
  })

  it('selecting nothing is empty, and the source is unchanged', async () => {
    const src = await read('source')
    const before = encode(src)
    expect(src.filter(() => false).entries).toEqual([])
    src.filter(prefix('sub/deep/leaf.txt'))
    expect(encode(src)).toBe(before)
  })

  it('the clock is read once', async () => {
    let t = CLOCK.getTime()
    setFilterClock(() => new Date((t += 1000)))
    const r = (await read('source')).filter(named(n => n === 'leaf.txt'))
    const at = new Map([...r])
    expect(at.get('sub/')!.timestamp.getTime()).toBe(at.get('sub/deep/')!.timestamp.getTime())
  })
})

// Materialised and rescanned, the result is a scan of a real folder holding
// exactly the kept files, and that is what the Go reference wrote: the null
// fields are the only difference.
type Backend = { name: string; fs: () => FileSystem; root: () => Promise<string>; cleanup: () => Promise<void> }
let tmp = ''
const backends: Backend[] = [
  {
    name: 'NodeFS',
    fs: () => new NodeFS(),
    root: async () => (tmp = await mkdtemp(join(tmpdir(), 'c4ts-filter-'))),
    cleanup: async () => { if (tmp) await rm(tmp, { recursive: true, force: true }); tmp = '' },
  },
  { name: 'MemoryFS', fs: () => new MemoryFS(), root: async () => `run-${Math.random().toString(36).slice(2)}`, cleanup: async () => {} },
]

for (const b of backends) {
  describe(`filter's result, materialised and rescanned (${b.name})`, () => {
    afterEach(() => b.cleanup())
    for (const [name, pred] of SELECTIONS) {
      it(`${name}: equals a scan of the kept files, and Go's text`, async () => {
        withClock()
        const fs = b.fs()
        const top = await b.root()
        const r = (await read('source')).filter(pred)
        const store = new MemoryStore()
        for (const t of Object.values(CONTENT)) await store.put(new TextEncoder().encode(t))
        const dest = joinPath(top, 'dest')
        await fs.mkdir(dest, { recursive: true })
        const res = await apply(await plan(r, fs, dest, store), fs, dest, store)
        expect(res.errors.map(e => `${e.path}: ${e.error.message}`)).toEqual([])
        const rescan = encode(await scan(fs, dest))

        // A real folder holding exactly the kept files, each folder at the
        // time the result states.
        const real = joinPath(top, 'real')
        await fs.mkdir(real, { recursive: true })
        for (const [p, e] of r) {
          if (isDir(e)) await fs.mkdir(joinPath(real, p), { recursive: true })
          else {
            await fs.writeFile(joinPath(real, p), new TextEncoder().encode(CONTENT[p]))
            await fs.setMeta!(joinPath(real, p), { mtime: e.timestamp })
          }
        }
        for (const [p, e] of [...r].reverse()) if (isDir(e)) await fs.setMeta!(joinPath(real, p), { mtime: e.timestamp })
        expect(rescan).toBe(encode(await scan(fs, real)))
        if (!(win && b.name === 'NodeFS')) expect(rescan).toBe(await readFile(join(VEC, name + '.c4m'), 'utf8'))
      })
    }
  })
}
