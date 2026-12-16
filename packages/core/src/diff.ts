import { type Entry, isDir, canonicalEntry, createEntry } from './entry.js'
import { Manifest, rangeDataFor, restateFolders, getDirectoryChildren, refuseFragment, byReference, walkPaths } from './manifest.js'
import { C4Error } from './errors.js'

/** Result of diffing two manifests. */
export interface DiffResult {
  added: Array<{ path: string; entry: Entry }>
  removed: Array<{ path: string; entry: Entry }>
  modified: Array<{ path: string; oldEntry: Entry; newEntry: Entry }>
}

/** Compute the diff between two manifests. */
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
 * materialising the result and scanning it states them. A folder it
 * doesn't change keeps its line.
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
  const byPath = (m: Manifest) => new Map<string, Entry>([...m])
  const bm = byPath(base), lm = byPath(local), rm = byPath(remote)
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

  // Every folder that holds children is restated; one carried by
  // reference (no children listed) keeps its line, as in the reference.
  const folders = out.entries.filter(e => isDir(e) && getDirectoryChildren(out.entries, e).length > 0)
  const now = new Date(Math.floor(mergeNow().getTime() / 1000) * 1000)
  restateFolders(out.entries, folders, dir => {
    const src = lineFrom.get(dir)
    return src ? getDirectoryChildren(src.m.entries, src.e) : undefined
  }, now)

  // The merged state carries the ID list of every range it holds, from
  // whichever input has it, and none for a range it does not, as a merge
  // carries a subdirectory's listing (c4 #159; range-data vector,
  // merged.c4m).
  out.rangeData = rangeDataFor(out.entries, base.rangeData, local.rangeData, remote.rangeData)
  return { merged: out, conflicts }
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
 */
export function applyPatch(base: Manifest, patch: Manifest): Manifest {
  refuseFragment(base, 'applyPatch')
  // A patch that names its base (its first line a bare C4 ID) applies only
  // onto that state, which this synchronous function can't check (c4ts
  // hashes asynchronously): refused, naming the base. Parsing the base's
  // c4m followed by the patch applies it, with the C4 ID checked. Through
  // the 1.0.28 gate it was applied onto any state, unchecked.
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

  const patchPaths: string[] = []
  for (const [path] of patch) {
    patchPaths.push(path)
  }
  const declaresChildren = (dirPath: string): boolean =>
    patchPaths.some(p => p !== dirPath && p.startsWith(dirPath))

  for (const [path, patchEntry] of patch) {
    const existing = byPath.get(path)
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
    // Modification, or addition.
    byPath.set(path, { ...patchEntry })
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
  // The patched state carries the ID list of every range it holds, from
  // the base or the patch, and none for a range the patch removed (c4
  // #159; range-data vector, add.c4m onto plain.c4m). Through 2026-11-16
  // it kept the base's lists alone, so a range the patch added lost its
  // frames' C4 IDs, and a removed range kept its list.
  result.rangeData = rangeDataFor(result.entries, base.rangeData, patch.rangeData)
  return result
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
