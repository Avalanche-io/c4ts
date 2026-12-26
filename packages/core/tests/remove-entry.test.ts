import { describe, it, expect } from 'vitest'
import { Manifest, EMPTY_LISTING_ID } from '../src/manifest.js'
import { ObservableManifest, type ManifestChangeEvent } from '../src/observable.js'
import { createEntry, isDir } from '../src/entry.js'
import { identifyBytes } from '../src/id.js'

// Removing a folder takes everything under it, and a folder left with nothing
// in it is an empty folder. Through 1.0.28 the folder's line went alone and
// what it held was read as the folder's before it; and an emptied folder kept
// its C4 ID, which with nothing listed is a whole folder given as one line.

const ALL = ['top', 'a/', 'a/f', 'a/g', 'b/', 'b/h', 'b/deep/', 'b/deep/i', 'c/', 'c/j']

async function sample(): Promise<Manifest> {
  const m = new Manifest()
  for (const p of ALL) {
    const parts = p.replace(/\/$/, '').split('/'), depth = parts.length - 1, dir = p.endsWith('/')
    m.addEntry(createEntry({
      name: parts[depth] + (dir ? '/' : ''), depth, mode: 0o755, modeType: dir ? 'd' : '-', size: dir ? -1 : 1,
      timestamp: new Date('2021-03-04T11:06:00Z'), c4id: await identifyBytes(new TextEncoder().encode(p)),
    }))
  }
  m.canonicalize()
  for (const dir of m.entries.filter(isDir).reverse()) {
    const listing = new Manifest()
    listing.entries = m.children(dir).map(e => ({ ...e, depth: 0 }))
    dir.c4id = await listing.computeC4ID()
  }
  return m
}

const paths = (m: Manifest) => [...m].map(([p]) => p)

describe('removeEntry', () => {
  for (const p of ALL) {
    it(`${p}: it goes with everything under it, and nothing else does`, async () => {
      const m = await sample()
      m.removeEntry(m.get(p)!)
      const want = ALL.filter(q => q !== p && !(p.endsWith('/') && q.startsWith(p)))
      expect(paths(m)).toEqual(want)
      expect(paths(await Manifest.parse(m.encode()))).toEqual(want)
    })
  }

  it('leaves an empty folder where it took the last entry, a file or a folder', async () => {
    const m = await sample()
    m.removeEntry(m.get('c/j')!)
    m.removeEntry(m.get('b/h')!)
    m.removeEntry(m.get('b/deep/')!)
    for (const p of ['b/', 'c/']) expect([m.get(p)!.size, m.get(p)!.c4id!.toString()], p).toEqual([0, EMPTY_LISTING_ID])
  })

  it('leaves the line of a folder with others left, or with a null C4 ID', async () => {
    const m = await sample()
    const a = { ...m.get('a/')! }
    m.removeEntry(m.get('a/f')!)
    expect(m.get('a/')).toEqual(a)
    m.get('c/')!.c4id = null
    const c = { ...m.get('c/')! }
    m.removeEntry(m.get('c/j')!)
    expect(m.get('c/')).toEqual(c)
  })

  it("ignores an entry that isn't the manifest's", async () => {
    const m = await sample()
    m.removeEntry({ ...m.get('b/')! })
    expect(paths(m)).toEqual(ALL)
  })

  it('in a fragment, takes the lines and says nothing of the folder above', async () => {
    const m = await sample()
    m.base = await identifyBytes(new Uint8Array())
    const c = m.entries.find(e => e.name === 'c/')!, line = { ...c }
    m.removeEntry(m.entries.find(e => e.name === 'j')!)
    m.removeEntry(m.entries.find(e => e.name === 'b/')!)
    expect(m.entries.map(e => e.name)).toEqual(['top', 'a/', 'f', 'g', 'c/'])
    expect(c).toEqual(line)
  })
})

describe('ObservableManifest.removeEntry', () => {
  const log = (om: ObservableManifest) => {
    const events: ManifestChangeEvent[] = []
    om.on('*', e => events.push(e))
    return events
  }

  it("fires 'remove' for a folder's every entry, the folder last, once all are gone", async () => {
    const om = new ObservableManifest(await sample())
    const seen: number[] = []
    om.on('remove', () => seen.push(om.entries.length))
    const events = log(om), b = om.get('b/')!
    om.removeEntry(b)
    expect(events.map(e => `${e.type} ${e.path}`)).toEqual(['remove b/deep/i', 'remove b/deep/', 'remove b/h', 'remove b/'])
    expect(events[3].entry).toBe(b)
    expect(seen).toEqual([6, 6, 6, 6])
  })

  it("fires 'modify' for a folder it empties, with its old line", async () => {
    const om = new ObservableManifest(await sample())
    const old = { ...om.get('c/')! }
    const events = log(om)
    om.removeEntry(om.get('c/j')!)
    expect(events.map(e => `${e.type} ${e.path}`)).toEqual(['remove c/j', 'modify c/'])
    expect(events[1].oldEntry).toEqual(old)
    expect(events[1].entry!.c4id!.toString()).toBe(EMPTY_LISTING_ID)
  })

  it('and all of them in one batch event', async () => {
    const om = new ObservableManifest(await sample())
    const events = log(om)
    om.batch(() => om.removeEntry(om.get('c/')!))
    expect(events.map(e => [e.type, e.changes?.map(c => c.path)])).toEqual([['batch', ['c/j', 'c/']]])
  })
})
