import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { Manifest } from '../src/manifest.js'
import { merge, setMergeClock, type MergeConflict } from '../src/diff.js'
import { encode } from '../src/encoder.js'
import { type Entry, isDir } from '../src/entry.js'

// The shared merge vector (fixtures/merge-vector, copied byte-identical
// from c4 core's c4m/testdata/merge-vector): two inputs per case, and what
// core's Merge gives with the merge clock at 2026-01-05T12:00:00Z.
//
// c4ts merges synchronously and hashes asynchronously, so a folder the
// merge changes has a null C4 ID, and a null size when a folder under it
// changed too, by design, as filter's do; materialising the result and
// scanning it states them. This test holds c4ts to core on everything
// else, byte for byte, and computes each null asynchronously from c4ts's
// own result, requiring it to equal core's.
//
// Through 1.0.26 c4ts's merge reported a folder both sides touched as a
// conflict and dropped its line, leaving its children at their depth under
// another folder or none (the nested case's deep/x/b.txt read back as
// same/b.txt); it reported no file-and-folder clash; and it dropped both
// versions of a file with two contents.

const VECTOR = join(__dirname, 'fixtures', 'merge-vector')
const CLOCK = new Date('2026-01-05T12:00:00Z')

const cases = readdirSync(VECTOR).filter(d => existsSync(join(VECTOR, d, 'local.c4m'))).sort()

function conflictLines(conflicts: MergeConflict[]): string {
  const lines = conflicts.map(c => `${c.path} local=${c.local?.name ?? '-'} remote=${c.remote?.name ?? '-'}`).sort()
  return lines.length ? lines.join('\n') + '\n' : ''
}

function children(entries: Entry[], dir: Entry): Entry[] {
  const out: Entry[] = []
  const i = entries.indexOf(dir)
  for (let j = i + 1; j < entries.length && entries[j].depth > dir.depth; j++) {
    if (entries[j].depth === dir.depth + 1) out.push(entries[j])
  }
  return out
}

function subtree(entries: Entry[], dir: Entry): Entry[] {
  const i = entries.indexOf(dir)
  let j = i + 1
  while (j < entries.length && entries[j].depth > dir.depth) j++
  return entries.slice(i, j)
}

// Fills each null folder size and C4 ID in m from what m holds under the
// folder, deepest first: what materialising and scanning would state.
async function stateNulls(m: Manifest): Promise<void> {
  const dirs = m.entries.filter(isDir).sort((a, b) => b.depth - a.depth)
  for (const dir of dirs) {
    if (!(dir.size >= 0)) {
      const sub = new Manifest()
      sub.entries = subtree(m.entries, dir).map(e => ({ ...e, depth: e.depth - dir.depth }))
      sub.canonicalize()
      dir.size = sub.entries[0].size
    }
    if (dir.c4id === null) {
      const listing = new Manifest()
      listing.entries = children(m.entries, dir).map(e => ({ ...e, depth: 0 }))
      dir.c4id = await listing.computeC4ID()
    }
  }
}

describe('merge vector', () => {
  beforeAll(() => setMergeClock(() => CLOCK))
  afterAll(() => setMergeClock(() => new Date()))

  it('has every case', () => {
    expect(cases).toEqual(['content', 'flat-add', 'folder-both-add', 'kind-deep', 'kind-dir-file', 'kind-file-dir', 'nested', 'null-id', 'null-id-hardlink', 'null-id-swapped', 'remote-holds-more'])
  })

  for (const name of cases) {
    it(`${name}: core's merged.c4m and conflicts.txt, each null stated from c4ts's own result`, async () => {
      const read = (f: string) => readFileSync(join(VECTOR, name, f), 'utf8')
      const r = merge(await Manifest.parse(''), await Manifest.parse(read('local.c4m')), await Manifest.parse(read('remote.c4m')))

      expect(conflictLines(r.conflicts)).toBe(read('conflicts.txt'))

      // A null only where the merge changed a folder: exactly the folders
      // core's result dates at the merge's time.
      const want = await Manifest.parse(read('merged.c4m'))
      const changedInCore = [...want].filter(([, e]) => isDir(e) && e.timestamp.getTime() === CLOCK.getTime()).map(([p]) => p).sort()
      const nullInC4ts = [...r.merged].filter(([, e]) => isDir(e) && e.c4id === null).map(([p]) => p).sort()
      expect(nullInC4ts).toEqual(changedInCore)

      const stated = r.merged.copy()
      await stateNulls(stated)
      expect(encode(stated)).toBe(read('merged.c4m'))
    })
  }
})
