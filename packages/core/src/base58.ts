const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base = 58n;

// Reverse lookup: character -> index (0xFF = invalid)
const lut = new Uint8Array(256).fill(0xff);
for (let i = 0; i < alphabet.length; i++) {
  lut[alphabet.charCodeAt(i)] = i;
}

/** Encode a 64-byte digest as an 88-character base58 string. */
export function encode(digest: Uint8Array): string {
  let num = 0n;
  for (let i = 0; i < digest.length; i++) {
    num = (num << 8n) | BigInt(digest[i]);
  }

  const chars = new Array<string>(88).fill(alphabet[0]);
  for (let i = 87; i >= 0 && num > 0n; i--) {
    const rem = num % base;
    num = num / base;
    chars[i] = alphabet[Number(rem)];
  }

  return chars.join("");
}

/** The base-58 value of a byte, or 0xFF for a byte outside the alphabet. */
export function digitOf(byte: number): number {
  return lut[byte];
}

/**
 * Decode 88 base-58 digit values (each 0..57, already checked, the number
 * below 2^512) to a 64-byte digest. The checks are the parser's (id.ts).
 */
export function decodeDigits(digits: Uint8Array): Uint8Array {
  let num = 0n;
  for (let i = 0; i < digits.length; i++) {
    num = num * base + BigInt(digits[i]);
  }
  const out = new Uint8Array(64);
  for (let i = 63; i >= 0 && num > 0n; i--) {
    out[i] = Number(num & 0xffn);
    num >>= 8n;
  }
  return out;
}
