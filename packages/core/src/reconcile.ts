import type { C4ID } from './id.js'
import { identifyBytes } from './id.js'
import type { FileSystem } from './filesystem.js'
import { streamToBytes, bytesToStream, joinPath, FileNotFoundError } from './filesystem.js'
import type { Store } from './store.js'
import { type Manifest, EMPTY_LISTING_ID, walkPaths } from './manifest.js'
import { type Entry, isDir, NULL_TIMESTAMP, timestampIsNull } from './entry.js'
import { C4Error } from './errors.js'

/** Types of operations the reconciler can perform. */
export type ReconcileOpType = 'mkdir' | 'create' | 'update' | 'remove' | 'rmdir'

/** A single reconciliation operation. */
export interface ReconcileOp {
  type: ReconcileOpType
  path: string
  entry?: Entry
}

/** Plan computed by the reconciler before execution. */
export interface ReconcilePlan {
  operations: ReconcileOp[]
  missing: string[]    // C4 IDs needed but not in store
  skipped: string[]    // paths already correct
  /**
   * Every directory the c4m holds, with its entry. apply sets each one's
   * recorded time and mode after all operations, deepest first, because
   * writing a child changes a directory's mtime on a real filesystem.
   */
  directories?: Array<{ path: string; entry: Entry }>
}

/** Result of executing a reconciliation plan. */
export interface ReconcileResult {
  created: number
  updated: number
  removed: number
  skipped: number
  errors: Array<{ path: string; error: Error }>
}

export interface ReconcileOptions {
  progress?: (op: ReconcileOpType, path: string, index: number, total: number) => void
  dryRun?: boolean
  /**
   * Go on, with no store, even though files would be removed or written
   * over whose bytes would then be in the result nowhere (see apply). This
   * is the caller saying, for this call, that losing them is meant. With a
   * store the bytes are kept in it first; then this matters only for a file
   * whose bytes couldn't be kept (one that can't be read, or that the store
   * didn't take and give back): the run goes on past it, keeping nothing of
   * it, where without this it would be refused before any change.
   */
  withoutKeeping?: boolean
}

/**
 * For each plan, the C4 ID of every file its target holds, and of every file
 * the plan leaves in place (already the target's bytes), kept beside the
 * plan so apply can tell which bytes it would lose.
 */
const planTargetIDs = new WeakMap<ReconcilePlan, { all: Set<string>; inPlace: Set<string> }>()

/**
 * Plan reconciliation: determine what operations are needed to make
 * the filesystem at rootPath match the manifest.
 */
export async function plan(
  manifest: Manifest,
  fs: FileSystem,
  rootPath: string,
  store?: Store,
): Promise<ReconcilePlan> {
  refuseIncomplete(manifest)
  const operations: ReconcileOp[] = []
  const missing: string[] = []
  const skipped: string[] = []

  // Build desired state from manifest
  const desired = new Map<string, Entry>()
  const desiredDirs = new Set<string>()
  const directories: Array<{ path: string; entry: Entry }> = []
  for (const [path, entry] of manifest) {
    if (isDir(entry)) {
      desiredDirs.add(path)
      directories.push({ path, entry })
    } else {
      desired.set(path, entry)
    }
  }

  // Collect what actually exists on disk
  const actual = new Map<string, boolean>() // path -> isDir
  await collectExisting(fs, rootPath, '', actual)

  // A name that changes kind. A non-folder is removed just before a folder
  // is made at its path, and a file is created just after the emptied
  // folder at its path is removed. Nothing else moves. Through 1.0.26 the
  // folder was looked for with its trailing slash, which NodeFS reads as
  // absent when a file has the name (ENOTDIR), so the file was removed
  // last, after the mkdir and the creates under it had failed; and a folder
  // becoming a file was planned as a file removal and a create, before its
  // contents were removed, and was never removed itself.
  const replacedFiles = new Set<string>() // a file where a folder goes
  const afterRmdir = new Map<string, ReconcileOp>() // a file where a folder is

  // Phase 1: directories to create (sorted by depth for correct ordering)
  const sortedDirs = [...desiredDirs].sort()
  for (const dir of sortedDirs) {
    const name = dir.replace(/\/$/, '')
    try {
      const stat = await fs.stat(joinPath(rootPath, name))
      if (!stat.isDirectory) {
        operations.push({ type: 'remove', path: name })
        operations.push({ type: 'mkdir', path: dir })
        replacedFiles.add(name)
      }
    } catch {
      operations.push({ type: 'mkdir', path: dir })
    }
  }

  // Phase 2: files to create or update
  for (const [path, entry] of desired) {
    const fullPath = joinPath(rootPath, path)

    try {
      const stat = await fs.stat(fullPath)
      if (stat.isDirectory) {
        // A folder where the file goes: created after the folder is
        // emptied and removed (Phase 3).
        if (entry.c4id && (!store || !(await store.has(entry.c4id)))) {
          missing.push(entry.c4id.toString())
        }
        afterRmdir.set(path, { type: 'create', path, entry })
      } else if (entry.c4id) {
        // File exists — check if content matches
        const stream = await fs.readFile(fullPath)
        const bytes = await streamToBytes(stream)
        const actualId = await identifyBytes(bytes)
        if (actualId.equals(entry.c4id)) {
          skipped.push(path)
        } else {
          // Check the store has the content. With no store, no content
          // can be read, so it is missing.
          if (!store || !(await store.has(entry.c4id))) {
            missing.push(entry.c4id.toString())
          }
          operations.push({ type: 'update', path, entry })
        }
      } else {
        skipped.push(path) // no C4 ID to compare against
      }
    } catch {
      // File doesn't exist — create it
      if (entry.c4id && (!store || !(await store.has(entry.c4id)))) {
        missing.push(entry.c4id.toString())
      }
      operations.push({ type: 'create', path, entry })
    }
  }

  // Phase 3: files/dirs to remove (on disk but not in manifest)
  const desiredPaths = new Set([...desired.keys(), ...desiredDirs])
  const toRemove: string[] = []
  for (const [path, pathIsDir] of actual) {
    // Normalize: directory paths in manifest end with /
    const manifestPath = pathIsDir ? (path.endsWith('/') ? path : path + '/') : path
    if (replacedFiles.has(path)) continue // removed in Phase 1
    if (!desiredPaths.has(manifestPath) && !desiredPaths.has(path)) {
      toRemove.push(path)
    }
  }
  // Sort removals deepest-first so children are removed before parents
  toRemove.sort((a, b) => b.split('/').length - a.split('/').length)
  for (const path of toRemove) {
    const isDirectory = actual.get(path)
    operations.push({ type: isDirectory ? 'rmdir' : 'remove', path })
  }
  // A folder where a file goes, emptied by the removals above, is removed
  // and the file created in its place. One that still holds anything (a
  // file whose removal failed, or a hidden name the walk doesn't list) is
  // kept and named, and the create's error says why.
  for (const [path, create] of afterRmdir) {
    operations.push({ type: 'rmdir', path })
    operations.push(create)
  }

  const result = { operations, missing, skipped, directories }
  const idsOf = (entries: Iterable<Entry | undefined>) =>
    new Set([...entries].flatMap(e => (e?.c4id ? [e.c4id.toString()] : [])))
  planTargetIDs.set(result, {
    all: idsOf(desired.values()),
    inPlace: idsOf(skipped.map(p => desired.get(p))),
  })
  return result
}

/**
 * Execute a reconciliation plan.
 */
export async function apply(
  reconcilePlan: ReconcilePlan,
  fs: FileSystem,
  rootPath: string,
  store?: Store,
  options?: ReconcileOptions,
): Promise<ReconcileResult> {
  // Content the store doesn't hold can't be written: refused before the
  // first operation, naming each missing C4 ID and its path, so a caller
  // never has to read a result's errors to learn the run did nothing.
  // Through 1.0.26 every operation ran, removals included, and each missing
  // file was a ContentNotFoundError in the result. plan, the dry run, still
  // returns missing so the caller can fetch it. With no store, no file the
  // run would write can be written, and the refusal says so: through 1.0.27
  // such a run wrote no file and reported the creates and updates done.
  refuseMissing(reconcilePlan, store)

  // No file's bytes are lost unless the caller says so for this call: kept
  // in the store and read back from it before the first change, or, with
  // no store, refused here, before any change, unless withoutKeeping.
  await keepLostBytes(reconcilePlan, fs, rootPath, store, options)

  const result: ReconcileResult = {
    created: 0,
    updated: 0,
    removed: 0,
    skipped: reconcilePlan.skipped.length,
    errors: [],
  }

  const made = new Set<string>() // directories this apply created
  const ops = reconcilePlan.operations
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    const fullPath = joinPath(rootPath, op.path)

    options?.progress?.(op.type, op.path, i, ops.length)

    try {
      switch (op.type) {
        case 'mkdir':
          await fs.mkdir(fullPath, { recursive: true })
          made.add(op.path)
          break

        case 'create':
        case 'update': {
          if (op.entry?.c4id && store) {
            const stream = await store.get(op.entry.c4id)
            await fs.writeFile(fullPath, stream)
          }
          // Apply metadata if supported. A null mode is never applied: a
          // created file keeps the process's default permissions (0666 less
          // the umask), and an existing one keeps its mode. Through 1.0.26 a
          // null mode went to chmod as 0, leaving a created file at 0000,
          // unreadable. This apply wrote the file's content (a create, or an
          // overwrite of different content, both fresh in core's apply,
          // dfd6e12), so a null timestamp becomes the epoch, which scans back
          // as null.
          if (op.entry && fs.setMeta) {
            await fs.setMeta(fullPath, {
              mode: nullModeOnThisLine(op.entry) ? undefined : op.entry.mode,
              mtime: timestampIsNull(op.entry.timestamp) ? NULL_TIMESTAMP : op.entry.timestamp,
            })
          }
          if (op.type === 'create') result.created++
          else result.updated++
          break
        }

        case 'remove':
          await fs.remove(fullPath)
          result.removed++
          break

        case 'rmdir': {
          // A folder is removed only when it is empty. One that still holds
          // anything (a file whose removal failed, say) is kept and named.
          // Through 1.0.26 this removed the folder with everything in it,
          // including files reported above as not removed. The check is
          // here, not in a filesystem, so it holds for every one; the call
          // below still says recursive because NodeFS's rm refuses a
          // directory without it (ERR_FS_EISDIR), and the folder is empty.
          let held = 0
          for await (const _ of fs.readDir(fullPath)) held++
          if (held > 0) {
            result.errors.push({
              path: op.path,
              error: new C4Error(`kept ${op.path}: it still holds ${held} ${held === 1 ? 'entry' : 'entries'}`),
            })
            break
          }
          await fs.remove(fullPath, { recursive: true })
          result.removed++
          break
        }
      }
    } catch (err) {
      result.errors.push({ path: op.path, error: err as Error })
    }
  }

  // Post-pass: each directory's recorded time and mode, set after every
  // child is written and deepest first, so setting a child directory does
  // not move its parent's time again. A directory's timestamp and mode are
  // part of its parent's listing, so without this the tree does not read
  // back at the c4m's ID. Through 2026-11-16 directories kept the time they
  // were made, so a checkout in a later second than the scan left every
  // directory holding a subdirectory modified. A null timestamp on a
  // directory this apply made becomes the epoch, so it reads back null; on
  // one that already existed a null never overwrites, nor does a null mode
  // (core reconcile/apply.go setMetadata, dfd6e12). Through 1.0.26 a
  // directory made from a null timestamp kept the time it was made.
  if (fs.setMeta && reconcilePlan.directories) {
    const dirs = [...reconcilePlan.directories].sort(
      (a, b) => b.path.split('/').length - a.path.split('/').length,
    )
    for (const { path, entry } of dirs) {
      const nullTime = timestampIsNull(entry.timestamp)
      const mtime = nullTime ? (made.has(path) ? NULL_TIMESTAMP : undefined) : entry.timestamp
      const mode = nullModeOnThisLine(entry) ? undefined : entry.mode
      if (mtime === undefined && mode === undefined) continue
      try {
        await fs.setMeta(joinPath(rootPath, path), { mode, mtime })
      } catch (err) {
        result.errors.push({ path, error: err as Error })
      }
    }
  }

  return result
}

/**
 * Refuse a manifest holding a folded range, before anything is written.
 * A folded range is one line standing for numbered frames
 * (`frame.[0001-0100].exr`); writing it back means expanding it from its ID
 * list into one file per frame, and c4ts has no expander. Without this check
 * the range line was written as a single file under the range's name,
 * holding the ID list's bytes, and counted as created. plan() is the gate
 * for reconcile and Workspace.checkout alike, the dry run included.
 */
/**
 * reconcile removes a file only when the description, read in full, says the
 * folder that holds it is complete. This refuses, before anything is touched
 * and naming what it refused, every description it can't read in full:
 *
 * - a base: a c4m naming an external base is a patch over a tree c4ts reads
 *   from no store. Through 1.0.26 its entries were taken for the whole tree;
 * - a folder carried by reference: a folder line with a C4 ID and no children
 *   listed (its listing lives under that ID), or with no ID and an unknown
 *   size (nobody listed it). Through 1.0.26 it read as empty. A folder
 *   written as empty (the empty listing's ID, or no ID and size 0) is
 *   complete;
 * - a folded range, which c4ts can't expand into files;
 * - a name given twice, as a file and as a folder, in one folder (a chain
 *   can write both). One path can't be both. Through 1.0.26 the plan dropped
 *   one of them without a word: onto a file of that name, on a filesystem
 *   that removes files (MemoryFS), the file was removed, the folder made,
 *   and the result had no error.
 *
 * Missing content, the fourth case, is refused by apply (refuseMissing): plan
 * is the dry run, and still returns it.
 */
function refuseIncomplete(manifest: Manifest): void {
  const problems: string[] = []
  if (manifest.base) {
    problems.push(
      `unresolved external base ${manifest.base.toString()}: this c4m is a patch over a base ` +
        'c4ts reads from no store',
    )
  }
  const entries = manifest.entries
  const folded: string[] = []
  const byReference: string[] = []
  let i = 0
  for (const [path, entry] of walkPaths(manifest)) {
    const next = entries[i + 1]
    i++
    if (entry.isSequence) {
      folded.push(path)
      continue
    }
    if (!isDir(entry)) continue
    if (next && next.depth > entry.depth) continue // its children are listed
    const id = entry.c4id ? entry.c4id.toString() : null
    if (id === EMPTY_LISTING_ID) continue // written as empty
    if (id === null && entry.size === 0) continue // observed empty, no ID computed
    byReference.push(`  ${path}: ${id ?? 'no C4 ID, size unknown'}`)
  }
  const files = new Set<string>()
  const folders: string[] = []
  for (const [path, entry] of walkPaths(manifest)) {
    if (isDir(entry)) folders.push(path.replace(/\/$/, ''))
    else files.add(path)
  }
  const both = folders.filter(p => files.has(p)).sort()
  if (both.length > 0) {
    problems.push(
      `${both.length} ${both.length === 1 ? 'name is' : 'names are'} given both as a file and as a folder: ` +
        both.join(', '),
    )
  }
  if (folded.length > 0) {
    problems.push(
      "this version of c4ts can't write a folded range back to files, so nothing was written; " +
        'use a description made without folding (c4 id without -S). Folded ranges: ' +
        folded.join(', '),
    )
  }
  if (byReference.length > 0) {
    problems.push(
      `${byReference.length} folders with no children listed, whose contents c4ts can't read:\n` +
        byReference.join('\n'),
    )
  }
  if (problems.length > 0) {
    throw new C4Error('nothing was written or removed: ' + problems.join('\n'))
  }
}

/** Refuse a plan whose content the store doesn't hold, naming each ID and path. */
/**
 * A file's bytes are lost when apply would remove the file or write other
 * bytes over it and its C4 ID is among none of the target's files, or when
 * it can't be read, since then nothing says where else its bytes are. This
 * is the meaning the Go reference's c4 patch gives "lost". Bytes the target
 * holds at another path are not lost: a rename, swap, renumber or rotation
 * writes them from the store. With no store apply writes no file, so the
 * result holds only the files already the target's: bytes are lost unless
 * one of those holds them.
 *
 * With a store, every lost file's bytes are put in it and read back from it
 * before the first change; one that can't be read, stored or read back
 * stops the run, naming it. With no store, a run that would lose bytes is
 * refused, naming the files, unless options.withoutKeeping says to go on.
 * Through 1.0.27 apply kept nothing.
 */
async function keepLostBytes(
  reconcilePlan: ReconcilePlan,
  fs: FileSystem,
  rootPath: string,
  store?: Store,
  options?: ReconcileOptions,
): Promise<void> {
  const recorded = planTargetIDs.get(reconcilePlan)
  // A plan built by hand: the content its creates and updates write.
  const written = new Set(reconcilePlan.operations.flatMap(op => (op.entry?.c4id ? [op.entry.c4id.toString()] : [])))
  const targetIDs = store ? (recorded?.all ?? written) : (recorded?.inPlace ?? new Set<string>())
  const lost: Array<{ path: string; bytes: Uint8Array | null }> = []
  for (const op of reconcilePlan.operations) {
    if (op.type !== 'remove' && op.type !== 'update') continue
    let bytes: Uint8Array
    try {
      bytes = await streamToBytes(await fs.readFile(joinPath(rootPath, op.path)))
    } catch (err) {
      if (err instanceof FileNotFoundError) continue // nothing there to lose
      lost.push({ path: op.path, bytes: null }) // can't be read
      continue
    }
    const id = (await identifyBytes(bytes)).toString()
    if (op.type === 'update' && id === op.entry?.c4id?.toString()) continue // already the target's bytes
    if (!targetIDs.has(id)) lost.push({ path: op.path, bytes })
  }
  if (lost.length === 0 || (!store && options?.withoutKeeping)) return

  const names = (files: Array<{ path: string }>): string => {
    const shown = files.slice(0, 5).map(f => f.path).join(', ')
    return files.length > 5 ? `${shown} and ${files.length - 5} more` : shown
  }
  if (!store) {
    throw new C4Error(
      `nothing was written or removed: the bytes of ${lost.length} ${lost.length === 1 ? 'file' : 'files'} would be lost ` +
        `(${names(lost)}): removed or written over, with no copy left in the result. ` +
        'Pass a store to keep them, or withoutKeeping: true to go on without keeping them.',
    )
  }
  const notKept: Array<{ path: string }> = []
  for (const f of lost) {
    if (!f.bytes) {
      notKept.push(f)
      continue
    }
    try {
      const id = await store.put(f.bytes)
      const back = await streamToBytes(await store.get(id))
      if (!(await identifyBytes(back)).equals(id)) throw new Error('read back other bytes')
    } catch {
      notKept.push(f)
    }
  }
  if (notKept.length > 0 && !options?.withoutKeeping) {
    throw new C4Error(
      `nothing was written or removed: the bytes of ${notKept.length} ${notKept.length === 1 ? 'file' : 'files'} ` +
        `could not be kept in the store (${names(notKept)}): unreadable, or not stored and read back. ` +
        'Pass withoutKeeping: true to go on without keeping them.',
    )
  }
}

function refuseMissing(reconcilePlan: ReconcilePlan, store?: Store): void {
  if (reconcilePlan.missing.length === 0) return
  const missing = new Set(reconcilePlan.missing)
  const lines: string[] = []
  for (const op of reconcilePlan.operations) {
    const id = op.entry?.c4id?.toString()
    if ((op.type === 'create' || op.type === 'update') && id && missing.has(id)) {
      lines.push(`  ${op.path}: ${id}`)
    }
  }
  if (!store) {
    throw new C4Error(
      `nothing was written or removed: no store was given, and c4ts reads a file's content only from a store, ` +
        `so the ${lines.length} ${lines.length === 1 ? 'entry' : 'entries'} this run would write can't be written:\n` +
        lines.join('\n'),
    )
  }
  throw new C4Error(
    `nothing was written or removed: missing content for ${lines.length} entries:\n` + lines.join('\n'),
  )
}

/**
 * On the 1.0.x line a null mode is mode 0 with type '-' (entry.ts
 * hasNullValues), and this line's decoder reads a ten-dash mode
 * (`----------`) the same way. Files and directories share the test.
 */
function nullModeOnThisLine(entry: Entry): boolean {
  return entry.mode === 0 && entry.modeType === '-'
}

/** Recursively collect all paths that exist on disk. */
async function collectExisting(
  fs: FileSystem,
  rootPath: string,
  relativePath: string,
  result: Map<string, boolean>,
): Promise<void> {
  const fullPath = relativePath ? joinPath(rootPath, relativePath) : rootPath
  try {
    for await (const entry of fs.readDir(fullPath)) {
      // Skip hidden files/dirs
      if (entry.name.startsWith('.')) continue

      const childRelative = relativePath ? `${relativePath}/${entry.name}` : entry.name
      result.set(childRelative, entry.isDirectory)

      if (entry.isDirectory) {
        await collectExisting(fs, rootPath, childRelative, result)
      }
    }
  } catch {
    // Directory doesn't exist or isn't readable — skip
  }
}
