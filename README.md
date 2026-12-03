# Library-Spaces

A personal library for links, notes, Markdown, LaTeX, code and images, with semantic search and
question answering powered by Ollama. SvelteKit 3 + Svelte 5, SQLite + sqlite-vec, all local.

## Run

```sh
ollama pull embeddinggemma   # embeddings (local)
ollama pull gemma4:12b
ollama create gemma4-12b-128k -f Modelfile   # gemma4:12b with a 128k context window (answers + image descriptions)
npm install
npm run dev
```

Open http://localhost:5180.

## How it works

- **Files** (`data/files/`): put files, folders, or symlinks to either anywhere in it. The app
  watches it (the watcher starts when the server answers its first request, so open the app once
  after starting).
  - New and changed files are indexed once they've stopped changing for 2 seconds. Each item
    records the SHA-256 of the bytes indexed, and the file's size and modification time: a file
    whose size and time still match is skipped without being read, and one whose hash matches is
    not re-indexed.
  - A file moved or renamed within `data/files/` (or a folder of them) keeps its item, and so its
    places on spaces: a new file with the same hash as an item whose file has gone missing is that
    file. Files that disappear aren't removed from the index; their items are hidden until the
    files come back or turn up elsewhere.
  - Symlinked folders aren't watched inside (they may be busy repositories). `touch -h
    data/files/<link>` has one checked: new and changed files in it are indexed. At startup, the
    app catches up with everything in `data/files/`, but looks inside a linked folder only if its
    link was touched (or added) since it was last looked inside.
  - Symlinks that point into the app's data folder are never followed.
  - Files that can't be read (binary, not UTF-8, empty, broken links) stay where they are, with a
    `<path>.error` note in `data/failures/`; they're tried again when they change. Temporary errors
    (e.g. Ollama not running) are retried every 30 s, up to 3 attempts.
  - `data/inbox/` is retired: anything left in it moves to the same place in `data/files/` at
    startup. Files that failed back when failures were moved to `data/failures/` are still there;
    move them back into `data/files/` to try them again.
- **Rules** (`/rules`, or edit `data/index-rules.txt` directly): decide what gets indexed. One rule
  per line, `include|exclude name|regex <pattern>`:
  - `name` matches a file or folder name exactly, at any depth (`exclude name node_modules`).
  - `regex` is a JavaScript regex tested against the path under `data/files`; folder paths end with
    `/` (`exclude regex ^library-app/build/$`).
  - Later lines win; unmatched paths are included. Excluded folders are never descended into.
  - Defaults exclude hidden files and folders (`.git/`, `.env`, …), `node_modules`, and backups
    (`~` and `.bak`). The app's own data folder is never indexed, and symlinks that point into it
    are never followed (they move to `data/files` unindexed).
  - When the rules change, newly excluded items are removed from the index and newly included files
    in `data/files` are indexed.
  - The page can check rules before saving: errors by line, what would be removed, and why a given
    path is included or excluded. "Remove from library" adds an exact-path exclude rule and
    takes the item out of the index, but keeps it (with its places on spaces, arrows and folder);
    the Rules page lists removed items with a Restore button, which deletes the rule and indexes
    the item again into the same item. Deleting the rule by hand restores it too. Delete drops a
    removed item for good (with its places on spaces) along with its file and rule. Files in
    symlinked folders are never deleted; for them the button is Forget, which drops the item but
    keeps the rule, with a "Forgotten" comment, so the file stays excluded but leaves the list.
- **Add** (`/add`): shows indexing activity. Uploads are saved in `data/files/` and indexed like
  anything put there by hand.
  Pasted text is saved as a file in `data/files/notes/` and indexed like any other file. Links are
  fetched and indexed directly (downloaded images go to `data/files/downloads/`). A link can be
  given a name instead of its page's title, and renamed later on its page. A page that can't be
  fetched (it needs a password, the site is down) is still added, so it can go on spaces, but
  with nothing in the index; its card says why, and its page has a Fetch again button.
- **Storage**: text is split into ~1200-char chunks at paragraph breaks and embedded with
  `EMBED_MODEL` into `data/library.db` (sqlite-vec, cosine distance). For files, the database keeps
  only pointers: each chunk is a character range of the file, plus a ~400-char preview and the
  file's SHA-256. Excerpts are read from the files when searching; if a file changed since it was
  indexed, its excerpts are marked as possibly off until it is re-indexed. Only text with no file
  is stored: fetched link pages and image descriptions (written by `CHAT_MODEL`).
  SVGs are images too: they're rendered to a PNG in memory (resvg) for `CHAT_MODEL` to describe,
  and any text in them (title, desc, text labels) is added to the description. Their item page
  shows them as an image or as highlighted source.
  PDFs: their text is extracted with `pdftotext` (poppler, which must be installed) and stored,
  since unlike a text file's it exists nowhere else; each chunk records the page it starts on, so
  search results and answers cite pages ("p. 14") and link to them (`/files/:id#page=14`). PDFs
  with no text (scanned pages) fail with a note; there's no OCR. The item page shows the PDF in
  the browser's viewer, with the indexed text page by page.
  Cards show large images (over ~300 KB) as small WebP thumbnails, made on first view with
  ImageMagick (`magick`, which must be installed) and kept in `data/thumbs/` (safe to delete);
  the item page shows the original.
- **Library** (`/`): grid, list and by-type views, filterable by type. All of them browse by
  folder; the Folders switch turns that off to show everything at and below the current folder.
  Everything is listed by title, A–Z, numbers by value and ignoring a leading "The", "A" or
  "An" ("The Complete Stories" goes under C).
  Links and notes can be *shown* in any folder (a virtual folder kept in the database; a note's
  file stays in `data/files/notes/`): set it on the Add forms, with "+ Link here" / "+ Note here"
  in a folder, or "Shown in folder" on the item page. Folders exist as long as something appears
  in them, or when made with "+ Folder here" (virtual too: no directory is made on disk, so they
  hold links and notes). "Remove folder" removes a folder and everything in it, like "Remove from
  library": one exclude rule covers its files, and the Rules page lists it as one entry to
  Restore, Delete (which also deletes its directory in `data/files`, if the library owns it) or
  Forget (for folders with anything in a symlinked folder: nothing on disk is touched). The 📁
  panel on a space can put a folder itself on the space as a card; double-click it to open the
  folder. Items whose files can't be found (say a linked folder was removed) are hidden and not
  counted, but stay indexed and on their spaces, and come back when the files do.
- **Front matter**: a Markdown file may start with a YAML block between `---` lines. Simple YAML
  only (`key: value`, quoted values, `[a, b]` and `- item` lists). `title` names the item instead
  of its file name; `cover` is an image, relative to the file and inside its folder, shown on the
  item's card (as a thumbnail) instead of its excerpt; it may also be an http(s) URL, e.g. an Open
  Library cover (`https://covers.openlibrary.org/b/id/<cover id>-M.jpg?default=false`: lookups by
  cover ID aren't rate-limited, by ISBN they are, and `default=false` makes a missing cover fail so
  the card shows the excerpt instead). Without a cover, the card's excerpt starts
  with the other fields, a line each (except links). On the item page the fields are a table above the body.
  The front matter is indexed with the rest of the file, so its fields can be searched. Cover
  images are indexed as images like any others unless a rule excludes them (e.g.
  `exclude regex ^books/images/`); they're served either way.
- **Item** (`/item/:id/`): folder breadcrumbs and per-type rendering of the file as it is now. Code via Shiki, LaTeX display
  math via KaTeX (plus highlighted source), Markdown via marked, images inline. A link shows its
  page in a sandboxed frame, with the indexed text below, unless the site refuses to be framed
  (X-Frame-Options or frame-ancestors; the page then links to it instead); Re-index fetches it
  again, keeping its name, and keeps the old text if the page can't be fetched. Files beside an
  item's file are served at `/item/:id/<path>` (down from its folder only: no `..`, no symlinks
  below it), and the page's address ends in a slash, so a Markdown file's relative image references
  (`images/a.jpg`) show. "Remove from
  library" removes the item from the index and adds an exclude rule; its file stays in `data/files/`.
- **Search & ask** (`/search`): hybrid retrieval. Passages close in meaning come from the
  embeddings (nearest neighbours over chunks). Exact terms in the question (`backticked`, "quoted",
  or identifier-shaped like `queueMail` or `email-replaced`) are also looked up in a keyword index
  (SQLite FTS5, trigram, contentless: it stores only the index), and the matching lines come back
  with line numbers and a little context; a backticked extension like `.ts` limits those to such
  files. Asking sends the exact-match lines plus 6 passages (8 when nothing matched exactly) to
  `CHAT_MODEL` and streams the answer, with citations, as it is written (`POST /search/ask`,
  newline-delimited JSON). Stop cancels the request in Ollama, and a new question cancels any
  unfinished one, since Ollama answers one request at a time.
- **Tags**: every item can have tags, shown and edited on its item page (not on cards, to keep
  them small). A Markdown file's front matter `tags` count too; they're outlined and can only be
  changed in the file. Clicking a tag opens the Grid of the item's folder showing what has it,
  there and below (the breadcrumbs widen it). Grid, List and By type filter by tags ("Filter by
  tag…", then "And tag…" to narrow), and so does the 📁 panel on a space, where
  ⌘A adds everything it shows (say, everything with the chosen tags) to the space. The filter is
  part of the page's address, so bookmarks and the Library link keep it.
- **Copy and paste between spaces**: ⌘C copies the selected cards with their layout and the arrows
  between them (⌘X does too, then takes them off the space); ⌘V puts them back where they were,
  and selects them. On another space they keep those places if nothing's there and they're near
  that space's cards, else they go near the middle of the view, clear of the cards there. Cards
  already on that space stay where they are, though arrows to them are added. Pasting anywhere else gives the cards' titles
  and links as text.

## Tools

Command-line importers in `tools/` turn other services' exports into Markdown files with front
matter; point them at a folder in `data/files/` and the library indexes what they write. They have
no dependencies beyond Node.

- `node tools/storygraph.mjs <StoryGraphExport.csv> <out-dir> [--limit N] [--no-covers]`: one file
  per book (title, authors, ISBN, status, dates, rating, tags, review, links to StoryGraph and Open
  Library, …), with an Open Library cover linked by cover ID (looked up once per ISBN, at most one
  a second, and cached in `<out-dir>/.covers.json`). Books go in folders by status and month:
  `read/<year>/<month>` by the most recent reading, `to-read/<year>/<month>` by date added, and so
  on. Run it again after a new export: books are matched by ISBN, moved if their folder changed
  (the library follows them, so they keep their places on spaces), rewritten only if they changed,
  and nothing is deleted. A book whose edition you changed on StoryGraph (a new ISBN) takes over
  its old file, matched by authors and title (then date added and reading dates, among several or
  when no title is alike, as for a translation), so it keeps its places on spaces and its tags;
  files of books no longer in the export are reported. Files edited by hand (say, to point `cover` at another edition's) are left alone,
  though they no longer get StoryGraph's changes; the tool keeps hashes of what it wrote in
  `<out-dir>/.written.json` to tell.

Key files: `src/lib/server/{sync,folders,rules,ingest,search,render,db,migrate,ollama,paths}.ts`, settings in `src/env.ts`.

## Configuration

Environment variables (declared in `src/env.ts`, put them in `.env`):

| Variable | Default | |
| --- | --- | --- |
| `CHAT_MODEL` | `gemma4-12b-128k:latest` | e.g. `gemma4:cloud` after `ollama signin` for a larger, faster model |
| `EMBED_MODEL` | `embeddinggemma` | recorded in the database; switching models is refused until you delete `data/library.db` to re-index |
| `OLLAMA_HOST` | `http://localhost:11434` | used for embeddings, and for chat unless `CHAT_BASE_URL` is set |
| `CHAT_BASE_URL` | (`OLLAMA_HOST`) | Ollama-API server for chat only, e.g. `https://ollama.com` (use names like `gemma4:31b` there) |
| `CHAT_API_KEY` | (`OLLAMA_API_KEY`) | bearer key for `CHAT_BASE_URL` |
| `OLLAMA_API_KEY` | (empty) | only for calling `https://ollama.com` directly |
| `DATA_DIR` | `data` | |

## Notes

- Markdown is rendered as trusted HTML, since it comes from your own files.
- Link fetching follows any URL you give it; this is meant to run locally, not as a public server.
- `npm run build && ORIGIN=http://localhost:3000 node build` runs the production server
  (adapter-node). `ORIGIN` must match the address you browse to, or form posts are rejected.
