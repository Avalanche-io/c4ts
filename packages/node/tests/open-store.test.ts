import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, TreeStore } from '../src/tree-store.js'

// openStore() opens the configured store: a path given, else C4_STORE, else
// the first `store` line of ~/.c4/config, as the c4 CLI and c4py read them.
// With none configured it throws and creates nothing, as c4py's open_store
// does (S107). Through the 1.0.28 gate it created ~/.c4/store silently and
// used it, so content went to a store no other tool was told about.

let home = ''
const saved: Record<string, string | undefined> = {}
const KEYS = ['HOME', 'USERPROFILE', 'C4_STORE']

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'c4ts-openstore-'))
  for (const k of KEYS) saved[k] = process.env[k]
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.C4_STORE
})

afterEach(async () => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  await rm(home, { recursive: true, force: true })
})

const exists = async (p: string) => stat(p).then(() => true, () => false)

async function config(text: string): Promise<void> {
  await mkdir(join(home, '.c4'), { recursive: true })
  await writeFile(join(home, '.c4', 'config'), text)
}

describe('openStore', () => {
  it('with no store configured throws and creates nothing', async () => {
    await expect(openStore()).rejects.toThrow(/no content store configured/)
    expect(await exists(join(home, '.c4'))).toBe(false)
  })

  it('a config with no store line is no store configured', async () => {
    await config('# nothing here\nstore_auto = true\n')
    await expect(openStore()).rejects.toThrow(/no content store configured/)
    expect(await exists(join(home, '.c4', 'store'))).toBe(false)
  })

  it('reads the first store line of ~/.c4/config, "key = value" or "key value"', async () => {
    const a = join(home, 'a'), b = join(home, 'b')
    await config(`# comment\n\nstore = ${a}\nstore = ${b}\n`)
    expect((await openStore()).path).toBe(a)
    await config(`store ${b}\n`)
    expect((await openStore()).path).toBe(b)
  })

  it('expands ~/ in a config store line', async () => {
    await config('store = ~/s\n')
    expect((await openStore()).path).toBe(join(home, 's'))
  })

  it('an S3 store in the config is refused, not replaced', async () => {
    await config('store = s3://bucket/c4\n')
    await expect(openStore()).rejects.toThrow(/S3 store/)
  })

  it('C4_STORE comes before the config, and a path given before both', async () => {
    await config(`store = ${join(home, 'cfg')}\n`)
    process.env.C4_STORE = join(home, 'env')
    expect((await openStore()).path).toBe(join(home, 'env'))
    const given = await openStore(join(home, 'given'))
    expect(given).toBeInstanceOf(TreeStore)
    expect(given.path).toBe(join(home, 'given'))
  })
})
