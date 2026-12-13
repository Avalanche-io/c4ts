import { describe, it, expect } from 'vitest'
import { mkdtemp, mkdir, writeFile, chmod, utimes, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NodeFS } from '../../node/src/node-fs.js'
import { scan } from '../src/scanner.js'
import { decode } from '../src/decoder.js'
import { encode } from '../src/encoder.js'
import { Manifest } from '../src/manifest.js'

// A folder's time is its own: a null folder time stays null.
// fixtures/folder-time-vector is what c4 core's `c4 id` writes
// (release/1.0.27) for a tree whose folders are dated inside the epoch
// second over dated files, with core's description ID; its README states
// what every implementation MUST do. Through 1.0.26 c4ts filled a null
// folder time with the newest time among its descendants, when computing a
// C4 ID and when scanning, so it gave another ID than core's.

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/folder-time-vector/${name}`, import.meta.url)), 'utf8')
const TEXT = fixture('tree.c4m')
const ROOT_ID = fixture('root-id.txt').trim()
const STAMP = new Date('2021-03-04T05:06:00Z')

async function load(): Promise<Manifest> {
  const m = new Manifest()
  m.entries = (await decode(TEXT)).entries
  return m
}

const isNull = (t: Date): boolean => t.getTime() < 1000

describe('folder-time vector', () => {
  it("computes core's description ID", async () => {
    expect((await (await load()).computeC4ID()).toString()).toBe(ROOT_ID)
  })

  it('keeps every null folder time null when canonicalized', async () => {
    const m = (await load()).copy()
    m.canonicalize()
    const folders = m.entries.filter(e => e.name.endsWith('/'))
    expect(folders.map(e => e.name)).toEqual(['sub/', 'deep/'])
    for (const e of folders) expect(isNull(e.timestamp), `${e.name} ${e.timestamp.toISOString()}`).toBe(true)
  })

  it("decodes and encodes to core's bytes", async () => {
    expect(encode(await load())).toBe(TEXT)
  })

  it.skipIf(process.platform === 'win32')("scans the same tree to core's c4m", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'c4ts-folder-time-'))
    try {
      const root = join(dir, 't')
      await mkdir(join(root, 'sub', 'deep'), { recursive: true })
      for (const [rel, body] of [['a', 'top\n'], ['sub/b', 'in sub\n'], ['sub/deep/c', 'deep\n']]) {
        const p = join(root, ...rel.split('/'))
        await writeFile(p, body)
        await chmod(p, 0o644)
        await utimes(p, STAMP, STAMP)
      }
      for (const d of [join(root, 'sub', 'deep'), join(root, 'sub')]) await utimes(d, 0, 0)
      await utimes(root, STAMP, STAMP)
      const m = await scan(new NodeFS(), root)
      for (const e of m.entries.filter(e => e.name.endsWith('/'))) {
        expect(isNull(e.timestamp), `the scan gave ${e.name} ${e.timestamp.toISOString()}`).toBe(true)
      }
      expect((await m.computeC4ID()).toString()).toBe(ROOT_ID)
      expect(encode(m)).toBe(TEXT)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
