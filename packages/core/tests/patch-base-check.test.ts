import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Manifest } from '../src/manifest.js'
import { decode, loads } from '../src/decoder.js'
import { encode } from '../src/encoder.js'
import { patchDiff } from '../src/diff.js'
import { identifyBytes } from '../src/id.js'
import { createEntry } from '../src/entry.js'
import { PatchIDMismatchError } from '../src/errors.js'

// A patch section's opening bare C4 ID is a checkpoint: it names the state
// the sections before it make. A section whose checkpoint names another
// state is refused by every reader (decode, loads, Manifest.parse) with
// PatchIDMismatchError, naming the ID on the line and the state the
// sections before it make, before anything is applied, so a reconcile never
// sees it. Through 1.0.27 the ID was recorded and never compared, so a patch
// made for one state was applied after another.

const enc = new TextEncoder()
const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 0))

async function file(name: string, body: string) {
  return createEntry({ name, mode: 0o644, timestamp: at, size: body.length, c4id: await identifyBytes(enc.encode(body)) })
}

async function state(files: Record<string, string>): Promise<Manifest> {
  const m = new Manifest()
  for (const [name, body] of Object.entries(files)) m.addEntry(await file(name, body))
  m.sortEntries()
  return m
}

// `c4 diff OLD NEW`: the old state's C4 ID on its own line, then the patch.
async function diffText(a: Manifest, b: Manifest): Promise<string> {
  const { oldID, patch } = await patchDiff(a, b)
  return `${oldID.toString()}\n${encode(patch)}`
}

const readers = [decode, loads, (t: string) => Manifest.parse(t)]

describe('a patch section is checked against the state it names', () => {
  it('refuses a patch made for one state put after another, naming both C4 IDs', async () => {
    const a = await state({ f: 'f\n' })
    const b = await state({ k: 'k\n' })
    const y = await state({ f: 'f\n', j: 'j\n' })
    const bad = encode(y) + (await diffText(a, b)) // `cat y.c4m d.c4m`
    const named = (await a.computeC4ID()).toString()
    const made = (await y.computeC4ID()).toString()
    for (const read of readers) {
      const err = await read(bad).then(() => null, e => e)
      expect(err).toBeInstanceOf(PatchIDMismatchError)
      expect(String(err.message)).toContain(named)
      expect(String(err.message)).toContain(made)
    }
  })

  it('resolves a chain made correctly, as before', async () => {
    const a = await state({ f: 'f\n' })
    const b = await state({ k: 'k\n' })
    const c = await state({ k: 'k\n', m: 'm\n' })
    const good = encode(a) + (await diffText(a, b)) + (await diffText(b, c))
    const m = await Manifest.parse(good)
    expect((await m.computeC4ID()).toString()).toBe((await c.computeC4ID()).toString())
    await expect(decode(good)).resolves.toBeTruthy()
  })

  // The shared legacy-checkpoint vector: byte-identical copies of the Go
  // reference's c4m/testdata/legacy-checkpoint/ (see its README.md).
  const fixture = (name: string): Promise<string> =>
    readFile(fileURLToPath(new URL(`./fixtures/legacy-checkpoint/${name}`, import.meta.url)), 'utf8')

  it('refuses the chain 1.0.26 wrote over a null-time folder', async () => {
    const text = await fixture('refused-1.0.26-diffs.c4m')
    for (const read of readers) {
      await expect(read(text)).rejects.toBeInstanceOf(PatchIDMismatchError)
    }
  })

  it('resolves the same chain written by 1.0.27', async () => {
    const text = await fixture('resolves-1.0.27.c4m')
    for (const read of readers) {
      await expect(read(text)).resolves.toBeTruthy()
    }
  })
})
