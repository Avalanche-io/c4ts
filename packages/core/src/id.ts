import { encode, decodeDigits, digitOf } from "./base58.js";
import { BadIDLengthError, BadIDCharError } from "./errors.js";

const digestLen = 64;
const prefix = "c4";
const idLen = 90; // "c4" + 88 base58 chars

async function sha512(data: Uint8Array): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-512", data as unknown as BufferSource);
  return new Uint8Array(buf);
}

export class C4ID {
  readonly digest: Uint8Array;

  constructor(digest: Uint8Array) {
    if (digest.length !== digestLen) {
      throw new Error(`digest must be ${digestLen} bytes, got ${digest.length}`);
    }
    this.digest = digest;
  }

  /** Returns the canonical string: "c4" + 88 base58 chars. */
  toString(): string {
    return prefix + encode(this.digest);
  }

  /** Lowercase hex of the 64-byte digest. */
  hex(): string {
    let s = "";
    for (let i = 0; i < this.digest.length; i++) {
      s += this.digest[i].toString(16).padStart(2, "0");
    }
    return s;
  }

  /** True if every byte of the digest is zero. */
  isNil(): boolean {
    for (let i = 0; i < this.digest.length; i++) {
      if (this.digest[i] !== 0) return false;
    }
    return true;
  }

  /** Byte-wise equality. */
  equals(other: C4ID): boolean {
    return this.compareTo(other) === 0;
  }

  /** -1, 0, or 1 — big-endian byte comparison like Go's bytes.Compare. */
  compareTo(other: C4ID): number {
    for (let i = 0; i < digestLen; i++) {
      if (this.digest[i] < other.digest[i]) return -1;
      if (this.digest[i] > other.digest[i]) return 1;
    }
    return 0;
  }

  /**
   * Order-independent sum of two IDs.
   * Sort by digest (smaller first), then SHA-512(smaller || larger).
   * If both are equal, return self.
   */
  async sum(other: C4ID): Promise<C4ID> {
    const cmp = this.compareTo(other);
    if (cmp === 0) return this;

    const first = cmp < 0 ? this.digest : other.digest;
    const second = cmp < 0 ? other.digest : this.digest;

    const combined = new Uint8Array(digestLen * 2);
    combined.set(first, 0);
    combined.set(second, digestLen);

    const hash = await sha512(combined);
    return new C4ID(hash);
  }

  /** Parse a "c4..." string. Throws on invalid input. */
  static parse(s: string): C4ID {
    return parse(s);
  }

  /** Construct from a 64-byte digest (copies the data). */
  static fromDigest(d: Uint8Array): C4ID {
    const copy = new Uint8Array(digestLen);
    copy.set(d);
    return new C4ID(copy);
  }

  /** The nil ID: all 64 bytes zero. */
  static nil(): C4ID {
    return new C4ID(new Uint8Array(digestLen));
  }
}

/** Identify content from a ReadableStream, ArrayBuffer, or Uint8Array. */
export async function identify(
  source: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array
): Promise<C4ID> {
  if (source instanceof Uint8Array) {
    return identifyBytes(source);
  }
  if (source instanceof ArrayBuffer) {
    return identifyBytes(new Uint8Array(source));
  }
  // ReadableStream: accumulate all chunks, then hash
  const chunks: Uint8Array[] = [];
  let totalLen = 0;
  const reader = source.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalLen += value.length;
  }
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return identifyBytes(combined);
}

/** Hash a Uint8Array with SHA-512 and return its C4ID. */
export async function identifyBytes(data: Uint8Array): Promise<C4ID> {
  const hash = await sha512(data);
  return new C4ID(hash);
}

/** The largest C4 ID: the digest of 64 bytes of 0xff (tests pin it against the encoder). */
export const MAX_C4ID =
  "c467rpwLCuS5DGA8KGZXKsVQ7dnPb9goRLoKfgGbLfQg9WoLUgNY77E2jT11fem3coV9nAkguBACzrU1iyZM4B8roQ";
const maxDigits = Uint8Array.from(MAX_C4ID.slice(2), (c) => digitOf(c.charCodeAt(0)));

/**
 * Parse a C4 ID, strictly. A C4 ID is exactly 90 bytes: "c4", then 88
 * base-58 digits, left-padded with "1", naming a number below 2^512. The
 * text is checked first, in this order, and the error names the first
 * check that fails: length (BadIDLengthError), prefix, character N and
 * range (BadIDCharError, its message naming which); then it is decoded. A
 * string is measured as its UTF-8 bytes. This is c4ts's one ID parser: the
 * decoder's ID fields, its bare-ID and ID-list lines, the store and the
 * pool read ID text through it (the shared parse vector).
 */
export function parse(s: string): C4ID {
  return new C4ID(parseBytes(idBytes(s)));
}

function idBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x80) return new TextEncoder().encode(s);
    out[i] = c;
  }
  return out;
}

/** The exported BadIDCharError, its message naming the check (prefix or range). */
function notID(position: number, detail: string): BadIDCharError {
  const e = new BadIDCharError(position);
  e.message = `not a C4 ID: ${detail}`;
  return e;
}

/**
 * The digest a C4 ID's bytes name, by the rules of parse. Internal: the
 * parse vector's cases are bytes, some of them not UTF-8.
 */
export function parseBytes(b: Uint8Array): Uint8Array {
  if (b.length !== idLen) throw new BadIDLengthError(b.length);
  if (b[0] !== 0x63 || b[1] !== 0x34) throw notID(0, 'prefix: it does not begin "c4"');
  const digits = new Uint8Array(88);
  for (let i = 2; i < idLen; i++) {
    const d = digitOf(b[i]);
    if (d === 0xff) throw new BadIDCharError(i);
    digits[i - 2] = d;
  }
  // Fixed width: 2^512 or more is exactly digits that compare greater than
  // the largest C4 ID's, digit by digit.
  for (let i = 0; i < 88; i++) {
    if (digits[i] === maxDigits[i]) continue;
    if (digits[i] > maxDigits[i]) throw notID(i + 2, "range: its digits pass the largest C4 ID's, so it names 2^512 or more");
    break;
  }
  return decodeDigits(digits);
}
