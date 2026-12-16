/** Sentinel errors for the c4m package. */

export class C4Error extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'C4Error'
  }
}

export class InvalidEntryError extends C4Error {
  constructor(detail?: string) {
    super(detail ? `c4m: invalid entry: ${detail}` : 'c4m: invalid entry')
    this.name = 'InvalidEntryError'
  }
}

export class DuplicatePathError extends C4Error {
  constructor(path: string) {
    super(`c4m: duplicate path: ${path}`)
    this.name = 'DuplicatePathError'
  }
}

export class PathTraversalError extends C4Error {
  constructor(name: string) {
    super(`c4m: path traversal: ${name}`)
    this.name = 'PathTraversalError'
  }
}

export class InvalidFlowTargetError extends C4Error {
  constructor(target?: string) {
    super(target ? `c4m: invalid flow target: ${target}` : 'c4m: invalid flow target')
    this.name = 'InvalidFlowTargetError'
  }
}

export class PatchIDMismatchError extends C4Error {
  constructor(line: number, got: string, want: string) {
    super(`c4m: patch ID does not match prior content: line ${line}: it names ${got}; the sections before it make ${want}`)
    this.name = 'PatchIDMismatchError'
  }
}

export class EmptyPatchError extends C4Error {
  constructor(detail?: string) {
    super(detail ? `c4m: empty patch section (${detail})` : 'c4m: empty patch section')
    this.name = 'EmptyPatchError'
  }
}

// A C4 ID's text is refused naming the first check that fails, in this
// order: length, prefix, character N, range (the shared parse vector).

export class BadIDLengthError extends C4Error {
  constructor(length: number) {
    super(`not a C4 ID: length: ${length} bytes, a C4 ID is 90`)
    this.name = 'BadIDLengthError'
  }
}

/**
 * The text's characters don't make a C4 ID: a byte outside the alphabet at
 * `position`. The parser also throws it, its message naming which, when the
 * first two bytes are not "c4" (prefix) and when 88 digits name 2^512 or
 * more (range).
 */
export class BadIDCharError extends C4Error {
  constructor(position: number) {
    super(`not a C4 ID: character ${position}: not a base-58 digit`)
    this.name = 'BadIDCharError'
  }
}
