import { describe, it, expect, afterEach } from 'vitest'
import { Manifest } from '../src/manifest.js'
import { merge, setMergeClock } from '../src/diff.js'
import { createEntry } from '../src/entry.js'
import { C4ID } from '../src/id.js'

// A folder whose children changed is restated even when it holds as many
// as before: here local changes sub/a.txt and remote sub/b.txt, so sub/
// keeps its count of two children and is no input's folder. Its time is the
// merge's, in whole seconds. Where only remote changes it, it is remote's
// folder, line and all (through 1.0.28 it took the time of the merge).

const a1 = 'c41Shy18FZhatSXQUeMY2uNTk1DzWeA6H4fX1argjohqPE4dzAjSnFBSjM7HjnhYVhTc9pZWz5hXzpahcYKmb98kyj'
const a2 = 'c43h1peK8otkdXU9DXCA9GqrnhjRRVuNbMzB6PtDGKfokaUrNxiki2ctUG4hYf3eZu5NQJdc5LCjMtpUJuUUdg422G'

const early = new Date('2021-03-04T11:06:00Z')
const late = new Date('2021-03-04T11:07:00Z')

/** sub/ holding the named files, its line stated as a scan states it. */
async function tree(folderTime: Date, files: Record<string, [string, Date]>): Promise<Manifest> {
  const lines = Object.entries(files).map(([name, [id, timestamp]]) =>
    createEntry({ name, mode: 0o644, timestamp, size: 2, c4id: C4ID.parse(id) }))
  const listing = new Manifest()
  listing.entries = lines
  const m = new Manifest()
  m.addEntry(createEntry({ name: 'sub/', mode: 0o755, modeType: 'd', timestamp: folderTime, c4id: await listing.computeC4ID() }))
  for (const e of lines) m.addEntry({ ...e, depth: 1 })
  m.canonicalize()
  return m
}

describe('merge restates a folder whose children changed', () => {
  afterEach(() => setMergeClock(() => new Date()))

  it('with as many children as before, and the time of the merge in whole seconds', async () => {
    setMergeClock(() => new Date('2026-12-13T06:00:00.400Z'))
    const base = await tree(early, { 'a.txt': [a1, early], 'b.txt': [a1, early] })
    const local = await tree(late, { 'a.txt': [a2, late], 'b.txt': [a1, early] })
    const remote = await tree(late, { 'a.txt': [a1, early], 'b.txt': [a2, late] })
    const { merged, conflicts } = merge(base, local, remote)
    expect(conflicts).toEqual([])
    const sub = merged.get('sub/')!
    expect(merged.get('sub/a.txt')!.c4id!.toString()).toBe(a2)
    expect(merged.get('sub/b.txt')!.c4id!.toString()).toBe(a2)
    expect(sub.c4id).toBeNull() // changed: stated by materialising and scanning
    expect(sub.timestamp.toISOString()).toBe('2026-12-13T06:00:00.000Z')
  })

  it('and takes the line of the side that changed it alone', async () => {
    const base = await tree(early, { 'a.txt': [a1, early] })
    const remote = await tree(late, { 'a.txt': [a2, late] })
    const { merged, conflicts } = merge(base, base.copy(), remote)
    expect(conflicts).toEqual([])
    expect(merged.encode()).toBe(remote.encode())
  })

  it('and keeps a folder that holds what it held', async () => {
    setMergeClock(() => new Date('2026-12-13T06:00:00Z'))
    const base = await tree(early, { 'a.txt': [a1, early] })
    const { merged } = merge(base, base.copy(), base.copy())
    const sub = merged.get('sub/')!
    expect(sub.c4id!.toString()).toBe(base.get('sub/')!.c4id!.toString())
    expect(sub.timestamp.toISOString()).toBe('2021-03-04T11:06:00.000Z')
  })
})
