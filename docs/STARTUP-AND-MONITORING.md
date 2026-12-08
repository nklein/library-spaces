# Startup, and watching the data folder

You probably don't need any of this: the library keeps up with your files by itself. The one
thing worth knowing is that when the server starts, it catches up with whatever changed while it
was stopped, one file at a time. After a first start, or after adding a lot of files, that can
take a while, and the Controls page shows how it's going. If you link folders into
`data/unmanaged`, also read [Symlinked folders](#symlinked-folders).

The library keeps its index in step with the files in `data/managed` and `data/unmanaged` (see
[DETAILS.md](DETAILS.md#two-trees)). This is what happens when the server starts and when files
change while it runs.

## When the server starts

1. **Data migrations.** Libraries made with older versions are brought up to date. This happens
   by itself and takes no time once there's nothing left to do.
2. **Watching starts** on both trees and on the index rules.
3. **The catch-up pass.** The library catches up with whatever changed while it was stopped:
   - items the index rules now leave out (they may have been edited meanwhile) are taken out of
     the index;
   - new and changed files are indexed, and moved ones followed (below);
   - inside symlinked folders, it looks only if the link was touched (or added) since it last
     looked (see [Symlinked folders](#symlinked-folders)).

The log says when the catch-up pass is done and which linked folders it looked inside.
Indexing happens one file at a time, so a large catch-up takes a while; the Controls page shows
how it's going.

With the dev server, startup happens when the server answers its first request, so open the app
once after starting it.

## When files change

The server watches both trees, everywhere except inside symlinked folders.

- **New and changed files** are indexed once they've stopped changing for a couple of seconds, so
  a file still being copied isn't read half-way.
- **Files that haven't really changed** (say, touched or saved again as they were) aren't
  indexed again.
- **Moved and renamed files keep their items**, and so their places on spaces and their tags. That
  works for a folder of them too, even moved into the other tree. A `.space` file that was moved
  *and* edited is found again by its `space:` slug (see
  [FILE-FORMATS.md](FILE-FORMATS.md#space-files)).
- **Deleted files** aren't removed from the index. Their items are hidden and not counted until
  the files come back or turn up elsewhere; they stay on their spaces meanwhile. The Controls
  page lists them, to forget for good.
- **Cover images**, once describing them is turned on (see
  [SEARCHING.md](SEARCHING.md#cover-images)), are described a minute after files stop coming in,
  one at a time, after any other indexing.
- **Folders** come and go with the directories (see [DETAILS.md](DETAILS.md#library)).
- **Index rules:** when they change (on the Controls page or by editing `data/index-rules.txt`),
  newly excluded items are taken out of the index, and newly included files are indexed.

The Controls page (`/controls`) shows what indexing is doing.

## Symlinked folders

Folders linked into `data/unmanaged` may be busy repositories, so the server doesn't watch inside
them. To have one checked, touch its link:

```sh
touch -h data/unmanaged/<link>
```

The server sees the link change and indexes new and changed files in it. At startup, the
catch-up pass looks inside a linked folder only if its link was touched (or added) since it last
looked; the first time, it doesn't look inside any.

Symlinks that point into the app's own `data/` folder are never followed.

A symlink left in `data/managed/` (where the library would write through it) gets a warning in
the Grid (in its folder) and at the top of the List and By type views: move it to the same path
in `data/unmanaged/`.

## When indexing fails

- **Files that can't be read** (binary, not UTF-8, over 1 GiB, or a broken link) stay where they
  are, with a note in `data/failures/`, and are tried again when they change. They're still in
  the library, as File cards that say why, so they can be tagged and put on spaces.
- **Empty files** are in the library like any other, with nothing indexed.
- **Temporary errors** (Ollama not running, say) are retried every 30 seconds, up to 3 times.
- **Any other failure** leaves the file in the library, without its text (a file indexed before
  keeps its earlier text). Its item page says why and has a Retry button.
- **When the model server was at fault** (unreachable, key refused, or out of credit), the file is
  also counted on the Controls page, which has one Retry all button. Nothing is retried on its
  own until it changes.

PDFs with no text (scanned pages) fail with a note: there's no OCR. Links whose page can't be
fetched are described in [FILE-FORMATS.md](FILE-FORMATS.md#link-files).
