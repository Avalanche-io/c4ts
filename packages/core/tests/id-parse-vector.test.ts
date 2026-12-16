import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { C4ID, parse, parseBytes, MAX_C4ID } from '../src/id.js'
import { Manifest } from '../src/manifest.js'
import { C4Error, BadIDCharError } from '../src/errors.js'

// c4ts's parser against the shared C4 ID parse vector. A C4 ID is
// exactly 90 bytes, "c4" then 88 base-58 digits naming a number below 2^512;
// anything else is not a C4 ID. Every case of fixtures/id-parse-vector/
// cases.tsv (a byte-for-byte copy of the suite's vector) is run: an `ok` case
// parses to its digest; a `refuse` case is refused, and the error names its
// kind (length, prefix, character N, range), the checks made in that order.
// Through 1.0.27 c4ts read 2^512 as the nil ID and 'c4' + 88 'z' as
// another ID, measured a string in UTF-16 units, and named no kind.

const VECTOR = fileURLToPath(new URL('./fixtures/id-parse-vector/cases.tsv', import.meta.url))
const hexBytes = (h: string) => Uint8Array.from(h.match(/../g) ?? [], x => parseInt(x, 16))
const toHex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('')

const CASES: Array<[Uint8Array, string]> = readFileSync(VECTOR, 'ascii')
  .split('\n')
  .filter(l => l !== '' && !l.startsWith('#'))
  .map(l => {
    const [h, want] = l.split('\t')
    return [hexBytes(h), want]
  })

const utf8 = (b: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b)
  } catch {
    return null
  }
}

const refusal = (run: () => unknown): string => {
  try {
    run()
  } catch (e) {
    return String((e as Error).message)
  }
  return 'no refusal'
}

describe('the shared C4 ID parse vector', () => {
  it('is whole', () => {
    expect(CASES.length).toBe(117)
    expect(CASES.filter(([, w]) => w.startsWith('ok ')).length).toBe(43)
  })

  CASES.forEach(([raw, want], i) => {
    it(`case ${i}: ${want.slice(0, 24)}`, () => {
      const text = utf8(raw)
      if (want.startsWith('ok ')) {
        expect(toHex(parseBytes(raw))).toBe(want.slice(3))
        if (text !== null) expect(parse(text).hex()).toBe(want.slice(3))
        return
      }
      const kind = want.slice('refuse '.length)
      expect(refusal(() => parseBytes(raw))).toContain(`not a C4 ID: ${kind}:`)
      if (text !== null) expect(refusal(() => parse(text))).toContain(`not a C4 ID: ${kind}:`)
    })
  })

  it('a string is measured as its UTF-8 bytes, not its UTF-16 units', () => {
    // 89 ASCII bytes and one 'é' (two UTF-8 bytes): 90 units, 91 bytes.
    const text = 'c4' + '1'.repeat(87) + '\u00e9'
    expect(text.length).toBe(90)
    expect(refusal(() => parse(text))).toContain('not a C4 ID: length: 91 bytes')
  })

  it("the largest C4 ID is the encoder's, and one more is range", () => {
    const top =
      'c467rpwLCuS5DGA8KGZXKsVQ7dnPb9goRLoKfgGbLfQg9WoLUgNY77E2jT11fem3coV9nAkguBACzrU1iyZM4B8roQ'
    expect(new C4ID(new Uint8Array(64).fill(0xff)).toString()).toBe(top)
    expect(MAX_C4ID).toBe(top)
    expect(parse(top).hex()).toBe('f'.repeat(128))
    expect(refusal(() => parse(top.slice(0, -1) + 'R'))).toContain('not a C4 ID: range:')
    // out of range is thrown as the existing BadIDCharError (no new public name)
    expect(() => parse(top.slice(0, -1) + 'R')).toThrow(BadIDCharError)
    expect(() => parse(top.slice(0, -1) + 'R')).toThrow(C4Error)
  })
})

// Every route that takes ID text reads it through the one parser: the
// decoder's entry ID field, its bare-ID line and its ID-list line. Each is
// run over the cases a c4m line can hold as one field (90 printable bytes
// opening "c4", no space).
const LINE = '-rw-r--r-- 2026-01-01T00:00:00Z 1 a.txt '
const FIELD = CASES.filter(
  ([raw]) => raw.length === 90 && raw[0] === 0x63 && raw[1] === 0x34 && raw.every(b => b > 0x20 && b < 0x7f),
).map(([raw, want]) => [new TextDecoder().decode(raw), want] as const)
const GOOD = FIELD.find(([, w]) => w.startsWith('ok '))![0]

describe('every route reads ID text through the parser', () => {
  it('the field cases cover ok, character and range', () => {
    const kinds = new Set(FIELD.map(([, w]) => (w.startsWith('ok') ? 'ok' : w.split(' ')[1])))
    for (const k of ['ok', 'character', 'range']) expect(kinds.has(k)).toBe(true)
  })

  for (const [text, want] of FIELD) {
    it(`${want.slice(0, 24)}`, async () => {
      const routes: Record<string, () => Promise<unknown>> = {
        'entry ID field': async () => (await Manifest.parse(LINE + text + '\n')).entries[0].c4id,
        'bare first line': async () => (await Manifest.parse(text + '\n' + LINE + GOOD + '\n')).base,
        'ID list line': async () => Manifest.parse(LINE + GOOD + '\n' + GOOD + text + '\n'),
      }
      if (want.startsWith('ok ')) {
        expect(((await routes['entry ID field']()) as C4ID).hex()).toBe(want.slice(3))
        expect(((await routes['bare first line']()) as C4ID).hex()).toBe(want.slice(3))
        await routes['ID list line']()
        return
      }
      const kind = want.slice('refuse '.length)
      for (const [name, run] of Object.entries(routes)) {
        const err = await run().then(() => 'no refusal', e => String((e as Error).message))
        expect(err, name).toContain(`not a C4 ID: ${kind}:`)
      }
    })
  }
})
