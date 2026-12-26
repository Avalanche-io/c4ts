import { describe, it, expect } from 'vitest'
import { createHash, webcrypto } from 'node:crypto'
import { sha512Sync } from '../src/sha512.js'

// merge checks a listing against its C4 ID with this hash. It is held to
// Node's at every length around the block boundaries, and on bytes that
// carry between the halves of a word.
describe('sha512Sync', () => {
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
  const want = (b: Uint8Array) => createHash('sha512').update(b).digest('hex')

  it('equals node:crypto at every length from 0 to 600', () => {
    let seed = 1
    for (let n = 0; n <= 600; n++) {
      const data = Uint8Array.from({ length: n }, () => (seed = (seed * 48271) % 2147483647) & 0xff)
      expect(hex(sha512Sync(data)), `${n} bytes`).toBe(want(data))
    }
  })

  // The examples NIST publishes for SHA-512 with FIPS 180-4.
  it.each([
    ['the empty message', '', 'cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e'],
    ['abc', 'abc', 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f'],
    ['the 896-bit message', 'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu', '8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909'],
    ['a million a', 'a'.repeat(1_000_000), 'e718483d0ce769644e2e42c7bc15b4638e1f98b13b2044285632a803afa973ebde0ff244877ea60a4cb0432ce577c31beb009c5c2c49aa2e4eadb217ad8cc09b'],
  ])('gives the published digest of %s', (_, text, digest) => {
    expect(hex(sha512Sync(new TextEncoder().encode(text)))).toBe(digest)
  })

  it('equals Web Crypto on 3000 random inputs of random lengths', async () => {
    for (let i = 0; i < 3000; i++) {
      const data = webcrypto.getRandomValues(new Uint8Array(Math.floor(Math.random() * 4096)))
      const digest = new Uint8Array(await webcrypto.subtle.digest('SHA-512', data))
      if (hex(sha512Sync(data)) !== hex(digest)) throw new Error(`differs on ${hex(data)}`)
    }
  })

  it('on all ones, all zeros and a megabyte', () => {
    for (const data of [new Uint8Array(1000).fill(0xff), new Uint8Array(1000), new Uint8Array(1 << 20).fill(0xa5)]) {
      expect(hex(sha512Sync(data))).toBe(want(data))
    }
  })
})
