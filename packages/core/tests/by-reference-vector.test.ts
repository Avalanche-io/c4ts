import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { Manifest, EMPTY_LISTING_ID, setFilterClock } from '../src/manifest.js'
import { merge, diff, applyPatch, patchDiff, setMergeClock } from '../src/diff.js'
import { encode } from '../src/encoder.js'
import { type Entry, createEntry, isDir } from '../src/entry.js'
import { C4Error } from '../src/errors.js'
import { identifyBytes } from '../src/id.js'
import { MemoryFS } from '../src/memory-fs.js'
import { MemoryStore } from '../src/memory-store.js'
import { pool } from '../src/pool.js'
import { verify } from '../src/verify.js'

// A folder given as one line (its C4 ID, nothing listed under it) is never
// taken for an empty one. The shared vector (fixtures/by-reference-vector,
// copied byte-identical from c4 core's c4m/testdata/by-reference-vector)
// says when a merge can do without what it holds, and gives the result, and
// when it must refuse, naming the folder. Every folder in its results is an
// input's, unchanged, or empty, so c4ts gives each merged.c4m byte for byte.
//
// Through 1.0.28 merge, filter, pool and verify left such a folder's files
// out, applyPatch took a patch's own children for all it holds, and diff
// reported its files added or removed.

const VECTOR = join(__dirname, 'fixtures', 'by-reference-vector')
const MERGE_VECTOR = join(__dirname, 'fixtures', 'merge-vector')
const CLOCK = new Date('2026-01-05T12:00:00Z')
const CASES = [
  'a-folder-down', 'base-both-changed', 'base-changed-side', 'base-listed-local-same', 'base-listed-remote-same',
  'base-local-unchanged', 'base-local-unchanged-emptied', 'base-remote-unchanged', 'base-remote-unchanged-emptied',
  'base-removed', 'base-removed-listed', 'both', 'emptied-by-both', 'emptied-one-line-other', 'local',
  'one-side-only', 'remote', 'same-both', 'same-local', 'same-remote',
]

const L = new Date('2021-03-04T11:06:00Z')
const R = new Date('2021-03-04T11:07:00Z')
const NULL_TIME = new Date(0)

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (e) {
    expect(e).toBeInstanceOf(C4Error)
    return (e as Error).message
  }
  throw new Error('no refusal')
}

/** A whole tree of files (each holding its own path), its folders stated. A path ending in / is a folder. */
async function tree(files: Record<string, Date>, folderTime: Date): Promise<Manifest> {
  const paths = new Set<string>()
  for (const f of Object.keys(files)) {
    paths.add(f)
    for (let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) paths.add(f.slice(0, i + 1))
  }
  const m = new Manifest()
  for (const p of [...paths].sort()) {
    const parts = p.replace(/\/$/, '').split('/')
    const depth = parts.length - 1
    if (p.endsWith('/')) {
      m.addEntry(createEntry({ name: parts[depth] + '/', depth, mode: 0o755, modeType: 'd', timestamp: folderTime }))
    } else {
      const c4id = await identifyBytes(new TextEncoder().encode(p))
      m.addEntry(createEntry({ name: parts[depth], depth, mode: 0o644, timestamp: files[p], size: p.length, c4id }))
    }
  }
  m.sortEntries()
  // Deepest first: a folder's size counts its children's finished lines.
  for (const dir of m.entries.filter(isDir).sort((a, b) => b.depth - a.depth)) {
    const listing = new Manifest()
    listing.entries = m.children(dir).map(e => ({ ...e, depth: 0 }))
    dir.c4id = await listing.computeC4ID()
    const level = new Manifest()
    level.entries = [{ ...dir, depth: 0 }, ...listing.entries.map(e => ({ ...e, depth: 1 }))]
    level.canonicalize()
    dir.size = level.entries[0].size
  }
  return m
}

/** Whether e, a folder of m, is given as one line: a C4 ID, nothing listed. */
function oneLine(m: Manifest, e: Entry): boolean {
  return isDir(e) && !!e.c4id && e.c4id.toString() !== EMPTY_LISTING_ID && m.children(e).length === 0
}

/** m one level deep: its top-level lines, folders by their C4 IDs. */
function oneLevel(m: Manifest): Manifest {
  const out = new Manifest()
  out.entries = m.entries.filter(e => e.depth === 0).map(e => ({ ...e }))
  return out
}

beforeAll(() => { setMergeClock(() => CLOCK); setFilterClock(() => CLOCK) })
afterAll(() => { setMergeClock(() => new Date()); setFilterClock(() => new Date()) })

describe('by-reference vector', () => {
  it('has every case', () => {
    expect(readdirSync(VECTOR).filter(d => d !== 'README.md').sort()).toEqual(CASES)
  })

  for (const name of CASES) {
    it(name, async () => {
      const text = (f: string) => {
        const p = join(VECTOR, name, f)
        return existsSync(p) ? readFileSync(p, 'utf8') : undefined
      }
      const read = (f: string) => Manifest.parse(text(f) ?? '')
      const [base, local, remote] = [await read('base.c4m'), await read('local.c4m'), await read('remote.c4m')]
      const refused = text('refused.txt')
      if (refused !== undefined) {
        expect(refusal(() => merge(base, local, remote))).toContain(`the folder ${refused.trimEnd()}, `)
        return
      }
      const r = merge(base, local, remote)
      expect(r.conflicts).toEqual([])
      expect(encode(r.merged)).toBe(text('merged.c4m'))
    })
  }
})

describe('merge keeps the time of a folder unchanged from any input', () => {
  it("remote-holds-more: the result is remote.c4m, byte for byte, either way round", async () => {
    const read = async (f: string) => Manifest.parse(readFileSync(join(MERGE_VECTOR, 'remote-holds-more', f), 'utf8'))
    const want = readFileSync(join(MERGE_VECTOR, 'remote-holds-more', 'remote.c4m'), 'utf8')
    const less = await read('local.c4m'), more = await read('remote.c4m')
    expect(encode(merge(new Manifest(), less, more).merged)).toBe(want)
    expect(encode(merge(new Manifest(), more, less).merged)).toBe(want)
  })

  it('a null time included', async () => {
    const less = await tree({ 'deep/x/a': L }, L)
    const more = await tree({ 'deep/x/a': L, 'deep/x/b': R }, NULL_TIME)
    expect(encode(merge(new Manifest(), less, more).merged)).toBe(encode(more))
    expect(encode(merge(new Manifest(), more, less).merged)).toBe(encode(more))
  })

  it('with a base, the side that changed the folder', async () => {
    const base = await tree({ 'd/a': L }, L)
    const changed = await tree({ 'd/a': L, 'd/b': R }, R)
    expect(encode(merge(base, changed, base).merged)).toBe(encode(changed))
    expect(encode(merge(base, base, changed).merged)).toBe(encode(changed))
  })

  it('and one no input holds takes the time of the merge', async () => {
    const { merged } = merge(new Manifest(), await tree({ 'd/a': L }, L), await tree({ 'd/b': L }, R))
    expect(merged.get('d/')!.timestamp).toEqual(CLOCK)
    expect(merged.get('d/')!.c4id).toBeNull()
  })
})

describe('a folder the merge empties is an empty folder', () => {
  it('beside one that was emptied, and in the folder above', async () => {
    const f = (...names: string[]) => tree(Object.fromEntries(['p/keep', ...names].map(n => [n, L])), L)
    const { merged, conflicts } = merge(await f('p/d/a', 'p/d/b'), await f('p/d/a'), await f('p/d/b'))
    expect(conflicts).toEqual([])
    expect([...merged].map(([p]) => p)).toEqual(['p/', 'p/keep', 'p/d/'])
    const d = merged.get('p/d/')!
    expect([d.size, d.c4id!.toString(), d.timestamp]).toEqual([0, EMPTY_LISTING_ID, CLOCK])
    expect(merged.get('p/')!.size).toBeGreaterThan(0) // known: every child's size is
  })
})

describe("one input's listing answers for another's one-line folder only when it is that listing", () => {
  it('not when it lists the folder in part, or edited under its old C4 ID', async () => {
    const ab = await tree({ 'd/a': L, 'd/b': L }, L)
    expect(encode(merge(new Manifest(), ab, oneLevel(ab)).merged)).toBe(encode(ab))
    const part = ab.copy()
    part.removeEntry(part.get('d/b')!)
    expect(refusal(() => merge(new Manifest(), part, oneLevel(ab)))).toContain('the folder d/, ')
    const edited = ab.copy() // the same sizes throughout
    edited.get('d/a')!.c4id = ab.get('d/b')!.c4id
    expect(refusal(() => merge(new Manifest(), edited, oneLevel(ab)))).toContain('the folder d/, ')
  })

  it("another input's full listing answers where one lists it in part", async () => {
    const ab = await tree({ 'd/a': L, 'd/b': L }, L), part = ab.copy()
    part.removeEntry(part.get('d/b')!)
    for (const [base, local] of [[ab, part], [part, ab]]) {
      const { merged, conflicts } = merge(base, local, oneLevel(ab))
      expect(conflicts).toEqual([])
      expect(merged.has('d/a')).toBe(true)
    }
  })

  // What a folder with a null C4 ID holds was never stated, so the folder
  // above it can't be taken as seen: refused where it matters, never a file
  // lost.
  it('not when the listing names a folder with a null C4 ID', async () => {
    const m = await tree({ 'd/x/a': L }, L)
    const d = m.get('d/')!
    m.get('d/x/')!.c4id = null // its size stays stated, and d/'s counts it
    const listing = new Manifest()
    listing.entries = m.children(d).map(e => ({ ...e, depth: 0 }))
    d.c4id = await listing.computeC4ID()
    d.size = -1
    m.canonicalize()
    for (const [local, remote] of [[oneLevel(m), m], [m, oneLevel(m)]]) {
      expect(refusal(() => merge(m, local, remote))).toContain('the folder d/, ')
      expect(encode(merge(new Manifest(), local, remote).merged)).toBe(encode(m))
    }
  })

  it('and the inputs are left as they were', async () => {
    const ab = await tree({ 'd/x/a': L, 'd/x/b': L }, L), one = oneLevel(ab)
    const before = [encode(ab), encode(one)]
    expect(encode(merge(one, one, ab).merged)).toBe(before[0])
    expect([encode(ab), encode(one)]).toEqual(before)
  })
})

// Every way three inputs can hold one folder (not at all, empty, or with any
// of two files, straight in it or a folder down), each listed or given as one
// line: the merge refuses, or its result describes what the merge of the
// listed inputs describes. Inputs that are all listed never refuse. As the Go
// reference's TestMergeRefusesOrAgreesWithTheListedInputs, with its counts.
describe('merge refuses, or agrees with the merge of the listed inputs', () => {
  it('over every such three inputs', async () => {
    const contents = new Map<string, Entry[]>() // a folder's C4 ID -> what is under it, from depth 0
    const whole = (m: Manifest): Manifest => {
      const out = new Manifest()
      for (const e of m.entries) {
        out.entries.push({ ...e })
        if (oneLine(m, e)) {
          for (const c of contents.get(e.c4id!.toString())!) out.entries.push({ ...c, depth: c.depth + e.depth + 1 })
        }
      }
      return out
    }
    const describes = (m: Manifest) =>
      [...whole(m)].map(([p, e]) => (isDir(e) ? p : `${p} ${e.c4id}`)).join('\n')

    let ran = 0, refused = 0
    for (const deep of [false, true]) {
      const dir = deep ? 'd/x/' : 'd/', depth = deep ? 2 : 1
      const states = [{ m: new Manifest(), listed: true }]
      for (const files of [[], ['a'], ['b'], ['a', 'b']]) {
        const m = await tree(Object.fromEntries([dir, ...files.map(f => dir + f)].map(p => [p, L])), L)
        states.push({ m, listed: true })
        m.entries.forEach((e, i) => {
          if (isDir(e)) contents.set(e.c4id!.toString(), m.entries.slice(i + 1).map(c => ({ ...c, depth: c.depth - e.depth - 1 })))
        })
        for (let cut = 0; cut < depth; cut++) { // one line at d/, and at d/x/
          const one = new Manifest()
          one.entries = m.entries.filter(e => e.depth <= cut).map(e => ({ ...e }))
          if (one.entries.length < m.entries.length) states.push({ m: one, listed: false })
        }
      }
      for (const b of [{ m: new Manifest(), listed: true }, ...states]) { // no base first
        for (const l of states) {
          for (const r of states) {
            const want = merge(whole(b.m), whole(l.m), whole(r.m))
            ran++
            let got
            try {
              got = merge(b.m, l.m, r.m)
            } catch (e) {
              if (!(e instanceof C4Error) || (b.listed && l.listed && r.listed)) throw e
              refused++
              continue
            }
            if (got.conflicts.length !== want.conflicts.length || describes(got.merged) !== describes(want.merged)) {
              expect.fail(`base:\n${encode(b.m)}\nlocal:\n${encode(l.m)}\nremote:\n${encode(r.m)}\n` +
                `merged:\n${encode(got.merged)}\ndescribes:\n${describes(got.merged)}\nwant:\n${describes(want.merged)}`)
            }
          }
        }
      }
    }
    expect({ ran, refused }).toEqual({ ran: 2448, refused: 1554 })
  })
})

describe('diff and a folder given as one line', () => {
  it('refuses two C4 IDs, naming the folder, whichever side is one line', async () => {
    const a = await tree({ 'p/sub/a': L }, L), b = await tree({ 'p/sub/a': L, 'p/sub/b': L }, R)
    const cut = (m: Manifest) => {
      const out = new Manifest()
      out.entries = m.entries.filter(e => e.depth < 2).map(e => ({ ...e }))
      return out
    }
    for (const [o, n] of [[a, cut(b)], [cut(a), b], [cut(a), cut(b)]]) {
      expect(refusal(() => diff(o, n))).toContain('the folder p/sub/ (C4 IDs c4')
    }
  })

  it('and a null C4 ID against one', async () => {
    const a = await tree({ 'sub/a': L }, L), unstated = a.copy()
    unstated.get('sub/')!.c4id = null
    expect(refusal(() => diff(oneLevel(a), unstated))).toContain('the folder sub/ ')
  })

  it('finds no difference in one C4 ID, whichever form, and still compares the rest', async () => {
    const a = await tree({ top: L, 'sub/x/a': L }, L), one = oneLevel(a)
    const none = { added: [], removed: [], modified: [] }
    for (const [o, n] of [[a, one], [one, a], [one, one], [a, a]]) expect(diff(o, n)).toEqual(none)
    const more = await tree({ top: L, 'sub/x/a': L, new: L }, L)
    expect(diff(one, more).added.map(x => x.path)).toEqual(['new'])
  })

  it('adds or removes one only one side has by its line', async () => {
    const one = oneLevel(await tree({ 'sub/a': L }, L))
    expect(diff(new Manifest(), one).added.map(x => x.path)).toEqual(['sub/'])
    expect(diff(one, new Manifest()).removed.map(x => x.path)).toEqual(['sub/'])
  })
})

describe('pool and verify and a folder given as one line', () => {
  it('refuse it, naming it, and pool writes nothing', async () => {
    const one = oneLevel(await tree({ top: L, 'sub/a': L }, L))
    const fs = new MemoryFS()
    await fs.mkdir('root', { recursive: true })
    await fs.writeFile('root/top', new TextEncoder().encode('top')) // sub/ is not on disk
    await expect(verify(one, fs, 'root')).rejects.toThrow('the folder sub/ (C4 ID c4')
    await expect(pool(one, 'out', fs, new MemoryStore())).rejects.toThrow('the folder sub/ (C4 ID c4')
    await expect(fs.stat('out')).rejects.toThrow()
  })
})

describe('a folder with a null C4 ID and nothing listed is not one of these', () => {
  it('merge and filter treat it as they did', async () => {
    const whole = await tree({ 'sub/a': L }, L)
    const unread = oneLevel(whole)
    unread.entries[0].c4id = null
    const { merged } = merge(new Manifest(), whole, unread)
    expect([...merged].map(([p]) => p)).toEqual(['sub/', 'sub/a'])
    expect(encode(unread.filter(p => p === 'sub/'))).toBe(encode(unread))
  })
})

describe('filter and a folder given as one line', () => {
  const selections: Array<[string, (path: string, e: Entry) => boolean]> = [
    ['everything', () => true],
    ['nothing', () => false],
    ['a name', p => p.endsWith('b')],
    ['the folder', p => p.startsWith('sub/')],
    ['a file inside it', p => p === 'sub/b'],
  ]
  for (const [name, predicate] of selections) {
    // filter takes a function, which can't be asked about what isn't listed.
    it(`selecting ${name} is refused, naming the folder`, async () => {
      const m = oneLevel(await tree({ top: L, 'sub/b': L }, L))
      expect(refusal(() => m.filter(predicate))).toContain('the folder sub/ (C4 ID c4')
    })
  }

  it('one a folder down is named by its full path', async () => {
    const m = await tree({ 'd/x/a': L, 'd/f': L }, L)
    m.entries = m.entries.filter(e => e.name !== 'a')
    m.invalidateIndex()
    expect(refusal(() => m.filter(p => p === 'd/f'))).toContain('the folder d/x/ ')
  })

  it('an empty folder is listed in full as it is', async () => {
    const m = await tree({ ab: L, 'e/x': L }, L)
    const empty = m.filter(p => p === 'ab' || p === 'e/') // e/ is left with nothing
    expect([...empty.filter(p => p.endsWith('b'))].map(([p]) => p)).toEqual(['ab'])
    expect(encode(empty.filter(() => true))).toBe(encode(empty))
  })
})

describe('applyPatch and a folder given as one line', () => {
  it('refuses a patch that lists something under it, naming it', async () => {
    const a = await tree({ 'sub/a': L }, L), b = await tree({ 'sub/a': L, 'sub/b': L }, R)
    const { patch } = await patchDiff(a, b)
    expect(encode(applyPatch(a, patch))).toBe(encode(b))
    expect(refusal(() => applyPatch(oneLevel(a), patch))).toContain('the folder sub/ (C4 ID c4')
  })

  it('adds, replaces and removes it by its line', async () => {
    const a = oneLevel(await tree({ 'sub/a': L }, L)), b = oneLevel(await tree({ 'sub/a': L, 'sub/b': L }, R))
    expect(encode(applyPatch(new Manifest(), a))).toBe(encode(a))
    expect(encode(applyPatch(a, b))).toBe(encode(b))
    expect(encode(applyPatch(a, a))).toBe('')
  })
})
