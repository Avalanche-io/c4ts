import { C4ID, identifyBytes } from './id.js'
import {
  type Entry,
  createEntry,
  isDir,
  hasNullValues,
  canonicalEntry,
  FlowDirection,
  isPathName,
  NULL_SIZE } from './entry.js'
import { naturalLess } from './naturalsort.js'
import {
  C4Error,
  InvalidEntryError,
  DuplicatePathError,
  PathTraversalError,
  PatchIDMismatchError,
} from './errors.js'
import { decode, type DecodeResult } from './decoder.js'
import { encode } from './encoder.js'
import { applyPatch } from './diff.js'

/** Tree index for O(1) path lookups. */
interface TreeIndex {
  byPath: Map<string, Entry>
  byName: Map<string, Entry>
  pathOf: Map<Entry, string>
  children: Map<Entry, Entry[]>
  parent: Map<Entry, Entry>
  root: Entry[]
}

/** C4M Manifest — a self-contained description of a filesystem. */
/**
 * Each chain decode resolved, kept so Manifest.parse uses it rather than
 * resolving the sections a second time.
 */
const resolvedChains = new WeakMap<DecodeResult, Manifest>()

/**
 * Resolve a decoded chain's sections in order, checking each checkpoint
 * first: the bare C4 ID before a section names the state the sections
 * before it make, and one naming any other state is refused with
 * PatchIDMismatchError, naming the C4 ID on that line and the state made.
 * lines holds the line of each checkpoint, for the error. Internal: decode
 * calls it, and Manifest.parse reuses its result. Through 1.0.27 the
 * checkpoints were recorded and never compared, so a patch made for one
 * state was applied after another.
 */
export async function resolveCheckedSections(result: DecodeResult, lines: number[]): Promise<Manifest> {
  let accumulated = new Manifest()
  accumulated.version = result.version
  accumulated.base = result.base
  accumulated.entries = result.sections[0] ?? []
  accumulated.rangeData = rangeDataFor(accumulated.entries, result.rangeData)

  for (let i = 0; i < result.patchBoundaries.length; i++) {
    const named = result.patchBoundaries[i]
    const made = await accumulated.computeC4ID()
    if (!made.equals(named)) {
      throw new PatchIDMismatchError(lines[i] ?? 0, named.toString(), made.toString())
    }
    const patchSection = result.sections[i + 1]
    if (patchSection && patchSection.length > 0) {
      const patchManifest = new Manifest()
      patchManifest.entries = patchSection
      accumulated = applyPatch(accumulated, patchManifest)
      accumulated.rangeData = rangeDataFor(accumulated.entries, result.rangeData)
    }
  }
  resolvedChains.set(result, accumulated)
  return accumulated
}

/**
 * Refuse a fragment, naming its base. A c4m whose first line is a bare C4 ID
 * is a fragment: a patch over a base kept elsewhere. It describes no tree by
 * itself, and c4ts reads no store for the base, so a function that would
 * read it as a tree, or build a new manifest from it, refuses it rather than
 * take the patch for the whole tree. Parsing the base's c4m followed by the
 * fragment makes it whole (the chain's checkpoint is checked). Internal: not
 * exported from the package. Through 1.0.27 filter, merge,
 * patchDiff, pool, computeC4ID and the rest took a fragment for the tree of
 * its section alone, and encode dropped its base line.
 */
export function refuseFragment(m: Manifest, what: string): void {
  if (m.base) {
    throw new C4Error(
      `unresolved external base ${m.base.toString()}: ${what} can't use a c4m that is a patch ` +
        "over a base; make it whole first (parse the base's c4m followed by this patch)",
    )
  }
}

/**
 * Each entry with its full path, without the fragment check: for a caller
 * that has made it, or that reads a fragment's lines to name everything it
 * refuses at once (reconcile). Internal: not exported from the package.
 */
export function* walkPaths(m: Manifest): Generator<[string, Entry]> {
  const pathOf = m[PATHS]()
  for (const entry of m.entries) yield [pathOf.get(entry) ?? entry.name, entry]
}

// The index walkPaths reads, under a symbol this module doesn't export, so
// it is no part of the API and no way round the fragment check.
const PATHS = Symbol('paths')

/**
 * The folders `m` carries by reference, path -> stated C4 ID (null for none).
 * A folder line with no children listed under it is carried by reference
 * when its contents are unknown here: it has a C4 ID other than the empty
 * listing's (its listing lives under that ID, in a store c4ts doesn't read),
 * or no ID and a size other than 0 (nobody listed it). A folder written as
 * empty (the empty listing's ID, or no ID and size 0) is not. Reads the
 * lines (walkPaths); internal: not exported from the package.
 */
export function byReference(m: Manifest): Map<string, string | null> {
  const out = new Map<string, string | null>()
  const entries = m.entries
  let i = 0
  for (const [path, entry] of walkPaths(m)) {
    const next = entries[i + 1]
    i++
    if (entry.isSequence || !isDir(entry)) continue
    if (next && next.depth > entry.depth) continue // its children are listed
    const id = entry.c4id ? entry.c4id.toString() : null
    if (id === EMPTY_LISTING_ID) continue // written as empty
    if (id === null && entry.size === 0) continue // observed empty, no ID computed
    out.set(path, id)
  }
  return out
}

/**
 * Whether `e`, a folder of `m`, is a folder given as one line that names
 * what it holds: a C4 ID other than the empty listing's, and nothing listed
 * under it. The Go reference's carriedByRef. Unlike byReference it doesn't
 * count a folder with a null C4 ID, which names nothing to go and read.
 * Internal: not exported from the package.
 */
export function carriedByRef(m: Manifest, e: Entry): boolean {
  return isDir(e) && e.c4id !== null && !e.c4id.isNil() &&
    e.c4id.toString() !== EMPTY_LISTING_ID && m.children(e).length === 0
}

/**
 * Refuse a manifest that gives any folder as one line (carriedByRef), naming
 * the first by its full path: `what` would answer for what the folder holds,
 * and c4ts reads no store for its listing. Internal: not exported from the
 * package.
 */
export function refuseByRef(m: Manifest, what: string): void {
  for (const [path, e] of walkPaths(m)) {
    if (!carriedByRef(m, e)) continue
    throw new C4Error(
      `${what} can't look inside the folder ${path} (C4 ID ${e.c4id}), carried by reference (no children ` +
        'listed), and c4ts reads no store for listings; give it with its children listed',
    )
  }
}

export class Manifest {
  version: string = '1.0'
  base: C4ID | null = null
  entries: Entry[] = []
  rangeData: Map<string, string> = new Map()  // C4ID string -> inline ID list

  private _index: TreeIndex | null = null

  /** Create a new empty manifest. */
  static create(): Manifest {
    return new Manifest()
  }

  /** Parse c4m text into a Manifest. */
  static async parse(text: string): Promise<Manifest> {
    const result = await decode(text)

    // Patch sections: decode has already resolved them, checking each
    // checkpoint against the state the sections before it make.
    if (result.patchBoundaries.length > 0) {
      return resolvedChains.get(result) ?? resolveCheckedSections(result, [])
    }

    // Non-patch mode: simple assembly
    const m = new Manifest()
    m.version = result.version
    m.base = result.base
    m.entries = result.entries
    m.rangeData = result.rangeData
    return m
  }

  /** Invalidate the tree index, forcing it to be rebuilt on next access. */
  invalidateIndex(): void {
    this._index = null
  }

  /** Add an entry. */
  addEntry(e: Entry): void {
    this.entries.push(e)
    this._index = null
  }

  /**
   * Remove an entry, found by reference equality, and everything under it. A
   * folder left with nothing in it is stated as an empty folder (size 0, the
   * empty listing's C4 ID); one with a null C4 ID stated nothing to begin
   * with and keeps its line. The size and C4 ID of any other folder above
   * the entry are as they were. An entry that isn't in the manifest is
   * ignored. In a fragment, which lists only what a patch changes, a folder
   * with nothing listed isn't known to be empty, and keeps its line.
   *
   * Through 1.0.28 a folder's line was removed alone, so what the folder
   * held was read as another folder's; and an emptied folder kept its C4 ID,
   * which with nothing listed is how a c4m gives a whole folder as one line.
   */
  removeEntry(e: Entry): void {
    const idx = this.entries.indexOf(e)
    if (idx === -1) return
    const parent = this.ensureIndex().parent.get(e)
    this.entries.splice(idx, blockAt(this.entries, idx).length)
    this._index = null
    if (!parent || this.base || parent.c4id === null || parent.c4id.isNil()) return
    if ((this.ensureIndex().children.get(parent) ?? []).length > 0) return
    parent.size = 0
    parent.c4id = C4ID.parse(EMPTY_LISTING_ID)
  }

  /** Sort entries: files before directories at each level, natural sort within groups. */
  sortEntries(): void {
    this.sortSiblingsHierarchically()
  }

  /**
   * Returns the canonical text form (top-level entries only, sorted).
   *
   * A manifest holding a name the format forbids, at any depth, has no
   * canonical text: no conforming c4m spells it, and every decoder refuses
   * such a line. It gives '', never text a reader would refuse, as in Go.
   */
  canonical(): string {
    refuseFragment(this, 'canonical')
    if (this.entries.some(e => isPathName(e.name))) return ''
    // Find minimum depth
    let minDepth = -1
    for (const entry of this.entries) {
      if (minDepth === -1 || entry.depth < minDepth) {
        minDepth = entry.depth
      }
    }
    if (minDepth === -1) return ''

    // Collect top-level entries
    const topLevel: Entry[] = []
    for (const entry of this.entries) {
      if (entry.depth === minDepth) {
        topLevel.push(entry)
      }
    }

    // Sort
    topLevel.sort((a, b) => {
      const aIsDir = isDir(a)
      const bIsDir = isDir(b)
      if (aIsDir !== bIsDir) return aIsDir ? 1 : -1
      return naturalLess(a.name, b.name) ? -1 : naturalLess(b.name, a.name) ? 1 : 0
    })

    return topLevel.map(e => canonicalEntry(e) + '\n').join('')
  }

  /**
   * Compute the C4 ID of this manifest. A manifest holding a name the
   * format forbids, at any depth, has no C4 ID (no conforming c4m text
   * exists to hash) and gets the nil ID, the format's "unavailable", as in
   * Go.
   */
  async computeC4ID(): Promise<C4ID> {
    refuseFragment(this, 'computeC4ID')
    if (this.entries.some(e => isPathName(e.name))) return C4ID.nil()
    const copy = this.copy()
    copy.canonicalize()
    const text = copy.canonical()
    const encoder = new TextEncoder()
    return identifyBytes(encoder.encode(text))
  }

  /** Derive null folder sizes from children; a folder's time is its own. */
  canonicalize(): void {
    refuseFragment(this, 'canonicalize')
    propagateMetadata(this.entries)
  }

  /** Deep copy. */
  copy(): Manifest {
    const cp = new Manifest()
    cp.version = this.version
    cp.base = this.base
    cp.entries = this.entries.map(e => ({ ...e }))
    cp.rangeData = new Map(this.rangeData)
    return cp
  }

  /** Check if any entries have null values. */
  hasNullValues(): boolean {
    return this.entries.some(hasNullValues)
  }

  /** Get entry by full path (e.g. "src/main.go"). */
  get(path: string): Entry | undefined {
    refuseFragment(this, 'get')
    return this.ensureIndex().byPath.get(path)
  }

  /** Check if a path exists. */
  has(path: string): boolean {
    refuseFragment(this, 'has')
    return this.ensureIndex().byPath.has(path)
  }

  /** Get entry by bare name. */
  getByName(name: string): Entry | undefined {
    refuseFragment(this, 'getByName')
    return this.ensureIndex().byName.get(name)
  }

  /** Get the full path of an entry. */
  entryPath(e: Entry): string {
    refuseFragment(this, 'entryPath')
    return this.ensureIndex().pathOf.get(e) ?? ''
  }

  /** Get direct children of a directory entry. */
  children(e: Entry): Entry[] {
    refuseFragment(this, 'children')
    if (!isDir(e)) return []
    return this.ensureIndex().children.get(e) ?? []
  }

  /** Get parent of an entry. */
  parent(e: Entry): Entry | undefined {
    refuseFragment(this, 'parent')
    return this.ensureIndex().parent.get(e)
  }

  /** Get root-level entries. */
  root(): Entry[] {
    refuseFragment(this, 'root')
    return this.ensureIndex().root
  }

  /** Iterate all file entries with their full paths. */
  files(): Iterable<[string, Entry]> {
    refuseFragment(this, 'files')
    return this.walkFiles()
  }

  private *walkFiles(): Iterable<[string, Entry]> {
    const idx = this.ensureIndex()
    for (const entry of this.entries) {
      if (!isDir(entry)) {
        yield [idx.pathOf.get(entry) ?? entry.name, entry]
      }
    }
  }

  /** Iterate all directory entries with their full paths. */
  directories(): Iterable<[string, Entry]> {
    refuseFragment(this, 'directories')
    return this.walkDirectories()
  }

  private *walkDirectories(): Iterable<[string, Entry]> {
    const idx = this.ensureIndex()
    for (const entry of this.entries) {
      if (isDir(entry)) {
        yield [idx.pathOf.get(entry) ?? entry.name, entry]
      }
    }
  }

  /**
   * The c4m of the filesystem holding the entries `predicate` selects (given
   * each entry's full path, a folder's ending in "/") and every folder above
   * one, each this manifest's line (copied; this manifest is unchanged):
   *
   * - a file, link or range keeps its line as stated, nulls included, and a
   *   kept range its ID list;
   * - a folder that holds what it held here is unchanged and keeps its line;
   * - a folder the filter changes keeps its mode and takes the time of the
   *   call, read once, in whole seconds. A changed folder left with nothing
   *   is empty: size 0 with the empty listing's C4 ID.
   *
   * This method is synchronous and c4ts hashes asynchronously, so any other
   * changed folder gets a null C4 ID, and a null size when a folder under
   * it changed too; materialising the result and scanning it (reconcile or
   * Workspace.checkout, then scan) states them. The Go reference's
   * FilterByPath and c4py's filter derive them in the filter.
   *
   * A folder given as one line (its C4 ID, no children listed) may hold
   * entries `predicate` would select, and c4ts reads no store for its
   * listing, so filter throws C4Error naming the folder, whatever
   * `predicate` says of the line itself. Through 1.0.28 what such a folder
   * holds was left out, silently.
   *
   * Through 1.0.26 filter kept only the selected entries, at their depths,
   * with none of the folders above them, so the encoded text read back at
   * other paths: under a file, under no folder, or (a predicate keeping a
   * folder and a deeper file) silently under that folder.
   */
  filter(predicate: (path: string, entry: Entry) => boolean): Manifest {
    refuseFragment(this, 'filter')
    refuseByRef(this, 'filter')
    const idx = this.ensureIndex()
    const paths = this.entries.map(e => idx.pathOf.get(e) ?? e.name)
    const present = new Set<string>()
    this.entries.forEach((e, i) => {
      if (!predicate(paths[i], e)) return
      for (let q = paths[i]; q !== '' && !present.has(q); q = parentDirPath(q)) present.add(q)
    })
    const filtered = new Manifest()
    filtered.version = this.version
    if (present.size > 0) {
      const now = new Date(Math.floor(filterNow().getTime() / 1000) * 1000)
      const stated = new Map<Entry, Entry>() // each kept folder -> its line here
      this.entries.forEach((e, i) => {
        if (!present.has(paths[i])) return
        const copy = { ...e }
        filtered.entries.push(copy)
        if (isDir(e)) stated.set(copy, e)
      })
      restateFolders(filtered.entries, [...stated.keys()], dir => {
        const line = stated.get(dir)!
        return [{ line, children: getDirectoryChildren(this.entries, line) }]
      }, now)
    }
    // The filtered c4m carries the list of every range it keeps and none
    // for a range it leaves out, as core's FilterByPath and FilterByPrefix
    // do (c4 #159). Through 2026-11-16 it carried no lists at all.
    filtered.rangeData = rangeDataFor(filtered.entries, this.rangeData)
    return filtered
  }

  /** Find entries sharing the same C4 ID. */
  duplicates(): Map<string, string[]> {
    refuseFragment(this, 'duplicates')
    const idx = this.ensureIndex()
    const idMap = new Map<string, string[]>()
    for (const entry of this.entries) {
      if (entry.c4id && !entry.c4id.isNil() && !isDir(entry)) {
        const key = entry.c4id.toString()
        const path = idx.pathOf.get(entry) ?? entry.name
        const existing = idMap.get(key)
        if (existing) {
          existing.push(path)
        } else {
          idMap.set(key, [path])
        }
      }
    }
    // Only return entries with duplicates
    const result = new Map<string, string[]>()
    for (const [key, paths] of idMap) {
      if (paths.length > 1) result.set(key, paths)
    }
    return result
  }

  /** Summary string: "N files, M dirs, X bytes" */
  summary(): string {
    refuseFragment(this, 'summary')
    let fileCount = 0
    let dirCount = 0
    let totalSize = 0
    let hasNull = false
    for (const entry of this.entries) {
      if (isDir(entry)) {
        dirCount++
      } else {
        fileCount++
        if (entry.size >= 0) totalSize += entry.size
        else hasNull = true
      }
    }
    const sizeStr = hasNull ? 'unknown' : formatBytes(totalSize)
    return `${fileCount} files, ${dirCount} dirs, ${sizeStr}`
  }

  /**
   * Validate the manifest for structural errors. A fragment (its base set)
   * is never valid: it throws C4Error "fragment: …", naming the base.
   * Through 1.0.27 a fragment passed.
   */
  validate(): void {
    if (this.base) {
      throw new C4Error(
        `fragment: a patch over base ${this.base.toString()}, not a whole tree; ` +
          "make it whole first (parse the base's c4m followed by this patch)",
      )
    }
    const seen = new Set<string>()
    const dirStack: string[] = []

    for (const e of this.entries) {
      if (e.name === '') throw new InvalidEntryError('empty name')
      if (isPathName(e.name)) throw new PathTraversalError(e.name)

      while (dirStack.length > e.depth) dirStack.pop()

      const fullPath = dirStack.join('') + e.name
      if (seen.has(fullPath)) throw new DuplicatePathError(fullPath)
      seen.add(fullPath)

      if (isDir(e)) {
        while (dirStack.length <= e.depth) dirStack.push('')
        dirStack[e.depth] = e.name
      }
    }
  }

  /** Encode to c4m text. */
  encode(options?: { pretty?: boolean; indentWidth?: number }): string {
    return encode(this, options)
  }

  /**
   * Iterable protocol — yields [path, entry] pairs. A fragment's lines have
   * no paths of their own, so iterating one refuses it, naming the base;
   * its lines are `entries`.
   */
  [Symbol.iterator](): Iterator<[string, Entry]> {
    refuseFragment(this, 'iteration')
    return walkPaths(this)
  }

  [PATHS](): Map<Entry, string> {
    return this.ensureIndex().pathOf
  }

  // ---- Private ----

  private ensureIndex(): TreeIndex {
    if (this._index) return this._index

    const idx: TreeIndex = {
      byPath: new Map(),
      byName: new Map(),
      pathOf: new Map(),
      children: new Map(),
      parent: new Map(),
      root: [],
    }

    // First pass
    for (const e of this.entries) {
      idx.byName.set(e.name, e)
      if (e.depth === 0) idx.root.push(e)
    }

    // Second pass: parent-child
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]
      if (e.depth === 0) continue
      for (let j = i - 1; j >= 0; j--) {
        const candidate = this.entries[j]
        if (candidate.depth === e.depth - 1 && isDir(candidate)) {
          idx.parent.set(e, candidate)
          const kids = idx.children.get(candidate) ?? []
          kids.push(e)
          idx.children.set(candidate, kids)
          break
        }
        if (candidate.depth < e.depth - 1) break
      }
    }

    // Third pass: full paths
    for (const e of this.entries) {
      const parts: string[] = []
      let current: Entry | undefined = e
      while (current) {
        parts.push(current.name)
        current = idx.parent.get(current)
      }
      parts.reverse()
      const fullPath = parts.join('')
      idx.byPath.set(fullPath, e)
      idx.pathOf.set(e, fullPath)
    }

    this._index = idx
    return idx
  }

  private sortSiblingsHierarchically(): void {
    if (this.entries.length === 0) return

    const result: Entry[] = []
    const used = new Array(this.entries.length).fill(false)

    const processLevel = (parentIdx: number, parentDepth: number) => {
      const childDepth = parentIdx === -1 ? 0 : parentDepth + 1
      const startIdx = parentIdx === -1 ? 0 : parentIdx + 1

      interface Child { entry: Entry; index: number }
      const children: Child[] = []

      for (let i = startIdx; i < this.entries.length; i++) {
        if (used[i]) continue
        const entry = this.entries[i]
        if (entry.depth < childDepth) break
        if (entry.depth > childDepth) continue
        children.push({ entry, index: i })
      }

      // Deduplicate by name
      const seen = new Map<string, number>()
      const deduped: Child[] = []
      for (const c of children) {
        const existing = seen.get(c.entry.name)
        if (existing !== undefined) {
          used[deduped[existing].index] = true
          deduped[existing] = c
        } else {
          seen.set(c.entry.name, deduped.length)
          deduped.push(c)
        }
      }

      // Sort: files before dirs, then natural sort
      deduped.sort((a, b) => {
        const aIsDir = isDir(a.entry)
        const bIsDir = isDir(b.entry)
        if (aIsDir !== bIsDir) return aIsDir ? 1 : -1
        return naturalLess(a.entry.name, b.entry.name) ? -1
          : naturalLess(b.entry.name, a.entry.name) ? 1 : 0
      })

      for (const c of deduped) {
        used[c.index] = true
        result.push(c.entry)
        if (isDir(c.entry)) {
          processLevel(c.index, c.entry.depth)
        }
      }
    }

    processLevel(-1, -1)

    // Orphaned entries
    for (let i = 0; i < this.entries.length; i++) {
      if (!used[i]) result.push(this.entries[i])
    }

    this.entries = result
    this._index = null
  }
}

// ---- Inline range data ----

// rangeDataFor returns the ID lists, taken from lists, of the folded
// ranges among entries: one per range whose list some input carries, and
// nothing else. A list no input carries stays absent; none is invented.
// Lists are keyed by their own C4 ID, so the same key in two inputs is the
// same list. A resolved chain keeps the list of every range it holds and no
// list for a range a patch removed (c4 #159, design/range-data-through-
// operations.md; range-data vector, remove-chain.c4m). Through 2026-11-16
// c4ts kept every list a chain carried, so a removed range's list was
// written out for a range the state no longer held. Every operation that
// builds a c4m from c4m inputs calls it on its output.
export function rangeDataFor(entries: Entry[], ...lists: Map<string, string>[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const e of entries) {
    if (!e.isSequence || !e.c4id || e.c4id.isNil()) continue
    const key = e.c4id.toString()
    for (const l of lists) {
      const list = l.get(key)
      if (list === undefined) continue
      out.set(key, list)
      break
    }
  }
  return out
}

// The clock filter reads, once per call, for the time of the folders it
// changes. Tests set it with setFilterClock (not part of the package's API).
let filterNow: () => Date = () => new Date()
export function setFilterClock(clock: () => Date): void {
  filterNow = clock
}

/** The full path of p's parent folder ("a/b/" for "a/b/c" and "a/b/c/"), or "" at the root. */
function parentDirPath(p: string): string {
  const clean = p.endsWith('/') ? p.slice(0, -1) : p
  const i = clean.lastIndexOf('/')
  return i < 0 ? '' : clean.slice(0, i + 1)
}

// ---- Metadata Propagation ----

// The C4 ID of an empty listing: the ID of zero bytes. A directory with no
// listed children and this ID is known to be empty. (Exported for
// reconcile's completeness check; not part of the package's API.)
export const EMPTY_LISTING_ID =
  'c459dsjfscH38cYeXXYogktxf4Cd9ibshE3BHUo6a58hBXmRQdZrAkZzsWcbWtDg5oQstpDuni4Hirj75GEmTc1sFT'

// propagateMetadata resolves each null directory size from the directory's
// children, deepest first. A directory's timestamp is never touched: it is
// the directory's own modification time, never derived from its contents,
// so a null one stays null (the maintainer, 2026-11-24; c4 core #226).
// Through 1.0.26 a null directory timestamp was filled with the newest time
// among its children.
function propagateMetadata(entries: Entry[]): void {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (!isDir(entry)) continue

    // Robust null check: size may be -1, null, or undefined at runtime.
    if (entry.size >= 0) continue

    const children = getDirectoryChildren(entries, entry)
    // A directory with no listed children is empty (size 0) only when
    // its ID says so: an empty listing hashes to the empty-content ID.
    // A childless directory with no ID is one nobody read (a hand-written
    // line, or another tool's output; this line's scanner throws at a
    // directory it cannot read): its size stays null, because 0 beside
    // no ID would assert an emptiness nobody saw. A childless directory
    // with any other ID is collapsed: its listing lives under that ID,
    // not here, so its size cannot be derived and stays null. Through
    // 1.0.26 every childless directory gave 0, an invented value
    // computeC4ID then hashed (childless-dir vector). The scanner states
    // 0 for a directory it listed as empty.
    if (children.length === 0) {
      entry.size = entry.c4id?.toString() === EMPTY_LISTING_ID ? 0 : NULL_SIZE
    } else {
      entry.size = calculateDirectorySize(children)
    }
  }
}

/**
 * restateFolders states each folder in `folders` (entries of `entries`) as
 * an operation that made `entries` leaves it, deepest first. `was(dir)`
 * gives the same folder in each input, in order: its line and its children
 * there. A folder whose children are, line for line, those it had in one of
 * them, none of them changed, is that folder, unchanged (its C4 ID is that
 * of those lines), and takes the first such line's size, C4 ID and time.
 * Any other folder is changed: it keeps its mode and takes `now`; left with
 * nothing it is empty (size 0, the empty listing's C4 ID); otherwise its C4
 * ID is null, because c4ts hashes asynchronously and this is synchronous,
 * and its size is derived from its children, or null when a folder under it
 * changed too. Materialising the result and scanning it states the nulls.
 * It is the one folder rule filter and merge share.
 */
export function restateFolders(entries: Entry[], folders: Entry[], was: (dir: Entry) => Iterable<{ line: Entry; children: Entry[] }>, now: Date): void {
  const changed = new Set<Entry>()
  const unstated = new Set<Entry>() // changed folders whose C4 ID is null
  const lines = (es: Entry[]) => es.map(e => canonicalEntry(e)).sort()
  for (const dir of [...folders].sort((a, b) => b.depth - a.depth)) {
    const kids = getDirectoryChildren(entries, dir)
    if (kids.every(k => !changed.has(k))) {
      const a = lines(kids)
      let same: Entry | undefined
      for (const { line, children } of was(dir)) {
        if (children.length !== kids.length) continue
        const b = lines(children)
        if (a.every((l, i) => l === b[i])) { same = line; break }
      }
      if (same) {
        dir.size = same.size
        dir.c4id = same.c4id
        dir.timestamp = same.timestamp
        continue
      }
    }
    changed.add(dir)
    dir.timestamp = now
    if (kids.length === 0) {
      dir.c4id = C4ID.parse(EMPTY_LISTING_ID)
      dir.size = 0
      continue
    }
    dir.c4id = null
    dir.size = kids.some(k => unstated.has(k)) ? NULL_SIZE : calculateDirectorySize(kids)
    unstated.add(dir)
  }
}

/** The entry at entries[at] and everything under it. Internal: not exported from the package. */
export function blockAt(entries: Entry[], at: number): Entry[] {
  let end = at + 1
  while (end < entries.length && entries[end].depth > entries[at].depth) end++
  return entries.slice(at, end)
}

export function getDirectoryChildren(entries: Entry[], dir: Entry): Entry[] {
  const children: Entry[] = []
  let collecting = false
  for (const e of entries) {
    if (e === dir) { collecting = true; continue }
    if (collecting) {
      if (e.depth === dir.depth + 1) children.push(e)
      else if (e.depth <= dir.depth) break
    }
  }
  return children
}

function calculateDirectorySize(entries: Entry[]): number {
  let total = 0
  for (const e of entries) {
    if (!(e.size >= 0)) return -1
    total += e.size
  }
  total += c4mContentSize(entries)
  return total
}

/** Byte length of the canonical c4m text for one directory level. */
function c4mContentSize(entries: Entry[]): number {
  const encoder = new TextEncoder()
  let n = 0
  for (const e of entries) {
    n += encoder.encode(canonicalEntry(e)).byteLength + 1 // +1 for '\n'
  }
  return n
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  const val = bytes / Math.pow(1024, i)
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}
