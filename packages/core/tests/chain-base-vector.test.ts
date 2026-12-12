import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Manifest } from '../src/manifest.js'
import { decode, loads } from '../src/decoder.js'

// The shared chain-base vector (a chain over an external base). The files
// under fixtures/chain-base-vector/ are byte-identical copies of the Go
// reference's c4m/testdata/chain-base-vector/ (see its README.md). c4ts has
// no store-backed resolver, so it is held to the rows that need none: a
// plain decoder gives d1.c4m's one section with its base named, and refuses
// chain2.c4m, naming the base. c4ts's two readers, decode/loads and
// Manifest.parse, give the same answer for the same bytes. Through 1.0.26
// loads kept chain2's sections apart with entries [], and Manifest.parse
// folded them into one without the base's in.txt: two answers, neither an
// error.

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./fixtures/chain-base-vector/${name}`, import.meta.url))
const read = (name: string): Promise<string> => readFile(fixture(name), 'utf8')

describe('chain-base vector', () => {
  it('a plain decoder gives one section with its base named', async () => {
    const base = (await read('base-id.txt')).trim()
    const text = await read('d1.c4m')
    const r = await decode(text)
    expect(r.base?.toString()).toBe(base)
    expect(r.entries.map(e => e.name)).toEqual(['a.txt'])
    const m = await Manifest.parse(text)
    expect(m.base?.toString()).toBe(base)
    expect(m.entries.map(e => e.name)).toEqual(['a.txt'])
  })

  it('both readers refuse two sections over a base, naming it', async () => {
    const base = (await read('base-id.txt')).trim()
    const text = await read('chain2.c4m')
    for (const reader of [decode, loads, (t: string) => Manifest.parse(t)]) {
      await expect(reader(text)).rejects.toThrow(base)
    }
  })

  it('a chain with no base still resolves', async () => {
    const text = (await read('base.c4m')) + (await read('d1.c4m'))
    const m = await Manifest.parse(text)
    expect(m.base).toBeNull()
    expect(m.entries.map(e => e.name).sort()).toEqual(['a.txt', 'in.txt'])
  })
})
