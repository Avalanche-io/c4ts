import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, TreeStore } from '../src/tree-store.js'

// openStore() opens the configured store: a path given, else C4_STORE, else
// the `store` line of ~/.c4/config (or ~/.c4/co/config when that does not
// exist), as the c4 CLI reads them. '~/' and '~' are the home folder; a
// config value that is not absolute, under ~/ or s3:// is refused. c4ts
// opens one store, so several, or an S3 store, are refused, naming them. With none
// configured it throws and creates nothing, as c4py's open_store does.
// Through 1.0.27 it created ~/.c4/store silently and used it, so
// content went to a store no other tool was told about.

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

  it('reads the store line of ~/.c4/config, "key = value" or "key value"', async () => {
    const a = join(home, 'a'), b = join(home, 'b')
    await config(`# comment\n\nstore = ${a}\n`)
    expect((await openStore()).path).toBe(a)
    await config(`store ${b}\n`)
    expect((await openStore()).path).toBe(b)
  })

  it('a config naming several stores is refused, naming them (the CLI opens them as one)', async () => {
    const a = join(home, 'a'), b = join(home, 'b')
    await config(`store = ${a}\nstore = ${b}\n`)
    const err = await openStore().then(() => 'no refusal', e => String(e))
    expect(err).toContain('c4ts opens one store')
    expect(err).toContain(a)
    expect(err).toContain(b)
  })

  it("a config store line '~/…' or '~' is under the home folder", async () => {
    await config('store = ~/s\n')
    expect((await openStore()).path).toBe(join(home, 's'))
    await config('store = ~\n')
    expect((await openStore()).path).toBe(home)
  })

  it('any other relative config store line is refused, naming the rule', async () => {
    for (const value of ['rel/store', './s', '~other/s', 's']) {
      await config(`store = ${value}\n`)
      await expect(openStore(), value).rejects.toThrow(
        'a store in the config file is an absolute path, a path under ~/, or an s3:// address',
      )
    }
  })

  it("C4_STORE '~' and '~/…' are the home folder; another relative path stays relative to where it runs", async () => {
    process.env.C4_STORE = '~/e'
    expect((await openStore()).path).toBe(join(home, 'e'))
    process.env.C4_STORE = '~'
    expect((await openStore()).path).toBe(home)
    process.env.C4_STORE = 'rel/store'
    expect((await openStore()).path).toBe('rel/store')
  })

  it('reads ~/.c4/co/config when ~/.c4/config does not exist, as the CLI does', async () => {
    await mkdir(join(home, '.c4', 'co'), { recursive: true })
    await writeFile(join(home, '.c4', 'co', 'config'), `store = ${join(home, 'displaced')}\n`)
    expect((await openStore()).path).toBe(join(home, 'displaced'))
    await config(`store = ${join(home, 'root')}\n`)
    expect((await openStore()).path).toBe(join(home, 'root'))
  })

  it('C4_STORE naming several stores is refused, naming it, and creates nothing', async () => {
    const a = join(home, 'a'), b = join(home, 'b')
    process.env.C4_STORE = `${a},${b}`
    const err = await openStore().then(() => 'no refusal', e => String(e))
    expect(err).toContain('c4ts opens one store; C4_STORE names several')
    expect(err).toContain(`${a},${b}`)
    expect(await exists(`${a},${b}`)).toBe(false)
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
