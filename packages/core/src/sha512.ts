// SHA-512 (FIPS 180-4) computed synchronously. Web Crypto hashes only
// asynchronously, and merge and applyPatch, which are synchronous, must check
// that a folder's children are the listing a C4 ID names. Only that check
// (isListingOf, diff.ts) calls this: every C4 ID c4ts gives out is hashed by
// Web Crypto (id.ts). Internal: not exported from the package.

// The constants are the first 64 fractional bits of the cube roots (K) and
// square roots (H) of the first primes (FIPS 180-4, sections 4.2.3 and
// 5.3.5), computed exactly.
let constants: { k: Int32Array; h: Int32Array } | undefined

function makeConstants(): { k: Int32Array; h: Int32Array } {
  const primes: bigint[] = []
  for (let n = 2n; primes.length < 80; n++) if (primes.every(p => n % p !== 0n)) primes.push(n)
  // The largest x with x^e <= n, for x below 2^72.
  const root = (n: bigint, e: bigint) => {
    let x = 0n
    for (let bit = 1n << 71n; bit > 0n; bit >>= 1n) if ((x + bit) ** e <= n) x += bit
    return x
  }
  const words = (xs: bigint[]) => Int32Array.from(xs.flatMap(x => [Number(BigInt.asIntN(32, x >> 32n)), Number(BigInt.asIntN(32, x))]))
  return {
    k: words(primes.map(p => root(p << 192n, 3n))),
    h: words(primes.slice(0, 8).map(p => root(p << 128n, 2n))),
  }
}

/** The SHA-512 digest of data. */
export function sha512Sync(data: Uint8Array): Uint8Array {
  const { k, h: h0 } = (constants ??= makeConstants())
  const h = h0.slice()
  const padded = new Uint8Array(Math.ceil((data.length + 17) / 128) * 128)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(data.length / 2 ** 29))
  view.setUint32(padded.length - 4, (data.length << 3) >>> 0)

  // 64-bit words are pairs of 32-bit halves, high then low. A sum's low
  // halves are added as numbers, and what passes 2^32 carries to the high.
  const w = new Int32Array(160)
  const s = new Int32Array(16) // a to h
  for (let block = 0; block < padded.length; block += 128) {
    for (let i = 0; i < 32; i++) w[i] = view.getInt32(block + i * 4)
    for (let i = 32; i < 160; i += 2) {
      const ah = w[i - 30], al = w[i - 29], bh = w[i - 4], bl = w[i - 3]
      const s0h = ((ah >>> 1) | (al << 31)) ^ ((ah >>> 8) | (al << 24)) ^ (ah >>> 7)
      const s0l = ((al >>> 1) | (ah << 31)) ^ ((al >>> 8) | (ah << 24)) ^ ((al >>> 7) | (ah << 25))
      const s1h = ((bh >>> 19) | (bl << 13)) ^ ((bl >>> 29) | (bh << 3)) ^ (bh >>> 6)
      const s1l = ((bl >>> 19) | (bh << 13)) ^ ((bh >>> 29) | (bl << 3)) ^ ((bl >>> 6) | (bh << 26))
      const lo = (w[i - 31] >>> 0) + (s0l >>> 0) + (w[i - 13] >>> 0) + (s1l >>> 0)
      w[i] = w[i - 32] + s0h + w[i - 14] + s1h + Math.floor(lo / 2 ** 32)
      w[i + 1] = lo
    }
    s.set(h)
    for (let i = 0; i < 160; i += 2) {
      const ah = s[0], al = s[1], eh = s[8], el = s[9]
      const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23))
      const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23))
      const chh = (eh & s[10]) ^ (~eh & s[12]), chl = (el & s[11]) ^ (~el & s[13])
      const t1 = (s[15] >>> 0) + (S1l >>> 0) + (chl >>> 0) + (k[i + 1] >>> 0) + (w[i + 1] >>> 0)
      const t1h = (s[14] + S1h + chh + k[i] + w[i] + Math.floor(t1 / 2 ** 32)) | 0, t1l = t1 >>> 0
      const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25))
      const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25))
      const mjh = (ah & s[2]) ^ (ah & s[4]) ^ (s[2] & s[4]), mjl = (al & s[3]) ^ (al & s[5]) ^ (s[3] & s[5])
      const dl = (s[7] >>> 0) + t1l, dh = s[6] + t1h + Math.floor(dl / 2 ** 32)
      const tl = t1l + (S0l >>> 0) + (mjl >>> 0), th = t1h + S0h + mjh + Math.floor(tl / 2 ** 32)
      s.copyWithin(2, 0, 14)
      s[0] = th
      s[1] = tl
      s[8] = dh
      s[9] = dl
    }
    for (let i = 0; i < 16; i += 2) {
      const lo = (h[i + 1] >>> 0) + (s[i + 1] >>> 0)
      h[i] = h[i] + s[i] + Math.floor(lo / 2 ** 32)
      h[i + 1] = lo
    }
  }
  const out = new Uint8Array(64)
  const outView = new DataView(out.buffer)
  for (let i = 0; i < 16; i++) outView.setInt32(i * 4, h[i])
  return out
}
