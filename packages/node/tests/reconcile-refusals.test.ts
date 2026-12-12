import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NodeFS } from '../src/node-fs.js'
import { Manifest } from '../../core/src/manifest.js'
import { MemoryStore } from '../../core/src/memory-store.js'
import { plan, apply } from '../../core/src/reconcile.js'
import { Workspace } from '../../core/src/workspace.js'
import { scan } from '../../core/src/scanner.js'

// reconcile, on a real folder through NodeFS, removes a file only when the
// description, read in full, says the folder that holds it is complete.
// Anything it can't read in full stops the run before the first change,
// and it throws rather than return a result listing errors:
//   - a c4m naming an external base (c4ts reads no store for it);
//   - a folder line with a C4 ID and no children listed (carried by
//     reference), or with no ID and an unknown size (never listed);
//   - content to write that the store doesn't hold (each ID and path).
// Through 1.0.26 each of these planned removals of files the description
// keeps; none ran only because NodeFS.remove passed `recursive: undefined`,
// which every Node rejects, so no removal through reconcile ever happened.
// The last two tests need removal to work.

const VECTOR = fileURLToPath(new URL('../../core/tests/fixtures/chain-base-vector/', import.meta.url))
const fs = new NodeFS()
let dir = ''
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = ''
})

async function write(root: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel)
    await mkdir(join(p, '..'), { recursive: true })
    await writeFile(p, text)
  }
  return root
}

async function snapshot(root: string, at = root): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const e of await readdir(at, { withFileTypes: true })) {
    const p = join(at, e.name)
    if (e.isDirectory()) Object.assign(out, await snapshot(root, p))
    else if (!e.name.startsWith('.c4-')) out[relative(root, p)] = await readFile(p, 'utf8')
  }
  return out
}

async function fill(store: MemoryStore, files: Record<string, string>): Promise<void> {
  for (const text of Object.values(files)) await store.put(new TextEncoder().encode(text))
}

// Runs plan then apply. A refusal must be a throw from plan or apply
// itself: a result that lists errors is NOT a refusal, so it is returned
// for the caller to check, never turned into a throw here.
async function reconcile(m: Manifest, root: string, store: MemoryStore) {
  const p = await plan(m, fs, root, store)
  return apply(p, fs, root, store)
}

// Expect the call to throw; a returned result fails the test.
async function refused(run: () => Promise<unknown>): Promise<string> {
  let result: unknown
  try {
    result = await run()
  } catch (e) {
    return String(e)
  }
  throw new Error(`no refusal: returned ${JSON.stringify(result)}`)
}

const T2 = { 'in.txt': 'in\n', 'a.txt': 'a\n', 'b.txt': 'b\n' }

describe('reconcile on NodeFS refuses what it cannot read in full', () => {
  for (const name of ['d1.c4m', 'chain2.c4m']) {
    it(`refuses ${name} (a base), keeping in.txt`, async () => {
      dir = await mkdtemp(join(tmpdir(), 'c4ts-base-'))
      const root = await write(join(dir, 'work'), T2)
      const base = (await readFile(join(VECTOR, 'base-id.txt'), 'utf8')).trim()
      const text = await readFile(join(VECTOR, name), 'utf8')
      const before = await snapshot(root)
      const why = await refused(async () => reconcile(await Manifest.parse(text), root, new MemoryStore())).catch(e => String(e))
      expect(await snapshot(root)).toEqual(before)
      expect(why).toContain(base)
    })

    it(`Workspace.checkout refuses ${name}, keeping in.txt`, async () => {
      dir = await mkdtemp(join(tmpdir(), 'c4ts-base-'))
      const root = await write(join(dir, 'work'), T2)
      const base = (await readFile(join(VECTOR, 'base-id.txt'), 'utf8')).trim()
      const text = await readFile(join(VECTOR, name), 'utf8')
      const before = await snapshot(root)
      const why = await refused(async () =>
        new Workspace(root, fs, new MemoryStore()).checkout(await Manifest.parse(text)),
      ).catch(e => String(e))
      expect(await snapshot(root)).toEqual(before)
      expect(why).toContain(base)
    })
  }

  it('refuses a folder carried by reference, naming it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'c4ts-byref-'))
    const files = { 'top.txt': 'top\n', 'sub/x.txt': 'x\n', 'sub/y.txt': 'y\n' }
    const root = await write(join(dir, 'tree'), files)
    const m = await scan(fs, root)
    const at = m.entries.findIndex(e => e.name === 'sub/')
    const sub = m.entries[at]
    m.entries = m.entries.filter((e, i) => !(i > at && e.depth > sub.depth))
    const store = new MemoryStore()
    await fill(store, files)
    const before = await snapshot(root)
    const why = await refused(() => reconcile(m, root, store)).catch(e => String(e))
    expect(await snapshot(root)).toEqual(before)
    expect(why).toContain('sub')
    expect(why).toContain(sub.c4id!.toString())
  })

  // With folders in the destination, a planned folder removal is no longer
  // stopped by the broken file removal: apply's rmdir removes the folder
  // with everything in it. Through 1.0.26 these lost docs/guide.md and
  // sub/deep/y.txt.
  it('refuses d1.c4m (a base) over a destination holding a folder, keeping its files', async () => {
    dir = await mkdtemp(join(tmpdir(), 'c4ts-base-dir-'))
    const root = await write(join(dir, 'work'), { ...T2, 'docs/guide.md': 'guide\n' })
    const base = (await readFile(join(VECTOR, 'base-id.txt'), 'utf8')).trim()
    const text = await readFile(join(VECTOR, 'd1.c4m'), 'utf8')
    const before = await snapshot(root)
    const why = await refused(async () => reconcile(await Manifest.parse(text), root, new MemoryStore())).catch(e => String(e))
    expect(await snapshot(root)).toEqual(before)
    expect(why).toContain(base)
  })

  it('refuses a folder carried by reference that holds a folder, keeping its files', async () => {
    dir = await mkdtemp(join(tmpdir(), 'c4ts-byref-deep-'))
    const files = { 'top.txt': 'top\n', 'sub/x.txt': 'x\n', 'sub/deep/y.txt': 'y\n' }
    const root = await write(join(dir, 'tree'), files)
    const m = await scan(fs, root)
    const at = m.entries.findIndex(e => e.name === 'sub/')
    const sub = m.entries[at]
    m.entries = m.entries.filter((e, i) => !(i > at && e.depth > sub.depth))
    const store = new MemoryStore()
    await fill(store, files)
    const before = await snapshot(root)
    const why = await refused(() => reconcile(m, root, store)).catch(e => String(e))
    expect(await snapshot(root)).toEqual(before)
    expect(why).toContain(sub.c4id!.toString())
  })

  it('takes a folder written as empty as empty', async () => {
    dir = await mkdtemp(join(tmpdir(), 'c4ts-empty-'))
    const root = await write(join(dir, 'tree'), { 'top.txt': 'top\n' })
    await mkdir(join(root, 'empty'))
    const m = await scan(fs, root)
    const before = await snapshot(root)
    const r = await reconcile(m, root, new MemoryStore())
    expect(r.errors).toEqual([])
    expect(await snapshot(root)).toEqual(before)
  })

  const frames = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i + 1, `frame ${i + 1}\n`]))
  const pad = (n: number) => `shot.${String(n).padStart(4, '0')}.exr`
  const cases: Record<string, [Record<string, string>, Record<string, string>]> = {
    renumber: [
      Object.fromEntries(Object.entries(frames).map(([i, t]) => [pad(+i), t])),
      Object.fromEntries(Object.entries(frames).map(([i, t]) => [pad(+i + 1), t])),
    ],
    swap: [{ 'a.txt': 'A\n', 'b.txt': 'B\n' }, { 'a.txt': 'B\n', 'b.txt': 'A\n' }],
  }

  for (const [name, [before, after]] of Object.entries(cases)) {
    it(`${name} with an empty store refuses, naming each missing ID and path, the folder unchanged`, async () => {
      dir = await mkdtemp(join(tmpdir(), 'c4ts-missing-'))
      const target = await scan(fs, await write(join(dir, 'after'), after))
      const root = await write(join(dir, 'work'), before)
      const snap = await snapshot(root)
      const why = await refused(() => reconcile(target, root, new MemoryStore())).catch(e => String(e))
      expect(await snapshot(root)).toEqual(snap)
      expect(why).not.toContain('no refusal')
      for (const [path, entry] of target) {
        if (entry.c4id && before[path] !== after[path]) {
          expect(why).toContain(path)
          expect(why).toContain(entry.c4id.toString())
        }
      }
    }, 60_000)

  }

  // With the content held, a target reached by writes alone: the swap
  // rewrites both files and removes nothing.
  async function reachesTarget(name: string): Promise<void> {
    const [before, after] = cases[name]
    dir = await mkdtemp(join(tmpdir(), 'c4ts-full-'))
    const target = await scan(fs, await write(join(dir, 'after'), after))
    const root = await write(join(dir, 'work'), before)
    const store = new MemoryStore()
    await fill(store, before)
    await fill(store, after)
    const r = await reconcile(target, root, store)
    expect(r.errors).toEqual([])
    expect(await snapshot(root)).toEqual(after)
  }

  it('swap with the content reaches the target', () => reachesTarget('swap'), 60_000)

  it('the dry run (plan) still returns missing content without throwing', async () => {
    dir = await mkdtemp(join(tmpdir(), 'c4ts-dry-'))
    const target = await scan(fs, await write(join(dir, 'after'), { 'new.txt': 'new\n' }))
    const root = await write(join(dir, 'work'), { 'old.txt': 'old\n' })
    const p = await plan(target, fs, root, new MemoryStore())
    const id = target.entries.find(e => e.name === 'new.txt')!.c4id!.toString()
    expect(p.missing).toEqual([id])
    expect(await snapshot(root)).toEqual({ 'old.txt': 'old\n' })
  })

  // The renumber needs a removal (shot.0001 leaves the target).
  it('renumber with the content reaches the target', () => reachesTarget('renumber'), 60_000)

  it('removes a file the target lacks (NodeFS.remove works)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'c4ts-remove-'))
    const target = await scan(fs, await write(join(dir, 'after'), { 'keep.txt': 'keep\n' }))
    const root = await write(join(dir, 'work'), { 'keep.txt': 'keep\n', 'extra.txt': 'extra\n' })
    const r = await reconcile(target, root, new MemoryStore())
    expect(r.errors).toEqual([])
    expect(await snapshot(root)).toEqual({ 'keep.txt': 'keep\n' })
  })
})
