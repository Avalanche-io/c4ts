import { describe, it, expect, afterEach } from 'vitest'
import { Manifest } from '../src/manifest.js'
import { merge, setMergeClock } from '../src/diff.js'

// A folder whose children changed is restated even when it holds as many
// as before: here base and local hold sub/a.txt and remote changes a.txt,
// so sub/ keeps its count of one child and still changes. Its time is the
// merge's, in whole seconds.

const a1 = 'c41Shy18FZhatSXQUeMY2uNTk1DzWeA6H4fX1argjohqPE4dzAjSnFBSjM7HjnhYVhTc9pZWz5hXzpahcYKmb98kyj'
const a2 = 'c43h1peK8otkdXU9DXCA9GqrnhjRRVuNbMzB6PtDGKfokaUrNxiki2ctUG4hYf3eZu5NQJdc5LCjMtpUJuUUdg422G'

async function tree(fileID: string, fileTime: string): Promise<Manifest> {
  // The folder's line as a scan of sub/a.txt states it (c4 id).
  const listing = await Manifest.parse(`-rw-r--r-- ${fileTime} 2 a.txt ${fileID}\n`)
  const id = await listing.computeC4ID()
  return Manifest.parse(
    `drwxr-xr-x 2021-03-04T11:06:00Z 133 sub/ ${id}\n` +
    `  -rw-r--r-- ${fileTime} 2 a.txt ${fileID}\n`)
}

describe('merge restates a folder whose children changed', () => {
  afterEach(() => setMergeClock(() => new Date()))

  it('with as many children as before, and the time of the merge in whole seconds', async () => {
    setMergeClock(() => new Date('2026-12-13T06:00:00.400Z'))
    const base = await tree(a1, '2021-03-04T11:06:00Z')
    const local = await tree(a1, '2021-03-04T11:06:00Z')
    const remote = await tree(a2, '2021-03-04T11:07:00Z')
    const { merged, conflicts } = merge(base, local, remote)
    expect(conflicts).toEqual([])
    const sub = merged.get('sub/')!
    expect(merged.get('sub/a.txt')!.c4id!.toString()).toBe(a2)
    expect(sub.c4id).toBeNull() // changed: stated by materialising and scanning
    expect(sub.timestamp.toISOString()).toBe('2026-12-13T06:00:00.000Z')
  })

  it('and keeps a folder that holds what it held', async () => {
    setMergeClock(() => new Date('2026-12-13T06:00:00Z'))
    const base = await tree(a1, '2021-03-04T11:06:00Z')
    const { merged } = merge(base, base.copy(), base.copy())
    const sub = merged.get('sub/')!
    expect(sub.c4id!.toString()).toBe(base.get('sub/')!.c4id!.toString())
    expect(sub.timestamp.toISOString()).toBe('2021-03-04T11:06:00.000Z')
  })
})
