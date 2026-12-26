# A patch that begins with a folder whose line did not change

`aa/` has a null C4 ID, and one line before and after a change to the file in
it. A patch still writes that line, before the file's. Here it is the first
line of the patch; in the shared changeset vector's `changeset-meta.c4m` such
a line always follows another folder's.

- `old.c4m`, `new.c4m`: the two trees.
- `diff.c4m`: what the Go reference's `c4 diff old.c4m new.c4m` writes, the
  old tree's C4 ID and then the patch. Nothing in it is written by hand.
