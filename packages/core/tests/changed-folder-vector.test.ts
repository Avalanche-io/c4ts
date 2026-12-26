import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { Manifest } from '../src/manifest.js'
import { decode, loads } from '../src/decoder.js'
import { applyPatch, patchDiff } from '../src/diff.js'
import { encode } from '../src/encoder.js'
import { createEntry, isDir } from '../src/entry.js'
import { InvalidEntryError } from '../src/errors.js'
import { identifyBytes } from '../src/id.js'

// A folder line a patch adds or changes, with entries under it, states the
// size and C4 ID of what the folder holds once the patch is applied. One that
// doesn't is refused, naming the folder, and never derived again. The shared
// vector (fixtures/changed-folder-vector, copied byte-identical from c4
// core's c4m/testdata/changed-folder-vector) is held to by every reader.
// Through 1.0.28 c4ts applied such a patch.

const VECTOR = join(__dirname, 'fixtures', 'changed-folder-vector')
const CASES = ['added-wrong-id', 'added-wrong-size', 'null-size', 'right', 'wrong-id', 'wrong-id-below', 'wrong-size']
const L = new Date('2021-03-04T11:06:00Z')
const R = new Date('2021-03-04T11:07:00Z')

describe('changed-folder vector', () => {
  it('has every case', () => {
    expect(readdirSync(VECTOR).filter(d => d !== 'README.md').sort()).toEqual(CASES)
  })

  for (const name of CASES) {
    it(name, async () => {
      const read = (f: string) => readFileSync(join(VECTOR, name, f), 'utf8')
      const chain = read('chain.c4m')
      if (!existsSync(join(VECTOR, name, 'refused.txt'))) {
        expect(encode(await Manifest.parse(chain))).toBe(read('resolved.c4m'))
        return
      }
      for (const reader of [decode, loads, (t: string) => Manifest.parse(t)]) {
        const err = await reader(chain).then(() => null, e => e)
        expect(err).toBeInstanceOf(InvalidEntryError)
        expect(err.message).toContain(`the folder ${read('refused.txt').trimEnd()} states `)
      }
    })
  }
})

/**
 * A whole tree of files (each holding its own path), its folders stated. A
 * path ending in / is a folder. A folder at a depth `unstated` gives a size
 * for has a null C4 ID and that size (0 when it holds nothing).
 */
async function tree(files: string[], folderTime: Date, unstated?: (depth: number) => number | undefined): Promise<Manifest> {
  const paths = new Set<string>()
  for (const f of files) {
    paths.add(f)
    for (let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) paths.add(f.slice(0, i + 1))
  }
  const m = new Manifest()
  for (const p of [...paths].sort()) {
    const parts = p.replace(/\/$/, '').split('/'), depth = parts.length - 1
    m.addEntry(p.endsWith('/')
      ? createEntry({ name: parts[depth] + '/', depth, mode: 0o755, modeType: 'd', timestamp: folderTime })
      : createEntry({ name: parts[depth], depth, mode: 0o644, timestamp: L, size: p.length, c4id: await identifyBytes(new TextEncoder().encode(p)) }))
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
    const size = unstated?.(dir.depth)
    if (size === undefined) continue
    dir.c4id = null
    if (listing.entries.length > 0) dir.size = size
  }
  return m
}

describe('applyPatch checks the folder lines a patch adds or changes', () => {
  const sides = async () => {
    const a = await tree(['p/sub/a'], L), b = await tree(['p/sub/a', 'p/sub/b'], R)
    return { a, b, patch: (await patchDiff(a, b)).patch }
  }
  const refusal = (run: () => unknown): string => {
    try {
      run()
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidEntryError)
      return (e as Error).message
    }
    throw new Error('no refusal')
  }

  it('refuses a wrong size, naming the folder and both sizes, and changes neither argument', async () => {
    const { a, patch } = await sides()
    const sub = patch.get('p/sub/')!, right = sub.size
    sub.size++
    const before = [encode(a), encode(patch)]
    expect(refusal(() => applyPatch(a, patch))).toContain(`the folder p/sub/ states size ${right + 1}; what it holds after the patch gives size ${right}`)
    expect([encode(a), encode(patch)]).toEqual(before)
  })

  it('refuses a wrong C4 ID, naming the folder and the C4 ID it states, and no other', async () => {
    const { a, b, patch } = await sides()
    const wrong = a.get('p/sub/')!.c4id!, right = b.get('p/sub/')!.c4id!
    patch.get('p/sub/')!.c4id = wrong
    const message = refusal(() => applyPatch(a, patch))
    expect(message).toContain(`the folder p/sub/ states C4 ID ${wrong}`)
    expect(message).not.toContain(right.toString())
    expect(message.match(/c4[1-9A-HJ-NP-Za-km-z]{88}/g)).toHaveLength(1)
  })

  it("doesn't check a line with a null C4 ID", async () => {
    const { a, b, patch } = await sides()
    for (const p of ['p/', 'p/sub/']) {
      patch.get(p)!.c4id = null
      patch.get(p)!.size = 12345
    }
    expect([...applyPatch(a, patch)].map(([p]) => p)).toEqual([...b].map(([p]) => p))
  })

  it("doesn't check a line restated byte for byte", async () => {
    const { a, b, patch } = await sides()
    for (const p of ['p/', 'p/sub/']) Object.assign(patch.get(p)!, a.get(p)!)
    const out = applyPatch(a, patch)
    expect([...out].map(([p]) => p)).toEqual([...b].map(([p]) => p))
    expect(out.get('p/sub/')).toEqual(a.get('p/sub/'))
  })
})

// The patch says the folder is another one and nothing of how it differs, so
// the children the base lists would sit under a line naming others. Through
// 1.0.28 c4ts kept them there. The Go reference refuses it too.
describe('a patch that gives a listed folder another C4 ID with nothing under it', () => {
  const sides = async () => {
    const a = await tree(['p/sub/a', 'p/f'], L), b = await tree(['p/sub/a', 'p/sub/b', 'p/f'], R)
    const { oldID, patch } = await patchDiff(a, b)
    patch.removeEntry(patch.get('p/sub/b')!)
    Object.assign(patch.get('p/sub/')!, b.get('p/sub/')!, { depth: 1 })
    return { a, b, oldID, patch }
  }

  it('is refused, naming the folder and both C4 IDs, by applyPatch and every reader', async () => {
    const { a, b, oldID, patch } = await sides()
    const says = `p/sub/ is restated by the C4 ID ${b.get('p/sub/')!.c4id} with nothing listed under it, ` +
      `where the state lists the children of ${a.get('p/sub/')!.c4id}`
    expect(() => applyPatch(a, patch)).toThrow(InvalidEntryError)
    expect(() => applyPatch(a, patch)).toThrow(says)
    const chain = `${encode(a)}${oldID}\n${encode(patch)}`
    for (const reader of [decode, loads, (t: string) => Manifest.parse(t)]) await expect(reader(chain)).rejects.toThrow(says)
  })

  it('is applied where the C4 ID is the same, either is null, or the base lists nothing', async () => {
    const { a, b, patch } = await sides()
    const line = patch.get('p/sub/')!
    patch.get('p/')!.c4id = null // p/'s own line isn't what this is about
    const was = a.get('p/sub/')!, id = b.get('p/sub/')!.c4id
    line.c4id = was.c4id // a new time alone
    expect(applyPatch(a, patch).get('p/sub/')!.timestamp).toEqual(R)
    line.c4id = null
    expect(applyPatch(a, patch).has('p/sub/a')).toBe(true)
    line.c4id = id
    const unstated = a.copy()
    unstated.get('p/sub/')!.c4id = null
    expect(applyPatch(unstated, patch).get('p/sub/')!.c4id!.equals(id!)).toBe(true)
    const oneLine = a.copy()
    oneLine.entries = oneLine.entries.filter(e => e.depth < 2)
    oneLine.invalidateIndex()
    expect(applyPatch(oneLine, patch).get('p/sub/')!.c4id!.equals(id!)).toBe(true)
  })
})

// Through 1.0.28 patchDiff left out the line of a folder that changed only
// below. The shared changeset vector holds that shape after another folder's
// line; here it is the patch's first line, where what changed was written
// under no folder.
describe("patchDiff writes a folder's line when only what is under it changed", () => {
  it("first in the patch: core's text, byte for byte, which applied gives the new tree", async () => {
    const read = (f: string) => readFileSync(join(__dirname, 'fixtures', 'unchanged-folder-line', f), 'utf8')
    const a = await Manifest.parse(read('old.c4m')), b = await Manifest.parse(read('new.c4m'))
    const { oldID, patch } = await patchDiff(a, b)
    expect(`${oldID}\n${encode(patch)}`).toBe(read('diff.c4m'))
    expect(encode(applyPatch(a, patch))).toBe(read('new.c4m'))
    expect(encode(await Manifest.parse(read('old.c4m') + read('diff.c4m')))).toBe(read('new.c4m'))
  })
})

describe("patchDiff's own patches pass the check", () => {
  it('for every pair of these trees, applied and as a chain', { timeout: 60_000 }, async () => {
    const shapes = [
      [], ['f'], ['d/'], ['d/a'], ['d/a', 'd/b'], ['d/b', 'f'], ['d/x/'], ['d/x/a'], ['d/x/a', 'd/x/b', 'd/a'],
      ['d/x/b', 'd/y/a'], ['d/x/y/z/a'], ['d/x/y/z/a', 'd/x/y/z/b', 'e/a'], ['e/a', 'e/x/a'], ['d', 'e/x/'], ['d/x', 'd/a'],
    ]
    const trees: Manifest[] = []
    for (const files of shapes) for (const time of [L, new Date(0)]) trees.push(await tree(files, time))
    expect(await sweep(trees)).toBe(30 * 30)
  })

  // A folder's line is then often the same on both sides of a change under it.
  it('and where folders at one level or every level have null C4 IDs, and null or equal sizes', { timeout: 60_000 }, async () => {
    const shapes = [['d/'], ['d/a'], ['d/b'], ['d/a', 'e/x/a'], ['d/x/a', 'e/a'], ['d/x/a', 'd/x/b', 'e/b'], ['d/x/b', 'd/y/a', 'f'], ['d/x/y/a', 'd/x/a', 'e/x/b']]
    const unstated: Array<(depth: number) => number | undefined> = [
      () => undefined, () => -1, () => 40, depth => (depth === 0 ? 40 : undefined), depth => (depth === 1 ? 40 : undefined),
      depth => (depth === 1 ? -1 : undefined),
    ]
    const trees: Manifest[] = []
    for (const files of shapes) for (const u of unstated) trees.push(await tree(files, L, u))
    expect(await sweep(trees)).toBe(48 * 48)
  })
})

/** Checks patchDiff's patch between every two of trees, applied and as a chain; gives how many it checked. */
async function sweep(trees: Manifest[]): Promise<number> {
  let ran = 0
  for (const a of trees) {
    for (const b of trees) {
      const { oldID, patch } = await patchDiff(a, b)
      const want = encode(b), chain = `${encode(a)}${oldID}\n${encode(patch)}`
      expect(encode(applyPatch(a, patch)), chain).toBe(want)
      if (a.entries.length > 0 && patch.entries.length > 0) expect(encode(await Manifest.parse(chain)), chain).toBe(want)
      ran++
    }
  }
  return ran
}
