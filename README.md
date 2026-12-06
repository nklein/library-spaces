# Library-Spaces

A personal library for links, notes, Markdown, LaTeX, code and images, with semantic search and
question answering powered by Ollama. SvelteKit 3 + Svelte 5, SQLite + sqlite-vec, all local.

## Run

```sh
npm install
node tools/fetch-models.mjs   # embeddinggemma, and gemma4:12b with a 128k context as gemma4-12b-128k
npm run dev
```

`tools/fetch-models.mjs` fetches `EMBED_MODEL` and `CHAT_MODEL` (see Configuration) into the
Ollama at `OLLAMA_HOST`, skipping any already there (`--update` fetches them again). The default
chat model is made as `Modelfile` says.

Open http://localhost:5180. [INSTALL.md](INSTALL.md) has the details: what to install, running it
in Docker, hosted models, getting files in and out, backups, and keeping it private.

## How it works

- **Files**: two folders, shown merged as one tree (a folder can hold things from both):
  - `data/managed/` holds the library's own files and folders. The library writes into it
    (uploads, notes, links) and deletes from it when asked.
  - `data/unmanaged/` holds symlinks to folders and files elsewhere (say, other repositories), at
    whatever paths you like. The library never writes to it or deletes anything in it.
  - The same path in both is two items. A symlink left in `data/managed/` gets a warning in the
    Grid (in its folder) and at the top of the List and By type views: move it to the same path in
    `data/unmanaged/`.
  - The app watches both (the watcher starts when the server answers its first request, so open
    the app once after starting).
  - New and changed files are indexed once they've stopped changing for 2 seconds. Each item
    records the SHA-256 of the bytes indexed, and the file's size and modification time: a file
    whose size and time still match is skipped without being read, and one whose hash matches is
    not re-indexed.
  - A file moved or renamed (or a folder of them, even into the other tree) keeps its item, and so its
    places on spaces: a new file with the same hash as an item whose file has gone missing is that
    file. Files that disappear aren't removed from the index; their items are hidden until the
    files come back or turn up elsewhere.
  - Symlinked folders aren't watched inside (they may be busy repositories). `touch -h
    data/unmanaged/<link>` has one checked: new and changed files in it are indexed. At startup, the
    app catches up with everything in both, but looks inside a linked folder only if its
    link was touched (or added) since it was last looked inside.
  - Symlinks that point into the app's data folder are never followed.
  - Files that can't be read (binary, not UTF-8, empty, broken links) stay where they are, with a
    `<managed|unmanaged>/<path>.error` note in `data/failures/`; they're tried again when they change. Temporary errors
    (e.g. Ollama not running) are retried every 30 s, up to 3 attempts.
  - Any other file that fails still shows in the library, without its text, and its page says why
    and has a Retry button (a file that was indexed before keeps its earlier text). When the model
    server was at fault (unreachable, key refused, out of credit), the file is counted on the
    Controls page, which has one Retry all button. Nothing is retried on its own until it changes.
  - `data/files/` is retired: at startup it becomes `data/managed/`, each symlink in it moves to the
    same path in `data/unmanaged/`, and each link becomes a `.link` file (keeping its item and its
    places on spaces). Likewise `data/inbox/`: anything left in it moves to `data/managed/`.
- **Controls** (`/controls`): files waiting for the model server (above), the index rules, and
  what was removed from the library.
- **Index rules** (on the Controls page, or edit `data/index-rules.txt` directly): decide what gets indexed. One rule
  per line, `include|exclude name|regex <pattern>`:
  - `name` matches a file or folder name exactly, at any depth (`exclude name node_modules`).
  - `regex` is a JavaScript regex tested against the path (the same in either folder); folder paths end with
    `/` (`exclude regex ^library-app/build/$`).
  - Later lines win; unmatched paths are included. Excluded folders are never descended into.
  - Defaults exclude hidden files and folders (`.git/`, `.env`, …), `node_modules`, and backups
    (`~` and `.bak`). The app's own data folder is never indexed, and symlinks that point into it
    are never followed.
  - When the rules change, newly excluded items are removed from the index and newly included files
    are indexed.
  - The page can check rules before saving: errors by line, what would be removed, and why a given
    path is included or excluded. "Remove from library" adds an exact-path exclude rule and
    takes the item out of the index, but keeps it (with its places on spaces, arrows and folder);
    the Controls page lists removed items with a Restore button, which deletes the rule and indexes
    the item again into the same item. Deleting the rule by hand restores it too. Delete drops a
    removed item for good (with its places on spaces) along with its file and rule. Files in
    `data/unmanaged/` are never deleted; for them the button is Forget, which drops the item but
    keeps the rule, with a "Forgotten" comment, so the file stays excluded but leaves the list.
- **Adding** happens in the library's folders, from the "+ Add here" menu by the breadcrumbs.
  "Upload files…" saves files in that folder of `data/managed/` (replacing a file of the same
  name there, into the same item) and indexes them like anything put there by hand. "Note…" asks
  for a name and the note's Markdown and saves it there as a `.md` file (named after its first
  line if left unnamed; numbered if the name is taken). "Link…" asks for a URL and writes a link
  file (below). "Folder…" makes a folder; "Space…" makes an empty space (below) there and opens
  it. The Controls page shows what indexing is doing.
- **Links** are `.link` files: front matter like a Markdown file's (`title`, `cover`, `tags`),
  then the URL. "+ Add here → Link…" writes one into the folder in `data/managed/`, named after the URL's
  host and path (`en.wikipedia.org-wiki-Kissing_number.link`), with the given name or the page's
  title, and the page's own icon (an `apple-touch-icon`, or its largest `icon`) as the cover if it
  declares one. Edit, rename or move them like any file. The page is fetched and its text indexed
  (and kept in the database: it exists nowhere else) when the URL is new or changed, or on
  Re-index; editing only the front matter doesn't fetch it again. A page that can't be fetched (it
  needs a password, the site is down) still makes an item, so it can go on spaces, but with
  nothing in the index; its card says why, and its page has a Fetch again button. An image or a
  PDF URL is saved as a file of its own instead.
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
  folder; the Folders switch turns that off to show everything at and below the current folder,
  after the current folder's subfolders (still there to go further down).
  Everything is listed by title, A–Z, numbers by value and ignoring a leading "The", "A" or
  "An" ("The Complete Stories" goes under C).
  Everything appears in the folder its file is in. Folders are directories in either tree, shown
  even when empty (unless an index rule excludes them), plus any folder something appears in;
  "+ Add here → Folder…" makes a directory in `data/managed/`. "Remove folder" removes a folder and everything in it, like "Remove from
  library": one exclude rule covers its files, and the Controls page lists it as one entry to
  Restore, Delete (which also deletes its directory in `data/managed/`) or Forget (for folders with
  anything in `data/unmanaged/`: what's in `data/managed/` is deleted, nothing else is touched). The 📁
  panel on a space can put a folder itself on the space as a card; double-click it to open the
  folder. Items whose files can't be found (say a linked folder was removed) are hidden and not
  counted, but stay indexed and on their spaces, and come back when the files do.
- **Front matter**: a Markdown file may start with a YAML block between `---` lines. Simple YAML
  only (`key: value`, quoted values, `[a, b]` and `- item` lists). `title` names the item instead
  of its file name; `cover` is an image, relative to the file and inside its folder, or starting
  with `/` for one from the top of its tree (`/books/cover-art/a.jpg` is
  `data/managed/books/cover-art/a.jpg`, for a file in `data/managed/`), shown on the item's card (as a thumbnail) instead of its excerpt; it may also be an http(s) URL, e.g. an Open
  Library cover (`https://covers.openlibrary.org/b/id/<cover id>-M.jpg?default=false`: lookups by
  cover ID aren't rate-limited, by ISBN they are, and `default=false` makes a missing cover fail so
  the card shows the excerpt instead). Without a cover, the card's excerpt starts
  with the other fields, a line each (except links). On the item page the fields are a table above the body.
  The front matter is indexed with the rest of the file, so its fields can be searched. Cover
  images are indexed as images like any others unless a rule excludes them (e.g.
  `exclude regex ^books/images/`); they're served either way.
- **Item** (`/item/:id/`): folder breadcrumbs (back to the Library view it was opened from, Grid,
  List or By type, Folders on or off, and its tag filter; opened from elsewhere, the last one viewed) and per-type rendering of the file as it is now. Code via Shiki, LaTeX as
  highlighted source (with a Math tab showing its display math via KaTeX), Markdown via marked, images inline. A link shows its
  page in a sandboxed frame, with the indexed text below, unless the site refuses to be framed
  (X-Frame-Options or frame-ancestors; the page then links to it instead); Re-index fetches it
  again, and keeps the old text if the page can't be fetched. Files beside an
  item's file are served at `/item/:id/<path>` (down from its folder only: no `..`, no symlinks
  below it), and the page's address ends in a slash, so a Markdown file's relative image references
  (`images/a.jpg`) show. "Remove from
  library" removes the item from the index and adds an exclude rule; its file stays where it is.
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
  tag…", then "And tag…" to narrow), listing the subfolders that have matches (counting only
  those) and then every match at and below the folder; so does the 📁 panel on a space, where
  ⌘A adds everything it shows (say, everything with the chosen tags) to the space. The filter is
  part of the page's address, so bookmarks and the Library link keep it.
- **Spaces on the item page**: the spaces an item is on are listed under its tags, the same way,
  each linking to its space. Typing offers the other spaces; a name that's no space's makes a new
  one. A card put on a space this way goes in the free spot nearest the middle of the space's
  view (the one you'd see going there now), on top, and that space becomes the one the Spaces
  button opens. × takes it off that space, with its arrows there (asking first if it has any). Spaces
  with the same name are told apart by number: "Home (#3)".
- **Editing files**: the item page of a text file in `data/managed/` (up to 512 KB, not binary,
  UTF-8; not one reached through a symlink to elsewhere) has an Edit button: the whole file in a
  text box, front matter included. Save (or ⌘S) writes it and indexes it again, keeping the file's
  line endings; if the file changed since editing began, nothing is written and it says so.
- **Spaces are items**: each space is named, tagged and described by a `.space` file, Markdown
  with front matter like a note's:

  ```
  ---
  title: Shortwave Design
  space: shortwave-design
  tags: shortwave
  cover: /some/image.jpeg
  ---
  What the space is for: shown in its details panel.
  ```

  Its cards, arrows and view are kept in the database. `space:` is its slug, and its address
  (`/?space=shortwave-design`; the Spaces button and old addresses by number go there). The app writes one
  into a file in `data/managed/` that has none, and when the file is moved and edited (so its
  hash no longer finds it) the slug finds its space again. A copied file doesn't take the
  original's space: it becomes a new, empty one and gets a new slug, and a file changed to
  another space's slug gets its own back. (Files in `data/unmanaged/` are never written to: their
  spaces are found by path.) Spaces are listed in the Grid, List and By type like any item
  ("space" in the type filters), and clicking one opens it; the 📁 panel puts a space on another
  space as a card (not on itself), and double-clicking that card blends over to it. The details
  panel shows the description (without a first heading that repeats the title); renaming there
  rewrites `title` in the file (not its name); tags from the front matter are outlined and only
  change in the file, tags added there are kept in the database. "Edit description…" opens the
  space's item page, with its file's editor, tags, spaces and "Remove from library" (which hides
  the space, restorably, like any item; so does deleting its file). New spaces' files go in the
  folder they're made in ("Space…" in "+ Add here"), beside the item when made from an item
  page's Spaces row, beside the original for "Duplicate space", and in `data/managed/spaces/`
  otherwise.
- **Double-click** a card on a space to open it. Shift-double-click selects it and every card its
  arrows lead to or come from, in place of the selection. Delete (and ⌘X) take only the
  selected cards that are shown off the space: a card whose file is missing stays.
- **Copy and paste between spaces**: ⌘C copies the selected cards with their layout and the arrows
  between them (⌘X does too, then takes them off the space); ⌘V puts them back where they were,
  and selects them. On another space they keep those places if nothing's there and they're near
  that space's cards, else they go near the middle of the view, clear of the cards there. Cards
  already on that space stay where they are, though arrows to them are added. Pasting anywhere else gives the cards' titles
  and links as text.
- **Undo** (⌘Z) takes back the last change, one level deep, in the tab it was made in and only
  on the page it was made on: going to another page or space lets go of it, even if you come
  back (reloading keeps it). On a space it undoes moving cards; moving the same cards again
  (without leaving the space in between) counts as one move, so ⌘Z puts them back where they
  were before both. Bringing a card to the front by clicking it isn't undone. Delete (or ⌘X)
  of cards and arrows is undone too: the cards come back where they were, with their arrows
  (⌘X's cards stay on the clipboard). Cards whose items have been removed from the library
  since aren't put back or moved back, and the note says how many. Everything the 📁
  panel puts on or takes off, from opening it to closing it, is one change: ⌘Z (with the panel
  open or after) takes the space back to the cards it had when the panel opened, those taken off
  coming back where they were, with their arrows. With the panel open, ⌘V does nothing. Tags
  added or removed on a space (in its details) or on an item page are undone too: a run of tag
  changes, with nothing else undoable between, is undone together, back to the tags before it.
  So is a run of changes in an item page's Spaces row: ⌘Z puts the item back on the spaces it
  was on, where it was, with its arrows there, takes it off the others, and removes any space the
  run made, if nothing else has been put on it since. Remove from library on an item page is
  undone from the page it goes to (it says so): ⌘Z there brings the item back, with its places
  on spaces, and opens it; if it's been deleted for good, or its file has gone, it says so
  instead and nothing changes. Remove folder is undone the same way, from the folder above it:
  ⌘Z brings the folder back with everything in it and opens it again. If the folder has been
  deleted for good, or has gone from disk, it says so and nothing changes; items whose files
  have gone stay removed, and it names them. ⌘Z in a text field with text in it undoes the typing instead; in an empty one (a tag box just after
  adding a tag) it's the page's undo.

## Tools

Command-line importers in `tools/` turn other services' exports into Markdown files with front
matter; point them at a folder in `data/managed/` and the library indexes what they write. They have
no dependencies beyond Node.

- `node tools/storygraph.mjs <out-dir> <StoryGraphExport.csv> [--limit N] [--no-covers]` (or `npm run tool:storygraph <StoryGraphExport.csv>`,
  into `data/managed/books/storygraph`): one file
  per book (title, authors, ISBN, status, dates, rating, tags, review, links to StoryGraph and Open
  Library, …), tagged `storygraph` and `book` besides its own tags, with an Open Library cover
  linked by cover ID (looked up once per ISBN, at most one a second, and cached in
  `<out-dir>/.covers.json`; an edition with no cover of its own gets its work's first cover, from
  some other edition, and a book with no ISBN, or no cover either way, gets one by searching for
  its title and author, if a result has the same title and author). With `GOOGLE_BOOKS_KEY` set
  (in the environment or in `.env`), Google Books is tried last, by ISBN and then by title and
  author; its covers are smaller. The run ends by saying how many books still have no cover.
  Covers chosen by hand go in `<out-dir>/.covers-manual.json`, by ISBN or by `"title|author"`
  (the first author), e.g. `{"2043...A Merman I Should Turn to Be|Nisi Shawl":
  "/books/cover-art/2043-nisi-shawl-cover.jpeg"}`: the run writes them into the books' files
  instead of looking anything up, so the files aren't edited by hand and still get StoryGraph's
  changes. A path from the top of the tree (starting with `/`) keeps working when a book moves. Books go in folders by status and month:
  `read/<year>/<month>` by the most recent reading, `to-read/<year>/<month>` by date added, and so
  on. Run it again after a new export: books are matched by ISBN, moved if their folder changed
  (the library follows them, so they keep their places on spaces), rewritten only if they changed,
  and nothing is deleted. A book whose edition you changed on StoryGraph (a new ISBN) takes over
  its old file, matched by authors and title (then date added and reading dates, among several or
  when no title is alike, as for a translation), so it keeps its places on spaces and its tags;
  files of books no longer in the export are reported. Files edited by hand (say, to point `cover` at another edition's) are left alone,
  though they no longer get StoryGraph's changes; the tool keeps hashes of what it wrote in
  `<out-dir>/.written.json` to tell.
- `node tools/pick-covers.mjs <storygraph-dir> <cover-art-dir> [book.md …] [--browser "Brave Browser"] [--no-open]`
  (or `npm run tool:pick-covers`, for `data/managed/books/storygraph` and `data/managed/books/cover-art`):
  goes through the StoryGraph books with no cover, most recently changed first, asking for each
  whether to search; yes opens a Google Images search in the browser and asks for the image's URL
  (an image address, a Google Images result link, or a `data:` URL). The image is saved in
  `<cover-art-dir>`, named like the book's file, and listed in `.covers-manual.json`; a bad URL
  can be retried, Enter skips, `q` stops. Books named after the folders (their files, relative to
  `<storygraph-dir>`; through npm, `npm run tool:pick-covers -- read/…/a.md …`) are gone through
  instead, covers or not, to replace poor ones. Run the importer afterwards to write the covers in. Both
  folders must be in the same tree, as the cover is a path from its top.
- `node tools/overleaf.mjs <dest-dir> <download.zip> [--dry-run]` (or `npm run tool:overleaf --
  <download.zip>`, into `data/managed/overleaf`): unpacks Overleaf's download of several projects
  (a zip of zips, one per project; a single project's zip works too) into a folder per project,
  named after it, leaving out LaTeX build leftovers. Run again with a later download, it updates
  each project in place: changed files copied over, files gone from the project deleted (only
  those it put there, listed in the folder's `.overleaf-import.json`, so notes added in the app
  stay), unchanged ones (by content) left alone so they aren't indexed again. Files are dated when
  they're unpacked: the zip's times are Overleaf's in UTC, read as local time. Projects missing from the
  download are left as they are.

Key files: `src/lib/server/{sync,folders,rules,ingest,search,render,db,migrate,models,paths}.ts`, settings in `src/env.ts`.

## Configuration

Environment variables (declared in `src/env.ts`, put them in `.env`):

| Variable | Default | |
| --- | --- | --- |
| `CHAT_MODEL` | `gemma4-12b-128k:latest` | e.g. `gemma4:cloud` after `ollama signin` for a larger, faster model |
| `EMBED_MODEL` | `embeddinggemma` | recorded in the database; switching models is refused until you delete `data/library.db` to re-index |
| `OLLAMA_HOST` | `http://localhost:11434` | the server for any model without a base URL of its own |
| `OLLAMA_API_KEY` | (empty) | bearer key for `OLLAMA_HOST`, e.g. when it is `https://ollama.com` |
| `CHAT_API`, `EMBED_API` | `ollama` | `openai` for an OpenAI-compatible service (OpenRouter, Together, a hosted vLLM, …) |
| `CHAT_BASE_URL`, `EMBED_BASE_URL` | (`OLLAMA_HOST`) | each model's own server; for `openai`, include the version path (`https://openrouter.ai/api/v1`). Left empty with `openai`, it is `OLLAMA_HOST/v1`, Ollama's own OpenAI endpoint |
| `CHAT_API_KEY`, `EMBED_API_KEY` | (`OLLAMA_API_KEY` if no base URL) | bearer key for that server |
| `CHAT_REASONING_EFFORT` | `none` | with `CHAT_API=openai`, sent as `reasoning_effort` so thinking models answer without reasoning first; set it empty if a service rejects it |
| `DATA_DIR` | `data` | |

## Notes

- Markdown is rendered as trusted HTML, since it comes from your own files.
- Link fetching follows any URL you give it; this is meant to run locally, not as a public server.
- `npm run build && ORIGIN=http://localhost:3000 node build` runs the production server
  (adapter-node). `ORIGIN` must match the address you browse to, or form posts are rejected.
