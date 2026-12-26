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

/** A whole tree of files (each holding its own path), its folders stated. A path ending in / is a folder. */
async function tree(files: string[], folderTime: Date): Promise<Manifest> {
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

describe("patchDiff's own patches pass the check", () => {
  it('for every pair of these trees, applied and as a chain', { timeout: 60_000 }, async () => {
    const shapes = [
      [], ['f'], ['d/'], ['d/a'], ['d/a', 'd/b'], ['d/b', 'f'], ['d/x/'], ['d/x/a'], ['d/x/a', 'd/x/b', 'd/a'],
      ['d/x/b', 'd/y/a'], ['d/x/y/z/a'], ['d/x/y/z/a', 'd/x/y/z/b', 'e/a'], ['e/a', 'e/x/a'], ['d', 'e/x/'], ['d/x', 'd/a'],
    ]
    const trees: Manifest[] = []
    for (const files of shapes) for (const time of [L, new Date(0)]) trees.push(await tree(files, time))
    let ran = 0
    for (const a of trees) {
      for (const b of trees) {
        const { oldID, patch } = await patchDiff(a, b)
        expect(encode(applyPatch(a, patch))).toBe(encode(b))
        if (a.entries.length > 0 && patch.entries.length > 0) {
          expect(encode(await Manifest.parse(`${encode(a)}${oldID}\n${encode(patch)}`))).toBe(encode(b))
        }
        ran++
      }
    }
    expect(ran).toBe(30 * 30)
  })
})
