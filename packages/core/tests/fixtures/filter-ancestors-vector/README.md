# filter-ancestors vector

What the Go reference's `FilterByPath` and `FilterByPrefix` (c4 #257) write
for one tree, with the time of the call fixed at 2026-12-12T10:00:00Z.
Nothing here is hand-written.

**The tree.** Each file holds one letter and a newline. Files are at
2026-01-02T03:04:00Z, folders at 2025-01-01T01:01:00Z.

```
top.txt          t
sub/
  gone.txt       g
  mid.txt        m
  deep/
    leaf.txt     l
    other.txt    o
```

**How it was made:**
1. The tree was written with those times (`touch -t`).
2. `source.c4m` is `c4 id` of the tree, from the c4 CLI built at #257's head.
3. `gen_test.go.txt` is the generator: a scratch test inside core's `c4m`
   package (the only place the filters' clock can be set), run once with
   `FAV_SRC=source.c4m FAV_OUT=.`, and not committed to core. Each other
   `.c4m` here is one result's `Marshal`.

| file | call |
| ---- | ---- |
| prefix-sub.c4m | `FilterByPrefix("sub/")` |
| prefix-sub-deep.c4m | `FilterByPrefix("sub/deep/")` |
| prefix-sub-deep-leaf.c4m | `FilterByPrefix("sub/deep/leaf.txt")` |
| prefix-top.c4m | `FilterByPrefix("top.txt")` |
| path-all-txt.c4m | `FilterByPath("*.txt")` |
| path-leaf.c4m | `FilterByPath("leaf.txt")` |
| path-mid.c4m | `FilterByPath("mid.txt")` |
| path-deep.c4m | `FilterByPath("deep/")` |
| path-not-o.c4m | `FilterByPath("[^o]*")`: every file but other.txt (no folder matches, since `*` doesn't cross `/`) |

**What it checks in c4ts.** `Manifest.filter` hashes nothing (it is
synchronous, and c4ts hashes asynchronously). So a folder it changes has a
null C4 ID, and a null size when a folder under it changed too. Every other
field of its result equals these files. Materialising the result and
scanning it gives these files exactly.
