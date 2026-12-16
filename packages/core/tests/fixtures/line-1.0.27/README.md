# The 1.0.27 line's canonical partners for master's sequence vectors

`sequence-vector-bytes.test.ts` reads the "## Round trip" tables of the
sequence vectors copied from c4 master b82ec07. Two kinds of row state
rules that are not on this line. Those rows are checked here
against what the Go library on core's `release/1.0.27` (3ecd6ea) writes.
No file here is composed by hand.

| Vector file                                         | Master's row | On this line        | Why                                                                                                                                                                                     |
| --------------------------------------------------- | ------------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `range-data-vector/add.c4m`                         | itself       | itself since 1.0.28 | through the 1.0.28 gate encode dropped an external base line (as core's `Marshal` did at 3ecd6ea), and re-encoded to `line-1.0.27/range-data-vector/add.c4m`; since 1.0.28 it writes it |
| `range-data-vector/remove.c4m`                      | itself       | itself since 1.0.28 | the same                                                                                                                                                                                |
| `sequence-null-size-vector/frames-zero-spelled.c4m` | `frames.c4m` | itself              | on 1.0.x a `0` beside a non-empty C4 ID is a known 0; reading it as null (c4 #68) is not on this line                                                                                   |

Both files here are `Marshal(Unmarshal(file))` by the `c4m` package at
core `release/1.0.27` 3ecd6ea. c4ts's `release/1.0.27` before this change
(5092239) gives the same bytes from `encode(Manifest.parse(file))` for
`add.c4m`, `remove.c4m` and `frames-zero-spelled.c4m` (measured
2026-11-16).
