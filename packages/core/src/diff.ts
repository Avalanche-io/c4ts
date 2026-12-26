import { type Entry, isDir, canonicalEntry, createEntry, NULL_SIZE } from './entry.js'
import { Manifest, EMPTY_LISTING_ID, blockAt, rangeDataFor, restateFolders, getDirectoryChildren, refuseFragment, byReference, carriedByRef, walkPaths } from './manifest.js'
import { C4Error, InvalidEntryError } from './errors.js'
import { C4ID } from './id.js'
import { sha512Sync } from './sha512.js'

/** Result of diffing two manifests. */
export interface DiffResult {
  added: Array<{ path: string; entry: Entry }>
  removed: Array<{ path: string; entry: Entry }>
  modified: Array<{ path: string; oldEntry: Entry; newEntry: Entry }>
}

/**
 * Compute the diff between two manifests.
 *
 * A folder both sides have, given on either as one line (its C4 ID, no
 * children listed), is compared by its C4 ID, as in the Go reference: with
 * one C4 ID on both sides it is the same folder and nothing under it
 * differs; with two, diff throws C4Error naming the folder, as what it holds
 * isn't here to compare. Through 1.0.28 it was taken for an empty folder,
 * and every file the other side listed in it was reported added or removed.
 */
export function diff(oldManifest: Manifest, newManifest: Manifest): DiffResult {
  refuseFragment(oldManifest, 'diff')
  refuseFragment(newManifest, 'diff')
  const result: DiffResult = { added: [], removed: [], modified: [] }

  // Build path maps
  const oldPaths = new Map<string, Entry>()
  for (const [path, entry] of oldManifest) {
    oldPaths.set(path, entry)
  }

  const newPaths = new Map<string, Entry>()
  for (const [path, entry] of newManifest) {
    newPaths.set(path, entry)
  }

  const same: string[] = [] // folders alike by C4 ID, one of them one line
  for (const path of [...oldPaths.keys()].sort()) {
    const a = oldPaths.get(path)!, b = newPaths.get(path)
    if (!b || !(carriedByRef(oldManifest, a) || carriedByRef(newManifest, b))) continue
    if (!sameID(a, b)) {
      throw new C4Error(
        `diff can't look inside the folder ${path} (C4 IDs ${a.c4id ?? '-'}, old, and ${b.c4id ?? '-'}, new), carried ` +
          'by reference (no children listed), and c4ts reads no store for listings; give both sides with its children listed',
      )
    }
    same.push(path)
  }
  for (const paths of same.length > 0 ? [oldPaths, newPaths] : []) {
    const skip = new Set(same)
    for (const path of [...paths.keys()]) {
      for (let i = path.indexOf('/'); i >= 0 && i < path.length - 1; i = path.indexOf('/', i + 1)) {
        if (!skip.has(path.slice(0, i + 1))) continue
        paths.delete(path)
        break
      }
    }
  }

  // Find removed and modified
  for (const [path, oldEntry] of oldPaths) {
    const newEntry = newPaths.get(path)
    if (!newEntry) {
      result.removed.push({ path, entry: oldEntry })
    } else if (!entriesEqual(oldEntry, newEntry)) {
      result.modified.push({ path, oldEntry, newEntry })
    }
  }

  // Find added
  for (const [path, newEntry] of newPaths) {
    if (!oldPaths.has(path)) {
      result.added.push({ path, entry: newEntry })
    }
  }

  return result
}

/**
 * Check if two entries are identical. As in the Go reference, when both
 * carry a C4 ID the entries are equal by identity and mode alone — a
 * directory's own mtime, or a file's, is not a modification when the
 * content it names is unchanged. Otherwise every canonical field must match.
 */
function entriesEqual(a: Entry, b: Entry): boolean {
  if (a.c4id && b.c4id && !a.c4id.isNil() && !b.c4id.isNil()) {
    return a.c4id.equals(b.c4id) && a.mode === b.mode && a.modeType === b.modeType
  }
  return canonicalEntry(a) === canonicalEntry(b)
}

/**
 * The patch identity rule (SPECIFICATION.md "Patch Entry Semantics": "All
 * fields identical means: same name, mode, timestamp, size, C4 ID, and
 * target"), as Go's entriesIdentical: the canonical lines match, so every
 * field matches at the format's resolution. Patches use it in both
 * directions: a restatement is a removal only when it is identical, and a
 * patch restates every entry whose line differs. entriesEqual above is
 * diff()'s looser "modified" test and must never decide either; through
 * 1.0.25 it decided both, so a change of time alone was left out of the
 * patches c4ts wrote, and a time-only restatement in a patch it read
 * removed the file.
 */
function entriesIdentical(a: Entry, b: Entry): boolean {
  return canonicalEntry(a) === canonicalEntry(b)
}

/** Merge result. */
export interface MergeResult {
  merged: Manifest
  conflicts: MergeConflict[]
}

/** A merge conflict. */
export interface MergeConflict {
  path: string
  base: Entry | undefined
  local: Entry
  remote: Entry
}

// mergeNow is the clock merge reads, once per call, for the time of the
// folders it changes. Tests set it with setMergeClock (not part of the
// package's API).
let mergeNow: () => Date = () => new Date()
export function setMergeClock(clock: () => Date): void {
  mergeNow = clock
}

/**
 * Three-way merge of manifests, as the Go reference's c4m.Merge. Every
 * path is taken from the side that changed it relative to base; the same
 * change on both sides is taken once; a file with two contents is a
 * conflict, the newer entry keeping the name and the other kept under
 * NAME.conflict; a file on one side and a folder of the same name on the
 * other is a conflict on that name, both entries kept as they are. The
 * result is in tree order, every entry under its own folder.
 *
 * A folder the merge changes takes the time of the merge and, because this
 * is synchronous and c4ts hashes asynchronously, a null C4 ID, and a null
 * size when a folder under it changed too, as filter's do (restateFolders);
 * materialising the result and scanning it states them. A folder that holds
 * what the same folder holds in an input is that folder, unchanged, and
 * keeps that input's size, C4 ID and time, a null one included: the input
 * its line came from first, then local, remote and base. Through 1.0.28
 * only the first was asked, so a folder unchanged from the remote side,
 * with anything local lacked under it, took the time of the merge. A folder
 * the merge leaves with nothing in it is an empty folder: size 0, the empty
 * listing's C4 ID. Through 1.0.28 it kept its line, C4 ID included, and so
 * read as the folder it had been, given as one line.
 *
 * A folder given as one line (its C4 ID, no children listed) is merged as
 * it stands where the answer doesn't depend on what it holds. Where it
 * does, merge throws C4Error naming the folder: c4ts reads no store for
 * its listing. (A listing one input has answers for the same folder in
 * another.) Through 1.0.28 such a folder was taken for an empty one and
 * its files were left out.
 *
 * A merged manifest that names both `p` and `p/` describes no folder a disk
 * can hold: resolve every conflict before using the result.
 *
 * Through 1.0.26 merge reported a folder both sides touched as a conflict
 * and dropped its line, leaving its children at their depth under another
 * folder or none; it reported no file-and-folder clash; and it dropped
 * both versions of a file with two contents.
 */
export function merge(base: Manifest, local: Manifest, remote: Manifest): MergeResult {
  for (const m of [base, local, remote]) refuseFragment(m, 'merge')
  const inputs = shareListings([base, local, remote].map(m => ({ m, at: new Map([...m]) })))
  ;[base, local, remote] = inputs.map(i => i.m)
  const [bm, lm, rm] = inputs.map(i => i.at)
  refuseUnseen(inputs[0], inputs[1], inputs[2])
  const merged = new Map<string, Entry>()
  const lineFrom = new Map<Entry, { m: Manifest; e: Entry }>() // a merged folder -> its line's input
  const conflicts: MergeConflict[] = []
  const take = (p: string, e: Entry, m: Manifest) => {
    const c = { ...e }
    merged.set(p, c)
    if (isDir(e)) lineFrom.set(c, { m, e })
  }
  const conflict = (p: string, l: Entry | undefined, r: Entry | undefined) => {
    const b = bm.get(p)
    conflicts.push({ path: p, base: b, local: l ?? b!, remote: r ?? b! })
    if (!l) { take(p, r!, remote); return }
    if (!r) { take(p, l, local); return }
    // The newer entry keeps the name; the other is kept as NAME.conflict.
    const [winner, wm, loser, lsm] = r.timestamp.getTime() > l.timestamp.getTime()
      ? [r, remote, l, local] : [l, local, r, remote]
    take(p, winner, wm)
    take(conflictName(p), loser, lsm)
  }

  const all = [...new Set([...bm.keys(), ...lm.keys(), ...rm.keys()])].sort()
  for (const p of all) {
    const b = bm.get(p), l = lm.get(p), r = rm.get(p)
    if (!b) {
      if (l && !r) take(p, l, local)
      else if (!l && r) take(p, r, remote)
      else if (l && r) mergeEqual(l, r) ? take(p, l, local) : conflict(p, l, r)
      continue
    }
    if (l && r) {
      const lChanged = !mergeEqual(b, l), rChanged = !mergeEqual(b, r)
      if (!lChanged && !rChanged) take(p, b, base)
      else if (lChanged && !rChanged) take(p, l, local)
      else if (!lChanged && rChanged) take(p, r, remote)
      else mergeEqual(l, r) ? take(p, l, local) : conflict(p, l, r)
    } else if (l && !r) {
      if (!mergeEqual(b, l)) conflict(p, l, undefined) // modified here, removed there
    } else if (!l && r) {
      if (!mergeEqual(b, r)) conflict(p, undefined, r)
    }
    // Removed on both sides: agreed.
  }

  reportKindClashes(merged, conflicts, lm, rm)
  ensureMergedFolders(merged)

  const out = new Manifest()
  out.version = local.version
  out.entries = [...merged.keys()].sort().map(p => {
    const e = merged.get(p)!
    e.name = pathEntryName(p)
    e.depth = pathDepth(p)
    return e
  })
  out.sortEntries()

  // Every folder that lists children, or that the merge emptied, is
  // restated; one that every input has as one line keeps its line.
  const pathOf = new Map([...merged].map(([p, e]) => [e, p]))
  const folders = out.entries.filter(e => isDir(e) &&
    (getDirectoryChildren(out.entries, e).length > 0 || !carriedWhole(pathOf.get(e)!, inputs)))
  const now = new Date(Math.floor(mergeNow().getTime() / 1000) * 1000)
  restateFolders(out.entries, folders, dir => {
    const p = pathOf.get(dir)!
    const src = lineFrom.get(dir)
    const same = src ? [src] : []
    for (const [m, at] of [[local, lm], [remote, rm], [base, bm]] as const) {
      const e = at.get(p)
      if (e) same.push({ m, e })
    }
    // An input's folder with nothing listed is only the empty folder when
    // its C4 ID says so.
    return same.map(({ m, e }) => ({ line: e, children: m.children(e) }))
      .filter(({ line, children }) => children.length > 0 || line.c4id?.toString() === EMPTY_LISTING_ID)
  }, now)

  // The merged state carries the ID list of every range it holds, from
  // whichever input has it, and none for a range it does not, as a merge
  // carries a subdirectory's listing (c4 #159; range-data vector,
  // merged.c4m).
  out.rangeData = rangeDataFor(out.entries, base.rangeData, local.rangeData, remote.rangeData)
  return { merged: out, conflicts }
}

/** One input of a merge, and its entries by full path. */
interface MergeInput { m: Manifest; at: Map<string, Entry> }

// refuseUnseen refuses a merge whose answer depends on what a folder carried
// by reference holds, naming the first such folder. As c4m.unseenInMerge.
function refuseUnseen(base: MergeInput, local: MergeInput, remote: MergeInput): void {
  const paths = [...new Set([...base.at.keys(), ...local.at.keys(), ...remote.at.keys()])].sort()
  const unseen = paths.find(p => p.endsWith('/') && needsListing(p, base, local, remote))
  if (unseen === undefined) return
  throw new C4Error(
    `merge can't look inside the folder ${unseen}, carried by reference (no children listed), and c4ts ` +
      'reads no store for listings; give every input with its children listed',
  )
}

// needsListing reports whether merging the folder at p needs the listing of
// an input that carries it by reference, as c4m.needsListing. shareListings
// has run, so no input lists a folder that another carries by the same C4
// ID. It does not where:
//   - only one side has the folder and the base doesn't: its line is kept;
//   - the base doesn't have it, and both sides have the same folder by C4
//     ID, which one of them lists: what it lists is the result;
//   - every input that has it carries the same folder, by C4 ID: its line is
//     kept, or it is gone where one side removed it;
//   - the base and one side carry the same folder and the other side's is
//     listed: that side's folder is the result, whole.
function needsListing(p: string, base: MergeInput, local: MergeInput, remote: MergeInput): boolean {
  const b = base.at.get(p), l = local.at.get(p), r = remote.at.get(p)
  const bRef = b !== undefined && carriedByRef(base.m, b)
  const lRef = l !== undefined && carriedByRef(local.m, l)
  const rRef = r !== undefined && carriedByRef(remote.m, r)
  if (!bRef && !lRef && !rRef) return false
  if (!b && (!l || !r)) return false
  if ((!b || bRef) && (!l || lRef) && (!r || rRef)) {
    const have = [b, l, r].filter((e): e is Entry => e !== undefined)
    return !have.every(e => sameID(e, have[0]))
  }
  if (!b && lRef) return !sameID(l!, r!) || !isListingOf(remote.m.children(r!), r!.c4id!)
  if (!b && rRef) return !sameID(l!, r!) || !isListingOf(local.m.children(l!), l!.c4id!)
  if (bRef && lRef && r && !rRef) return !sameID(b, l)
  if (bRef && rRef && l && !lRef) return !sameID(b, r)
  return true
}

// shareListings gives every folder one input carries by reference the
// children another input lists at the same path, where they are the listing
// with that C4 ID: one C4 ID is one listing. Each input's children there are
// tried in order, and used only when they hash to the ID (isListingOf), so a
// folder listed in part, or edited under its old C4 ID, answers for no
// other, and only when they name every folder among them (statesAll). As c4m.shareListings. The inputs are not changed.
function shareListings(inputs: MergeInput[]): MergeInput[] {
  if (!inputs.some(({ m }) => m.entries.some(e => carriedByRef(m, e)))) return inputs
  const found = new Map<string, Entry[] | undefined>()
  // The listing with e's C4 ID, from the first input that has it at p.
  const listing = (p: string, e: Entry): Entry[] | undefined => {
    const key = `${e.c4id} ${p}`
    if (!found.has(key)) {
      found.set(key, inputs.flatMap(({ m, at }) => {
        const other = at.get(p)
        return other?.c4id && !other.c4id.isNil() ? [m.children(other)] : []
      }).find(kids => kids.length > 0 && statesAll(kids) && isListingOf(kids, e.c4id!)))
    }
    return found.get(key)
  }
  return inputs.map(({ m, at }) => {
    const out = new Manifest()
    out.version = m.version
    out.rangeData = m.rangeData
    const newAt = new Map<string, Entry>()
    // A shared child may be one line too, and listed by a third input.
    const add = (p: string, e: Entry, oneLine: boolean) => {
      out.entries.push(e)
      newAt.set(p, e)
      if (oneLine) for (const k of listing(p, e) ?? []) add(p + k.name, k, isDir(k) && k.c4id !== null && !k.c4id.isNil())
    }
    for (const [p, e] of at) add(p, e, carriedByRef(m, e))
    return { m: out, at: newAt }
  })
}

// statesAll reports whether entries, one folder's children, name every
// folder among them by a C4 ID. Where one is null, what that folder holds was
// never stated, so two inputs with this listing can still differ in it.
function statesAll(entries: Entry[]): boolean {
  return entries.every(e => !isDir(e) || (e.c4id !== null && !e.c4id.isNil()))
}

// isListingOf reports whether entries, one folder's children, are the
// listing whose C4 ID is id. merge and applyPatch, which it serves, are
// synchronous and Web Crypto isn't, so the hash is sha512Sync's; the text is
// computeC4ID's. This is that hash's only caller. It answers yes or no: no
// C4 ID it computes is given out.
function isListingOf(entries: Entry[], id: C4ID): boolean {
  const listing = new Manifest()
  listing.entries = entries.map(e => ({ ...e, depth: 0 }))
  listing.canonicalize()
  return new C4ID(sha512Sync(new TextEncoder().encode(listing.canonical()))).equals(id)
}

// carriedWhole reports whether the folder at p, which the merge result lists
// nothing under, is what each input that has it says: nothing listed under
// it there either, and one C4 ID throughout. (Where one of them is null, what
// the folder holds was never stated, and its line is kept.) As
// c4m.carriedWhole.
function carriedWhole(p: string, inputs: MergeInput[]): boolean {
  const lines: Entry[] = []
  for (const { m, at } of inputs) {
    const e = at.get(p)
    if (!e) continue
    if (m.children(e).length > 0) return false
    lines.push(e)
  }
  return lines.every(e => sameID(e, lines[0])) || lines.some(e => e.c4id === null || e.c4id.isNil())
}

/** Whether two entries state one C4 ID; two null ones do, as in Go. */
function sameID(a: Entry, b: Entry): boolean {
  const aNull = a.c4id === null || a.c4id.isNil(), bNull = b.c4id === null || b.c4id.isNil()
  return aNull || bNull ? aNull === bNull : a.c4id!.equals(b.c4id!)
}

// mergeEqual: two files are the same change when they name the same
// content; two folders when both exist with the same flow; two links when
// they point at the same target, as c4m.mergeEqual. A file whose C4 ID is
// null names no content, so two such files are the same change only when
// their lines are identical: a null is "not known", never "the same".
function mergeEqual(a: Entry, b: Entry): boolean {
  if (isDir(a) !== isDir(b)) return false
  if (isDir(a)) return a.flowDirection === b.flowDirection && a.flowTarget === b.flowTarget
  if (a.modeType === 'l' || b.modeType === 'l') return a.modeType === b.modeType && a.target === b.target
  if (a.c4id === null || b.c4id === null || a.c4id.isNil() || b.c4id.isNil()) return canonicalEntry(a) === canonicalEntry(b)
  return a.c4id.equals(b.c4id)
}

function conflictName(p: string): string {
  return p.endsWith('/') ? p.slice(0, -1) + '.conflict/' : p + '.conflict'
}

// reportKindClashes reports each name the merge holds both as a file (p)
// and as a folder (p/), one from each side, as a conflict on p, both
// entries kept as they are. Where p already has a conflict it is completed
// rather than a second one recorded. As c4m.reportKindClashes.
function reportKindClashes(merged: Map<string, Entry>, conflicts: MergeConflict[], lm: Map<string, Entry>, rm: Map<string, Entry>): void {
  const names = [...merged.keys()].filter(p => !p.endsWith('/') && merged.has(p + '/')).sort()
  for (const p of names) {
    const dir = p + '/'
    const lf = lm.has(p), ld = lm.has(dir), rf = rm.has(p), rd = rm.has(dir)
    let l: Entry, r: Entry
    if (lf && !ld && rd && !rf) { l = lm.get(p)!; r = rm.get(dir)! } else if (ld && !lf && rf && !rd) { l = lm.get(dir)!; r = rm.get(p)! } else continue
    const existing = conflicts.find(c => c.path === p || c.path === dir)
    if (existing) {
      existing.path = p
      existing.local ??= l
      existing.remote ??= r
    } else {
      conflicts.push({ path: p, base: undefined, local: l, remote: r })
    }
  }
}

// ensureMergedFolders adds a folder line for every folder the merged paths
// imply and none of the inputs stated; restateFolders then states it.
function ensureMergedFolders(merged: Map<string, Entry>): void {
  for (const p of [...merged.keys()]) {
    const parts = p.replace(/\/$/, '').split('/')
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/') + '/'
      if (!merged.has(dir)) merged.set(dir, createEntry({ mode: 0o755, modeType: 'd', name: parts[i - 1] + '/', depth: i - 1 }))
    }
  }
}

function pathDepth(p: string): number {
  return (p.endsWith('/') ? p.slice(0, -1) : p).split('/').length - 1
}

function pathEntryName(p: string): string {
  const dir = p.endsWith('/')
  const parts = (dir ? p.slice(0, -1) : p).split('/')
  return parts[parts.length - 1] + (dir ? '/' : '')
}

/** Apply a patch manifest to a base manifest.
 * Patch semantics, matched by full path (SPECIFICATION.md "Patch Entry
 * Semantics", erratum 2026-07-31):
 * - Path exists only in patch: addition
 * - Path exists in both, any field differs: modification (patch replaces)
 * - Path exists in both, all fields identical, no child follows it in the
 *   patch: removal, of the entry and of every descendant under it
 * - Path exists in both, all fields identical, a child follows it in the
 *   patch: deepening — the entry is unchanged and the children are applied
 *
 * A restatement that declares children is not removing their parent.
 * Breadth-first discovery learns a directory's children before it learns
 * anything about the directory itself, so the parent line is necessarily
 * restated unchanged before them; reading that as a removal silently
 * discarded the directory, the children just declared, and everything the
 * patch never mentioned beneath it. To remove a subtree, restate the
 * directory alone.
 *
 * A patch that lists anything under a folder the base gives as one line (its
 * C4 ID, no children listed) is applied to that folder's whole listing,
 * which c4ts reads no store for: applyPatch throws C4Error naming the
 * folder. Through 1.0.28 the patch's own children were taken for all the
 * folder holds.
 *
 * A folder line the patch adds or changes, with entries under it, states the
 * C4 ID and, when not null, the size of what the folder holds once the whole
 * patch is applied. Both are checked, and applyPatch throws
 * InvalidEntryError naming the folder when either is wrong; neither is
 * derived again to fit. A line restated byte for byte is context for what is
 * under it and isn't checked, nor is one with a null C4 ID. Nor may a patch
 * give a folder another C4 ID with nothing listed under it where the base
 * lists the folder's children: kept, they would sit under a line naming
 * others. That is InvalidEntryError too. Through 1.0.28 both were applied.
 */
export function applyPatch(base: Manifest, patch: Manifest): Manifest {
  refuseFragment(base, 'applyPatch')
  // A patch that names its base (its first line a bare C4 ID) applies only
  // onto that state, which this synchronous function can't check (c4ts
  // hashes asynchronously): refused, naming the base. Parsing the base's
  // c4m followed by the patch applies it, with the C4 ID checked. Through
  // 1.0.27 it was applied onto any state, unchecked.
  if (patch.base) {
    throw new C4Error(
      `the patch names base ${patch.base.toString()}; applyPatch can't check that the state it is ` +
        "given is that base (c4ts hashes asynchronously); make it whole first (parse the base's c4m " +
        'followed by this patch, which checks it)',
    )
  }
  const result = base.copy()

  // Insertion-ordered path map of the base; sortEntries restores tree order.
  const byPath = new Map<string, Entry>()
  for (const [path, entry] of result) {
    byPath.set(path, entry)
  }

  // The folders the patch lists something under.
  const declaring = new Set<string>()
  for (const [path] of patch) {
    for (let i = path.indexOf('/'); i >= 0 && i < path.length - 1; i = path.indexOf('/', i + 1)) declaring.add(path.slice(0, i + 1))
  }
  const declaresChildren = (dirPath: string): boolean => declaring.has(dirPath)
  const restated = new Set<string>() // folder lines to check once the patch is applied

  for (const [path, patchEntry] of patch) {
    const existing = byPath.get(path)
    const held = base.get(path)
    if (held && carriedByRef(base, held) && declaresChildren(path)) {
      throw new C4Error(
        `applyPatch can't look inside the folder ${path} (C4 ID ${held.c4id}), carried by reference (no ` +
          'children listed), and c4ts reads no store for listings; give the base with its children listed',
      )
    }
    if (existing && entriesIdentical(existing, patchEntry)) {
      if (isDir(patchEntry) && declaresChildren(path)) {
        // Deepening: the directory stays as the base holds it; its
        // children are applied by their own lines.
        continue
      }
      // Removal: the entry and, for a directory, everything under it.
      // Directory paths end in '/', so the prefix names exactly its subtree.
      byPath.delete(path)
      if (isDir(existing)) {
        for (const p of Array.from(byPath.keys())) {
          if (p.startsWith(path)) byPath.delete(p)
        }
      }
      continue
    }
    if (held && isDir(held) && !declaresChildren(path) && base.children(held).length > 0 &&
        held.c4id !== null && !held.c4id.isNil() && patchEntry.c4id !== null && !patchEntry.c4id.isNil() && !sameID(held, patchEntry)) {
      throw new InvalidEntryError(
        `${path} is restated by the C4 ID ${patchEntry.c4id} with nothing listed under it, where the state lists the ` +
          `children of ${held.c4id}: kept, they would sit under a line naming others, so the patch is refused; list ` +
          'the children that change',
      )
    }
    // Modification, or addition.
    byPath.set(path, { ...patchEntry })
    if (isDir(patchEntry) && declaresChildren(path) && patchEntry.c4id !== null && !patchEntry.c4id.isNil()) restated.add(path)
  }

  // Entries in full-path order, so each directory precedes its whole
  // subtree, contiguously; sortEntries then orders siblings canonically.
  // Through 2026-11-16 they kept the path map's insertion order, so an
  // addition went to the end and sortEntries attached it to the last
  // directory at its parent's depth: patching a/new.txt in while b/ also
  // changed wrote b/new.txt (the patchDiff section-order test).
  result.entries = Array.from(byPath.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, e]) => e)
  result.invalidateIndex()
  result.sortEntries()
  checkRestated(result, restated)
  // The patched state carries the ID list of every range it holds, from
  // the base or the patch, and none for a range the patch removed (c4
  // #159; range-data vector, add.c4m onto plain.c4m). Through 2026-11-16
  // it kept the base's lists alone, so a range the patch added lost its
  // frames' C4 IDs, and a removed range kept its list.
  result.rangeData = rangeDataFor(result.entries, base.rangeData, patch.rangeData)
  return result
}

// checkRestated refuses a folder of m, at a path in restated, whose stated C4
// ID is not that of what m lists in it, or whose stated size, when not null,
// is not the one its contents give. As c4m.checkRestated. Nothing in m is
// changed. A folder is checked before the one above it, whose own C4 ID and
// size count its line, so the refusal names the line that is wrong. The error
// gives the size, which is a sum; it gives no C4 ID but the stated one
// (isListingOf).
function checkRestated(m: Manifest, restated: Set<string>): void {
  if (restated.size === 0) return
  const lines = [...m]
  for (let i = lines.length - 1; i >= 0; i--) {
    const [path, dir] = lines[i]
    if (!restated.has(path)) continue
    if (!isListingOf(m.children(dir), dir.c4id!)) {
      throw new InvalidEntryError(
        `the folder ${path} states C4 ID ${dir.c4id}, which is not that of what it holds after the patch: its line ` +
          'is not the folder it lists, so the patch is refused',
      )
    }
    if (!(dir.size >= 0)) continue
    const held = new Manifest()
    held.entries = blockAt(m.entries, i).map(e => ({ ...e }))
    held.entries[0].size = NULL_SIZE
    held.canonicalize() // derives the size from what is under it
    const size = held.entries[0].size
    if (size !== dir.size) {
      throw new InvalidEntryError(
        `the folder ${path} states size ${dir.size}; what it holds after the patch gives size ${size >= 0 ? size : '-'}: ` +
          'its line is not the folder it lists, so the patch is refused',
      )
    }
  }
}

/** Compute the patch between old and new manifests. */
export interface PatchResult {
  oldID: string   // C4 ID of the old manifest
  patch: Manifest // Entries to apply
}

/**
 * Refuse to write a patch that would have to look inside a folder carried
 * by reference (a folder line with no children listed). patchDiff compares
 * the children of a folder both sides hold, and c4ts reads no store for
 * listings, so such a folder would be compared as if it were empty. Through
 * 1.0.27 it was: given A in one-level form and B whole, the patch
 * restated the subfolder's unchanged file, which reads as its removal, and
 * A plus that patch was neither A nor B; between A whole and its own
 * one-level form, the patch removed a file. Refused, naming each folder,
 * when both sides hold the folder and they are not the same folder by
 * reference (one C4 ID). A folder only one side holds is added or removed
 * whole, by its line.
 */
function refuseBlind(oldManifest: Manifest, newManifest: Manifest): void {
  const oldRef = byReference(oldManifest), newRef = byReference(newManifest)
  const dirs = (m: Manifest) => new Set([...walkPaths(m)].filter(([, e]) => isDir(e)).map(([p]) => p))
  const oldDirs = dirs(oldManifest), newDirs = dirs(newManifest)
  const blind: string[] = []
  for (const path of [...new Set([...oldRef.keys(), ...newRef.keys()])].sort()) {
    if (!oldDirs.has(path) || !newDirs.has(path)) continue // added or removed whole
    const a = oldRef.get(path), b = newRef.get(path)
    if (a !== undefined && b !== undefined && a !== null && a === b) continue // the same folder by reference
    const id = a !== undefined ? a : b
    blind.push(`  ${path}: ${id ?? 'no C4 ID, size unknown'}`)
  }
  if (blind.length > 0) {
    throw new C4Error(
      `patchDiff can't look inside ${blind.length} folder${blind.length === 1 ? '' : 's'} carried by ` +
        "reference (no children listed), and c4ts reads no store for listings; give both sides with " +
        'their children listed:\n' + blind.join('\n'),
    )
  }
}

export async function patchDiff(oldManifest: Manifest, newManifest: Manifest): Promise<PatchResult> {
  refuseFragment(oldManifest, 'patchDiff')
  refuseFragment(newManifest, 'patchDiff')
  refuseBlind(oldManifest, newManifest)
  const oldPaths = new Map<string, Entry>()
  for (const [path, entry] of oldManifest) oldPaths.set(path, entry)
  const newPaths = new Map<string, Entry>()
  for (const [path, entry] of newManifest) newPaths.set(path, entry)

  const added: Entry[] = []
  const modified: Entry[] = []
  const removed: Entry[] = []
  // Every patch line, keyed by its full path, so the section can be written
  // in tree order below.
  const lines: Array<{ path: string; entry: Entry }> = []
  // A removed directory is restated alone: restated with children under it,
  // it would be deepened, never removed (SPECIFICATION.md "Patch Entry
  // Semantics", erratum 2026-07-31), as core's PatchDiff writes it. So no
  // removal line is written for anything under a removed directory. Through
  // 2026-11-16 each removed child was restated too, and c4ts's own patch for
  // removing a directory read as a deepen.
  const removedDirs = new Set<string>()
  for (const [path, oldEntry] of oldPaths) {
    if (isDir(oldEntry) && !newPaths.has(path)) removedDirs.add(path)
  }
  const underRemovedDir = (path: string): boolean => {
    for (let i = path.indexOf('/'); i >= 0 && i < path.length - 1; i = path.indexOf('/', i + 1)) {
      if (removedDirs.has(path.slice(0, i + 1))) return true
    }
    return false
  }
  for (const [path, oldEntry] of oldPaths) {
    const newEntry = newPaths.get(path)
    if (!newEntry) {
      if (underRemovedDir(path)) continue // its directory's line removes it
      removed.push(oldEntry)
      lines.push({ path, entry: oldEntry }) // removal: restate it exactly
    } else if (!entriesIdentical(oldEntry, newEntry)) {
      // Any field differs, a time or a mode alone included: the new line.
      modified.push(newEntry)
      lines.push({ path, entry: newEntry })
    }
  }
  for (const [path, newEntry] of newPaths) {
    if (!oldPaths.has(path)) {
      added.push(newEntry)
      lines.push({ path, entry: newEntry })
    }
  }

  // A line under a folder needs the folder's line before it. A folder that
  // both sides hold by an identical line (a null C4 ID, say, at the same size
  // and time) has none yet: restated with children under it, it is deepened,
  // as core's PatchDiff writes it. Through 1.0.28 it was left out, so what
  // changed under it was written, and applied, under the folder before it.
  const written = new Set(lines.map(l => l.path))
  for (const { path } of [...lines]) {
    for (let i = path.indexOf('/'); i >= 0 && i < path.length - 1; i = path.indexOf('/', i + 1)) {
      const dir = path.slice(0, i + 1)
      if (written.has(dir)) continue
      written.add(dir)
      const entry = newPaths.get(dir)
      if (entry) lines.push({ path: dir, entry })
    }
  }

  // The section is written in tree order: sorted by full path, a directory
  // comes before everything under it and its subtree is contiguous, so the
  // encoder's sibling sort can then put files before directories, as every
  // canonical listing does (the shared changeset vector, c4 #175). Through
  // 2026-11-16 the lines went in as additions, modifications, removals, so
  // an added file could precede its own directory's line and was written
  // after a sibling directory's subtree: the bytes were not c4 diff's.
  lines.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const patch = Manifest.create()
  for (const { entry } of lines) patch.addEntry({ ...entry })
  patch.sortEntries()
  // The patch carries the lists of the ranges it adds or changes, from the
  // new side; a removal line names a range the new state does not hold, so
  // it takes none (c4 #159; range-data vector, add.c4m and remove.c4m).
  // Through 2026-11-16 a patch carried no lists at all.
  patch.rangeData = rangeDataFor([...added, ...modified], newManifest.rangeData)

  const oldID = await oldManifest.computeC4ID()
  return { oldID: oldID.toString(), patch }
}
