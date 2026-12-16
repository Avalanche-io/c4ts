import { describe, it, expect } from 'vitest'
import { posix } from 'node:path'
import { Manifest } from '../../core/src/manifest.js'
import { MemoryFS } from '../../core/src/memory-fs.js'
import { MemoryStore } from '../../core/src/memory-store.js'
import { encode } from '../../core/src/encoder.js'
import { patchDiff } from '../../core/src/diff.js'
import { plan, apply } from '../../core/src/reconcile.js'
import { scan } from '../../core/src/scanner.js'

// patchDiff never compares a folder it can't look inside.
//
// A folder line with no children listed carries the folder by reference: its
// listing lives under its C4 ID, in a store c4ts doesn't read (`c4 cat <ID>`
// writes a description in that one-level form). patchDiff compares the
// children of a folder both sides hold, so through 1.0.27 such a
// folder was compared as if it were empty: A one-level against B whole gave
// a patch that removed the subfolder's unchanged file (A plus it was neither
// A nor B), and A whole against its own one-level form gave a patch that
// removed a file. Now it refuses, naming each such folder, when both sides
// hold the folder and they are not the same folder by reference. A folder
// only one side holds is added or removed whole, by its line.
//
// Trees are scanned from MemoryFS ('/' paths on every platform); a one-level
// form is the scan's top-level lines, as `c4 cat` writes them.

const A_FILES = { 'one.txt': 'a', 'two.txt': 't', 'sub/s.txt': 's' }
const B_FILES = { 'one.txt': 'changed', 'two.txt': 't', 'sub/s.txt': 's', 'sub/new.txt': 'n' }
const T = new Date(Date.UTC(2026, 0, 1))

async function world() {
  const fs = new MemoryFS()
  const store = new MemoryStore()
  const make = async (root: string, files: Record<string, string>) => {
    for (const [rel, text] of Object.entries(files)) {
      const p = posix.join(root, rel)
      await fs.mkdir(posix.dirname(p), { recursive: true })
      await fs.writeFile(p, new TextEncoder().encode(text))
    }
    for (const rel of [...Object.keys(files), 'sub', '']) await fs.setMeta?.(posix.join(root, rel), { mtime: T })
    return scan(fs, root, { store })
  }
  const a = await make('/A', A_FILES)
  const b = await make('/B', B_FILES)
  const oneLevel = (m: Manifest) => {
    const r = new Manifest()
    r.entries = m.entries.filter(e => e.depth === 0).map(e => ({ ...e }))
    return r
  }
  return { fs, store, a, b, a1: oneLevel(a), b1: oneLevel(b) }
}

async function refused(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
  } catch (e) {
    return String(e)
  }
  throw new Error('no refusal')
}

describe('patchDiff and a folder carried by reference', () => {
  for (const [o, n] of [['a1', 'b'], ['a', 'b1'], ['a1', 'b1'], ['a', 'a1'], ['a1', 'a']] as const) {
    it(`${o} -> ${n} is refused, naming the folder`, async () => {
      const w = await world()
      const err = await refused(() => patchDiff(w[o], w[n]))
      expect(err).toContain('carried by reference')
      expect(err).toContain('  sub/: c4')
    })
  }

  it('a folder nobody listed (no ID, a size not 0) is named as such', async () => {
    const w = await world()
    w.a1.entries.find(e => e.name === 'sub/')!.c4id = null
    const err = await refused(() => patchDiff(w.a1, w.b))
    expect(err).toContain('sub/: no C4 ID, size unknown')
  })

  it('the same folder by reference on both sides needs no look inside', async () => {
    const w = await world()
    expect((await patchDiff(w.a1, w.a1)).patch.entries).toEqual([])
  })

  it('a folder by reference only one side holds is written by its line', async () => {
    const w = await world()
    const gone = new Manifest()
    gone.entries = w.a1.entries.filter(e => e.name !== 'sub/').map(e => ({ ...e }))
    expect((await patchDiff(w.a1, gone)).patch.entries.map(e => e.name)).toEqual(['sub/'])
    expect((await patchDiff(gone, w.a1)).patch.entries.map(e => e.name)).toEqual(['sub/'])
  })

  it('whole sides still diff, and A plus the patch reconciles a copy of A to B', async () => {
    const w = await world()
    const { oldID, patch } = await patchDiff(w.a, w.b)
    const made = await Manifest.parse(w.a.encode() + `${oldID.toString()}\n${encode(patch)}`)
    expect((await made.computeC4ID()).toString()).toBe((await w.b.computeC4ID()).toString())
    const dest = '/dest'
    await w.fs.mkdir(dest, { recursive: true })
    await apply(await plan(made, w.fs, dest, w.store), w.fs, dest, w.store)
    const got = await scan(w.fs, dest)
    expect([...got.files()].map(([p, e]) => [p, e.c4id?.toString()])).toEqual(
      [...w.b.files()].map(([p, e]) => [p, e.c4id?.toString()]),
    )
  })
})
