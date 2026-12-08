# Library-Spaces

A local library of files, links and notes with retrieval-augmented search and answers (Ollama),
plus "spaces": infinite canvases for arranging cards. Behaviour is documented in `docs/` (start from
`README.md`); this file is for working on the code. Keep `docs/` up to date with changes.

## Commands

- `npm run dev` — dev server on http://localhost:5180 (5173 is taken on this machine).
- `npm run check` — svelte-kit sync + svelte-check. Run after every change; keep it at 0 errors, 0 warnings.
- `npm run build` — production build (adapter-node). Running it (`npm start`, which is `node ./build/index.js` reading `.env`) needs `ORIGIN` set,
  or form POSTs are rejected as cross-site.
- There is no test suite; changes are verified in a headless browser (see Testing).

## Layout

- `src/lib/server/`
  - `db.ts` — schema and migrations (additive `ALTER TABLE`s run at import), item/meta helpers.
  - `ingest.ts` — chunking, embedding, `indexFile` (`.link` files too), SVG rendering/description.
  - `links.ts` — the `.link` file format, fetching pages, page text and icons.
  - `sync.ts` — watches `data/managed` and `data/unmanaged` (not inside symlinked folders),
    indexes new and changed files, writes uploads, notes (Markdown, into a folder) and `.link` files, follows moved files by hash, catches up at startup, applies index rules,
    reconciles on rule changes, restores removed items. All indexing goes through its `serialize`
    queue (one thing at a time: Ollama handles one request per model).
  - `rules.ts` — `data/index-rules.txt` parsing, watching, saving.
  - `folders.ts` — folder items (empty folders, folder cards), removing/restoring whole folders.
  - `covers.ts` — describing cover images (front matter `cover`) for the index, in the background
    when turned on from Controls (the pass is in `sync.ts`).
  - `guesses.ts` — guessed tags, from the tags of the items nearest in meaning (`/guesses`).
  - `search.ts` — hybrid retrieval (keyword lines via FTS5 + embeddings) and streamed answers.
  - `spaces.ts` — spaces, cards, arrows; `applySpaceOp` handles the canvas's saves.
  - `spacefiles.ts` — spaces' `.space` files (each space's item: title, tags, description,
    `space:` slug); making, renaming, duplicating spaces, and tying files to spaces by slug.
  - `undo.ts` — undo records (signed with a key kept in `meta`): undoable changes return one, the
    tab keeps it in sessionStorage (`src/lib/undo.ts`), and ⌘Z sends it to POST `/undo`.
  - `models.ts` — embeddings, streamed answers and image descriptions, through Ollama's API or an
    OpenAI-compatible one (`CHAT_API`, `EMBED_API`).
  - `migrate.ts` — one-off data migrations run at startup from `hooks.server.ts`.
  - `embedmodel.ts` — the startup check that a changed `EMBED_MODEL` is confirmed
    (`EMBED_MODEL_CHANGE_CONFIRM`); `sync.ts` then re-embeds chunks without vectors.
  - `paths.ts` — `data/` paths; `within()` guards against escaping them; `locateFile` finds an
    item's file in its tree.
- `src/lib/components/SpaceView.svelte` — the canvas: tools, selection, arrows, the space dial
  and the blended transitions between spaces. Large; read the section comments.
- `src/lib/components/LibraryViews.svelte` — Grid, List and By type, on the library page
  (`mode="page"`) and in a space's 📁 panel (`mode="select"`, putting items on the space).
- `src/lib/place.svelte.ts` — the tab's place in the library (folder, Folders switch, filters)
  and view, in sessionStorage; the server keeps the last one (`meta` `last_place`) for new tabs.
- `src/lib/browse.ts`, `arrows.ts`, `tags.ts`, `types.ts` — shared by server and browser.
  `libraryView` in browse.ts decides what a view shows at a place.
- `src/routes/` — `/` (Spaces/Grid/List/By type; its actions add uploads, notes and links to
  a folder), `item/[id]`, `search` (+ `search/ask` NDJSON stream), `controls` (indexing activity,
  pending retries, index rules, removed items), `spaces/[id]` (POST ops), `files/[id]` (serves
  files). `add` and `rules` only redirect.

## Conventions (SvelteKit 3 / Svelte 5)

- Import from `src/lib` as `#lib/<path>.ts` (with the extension), not `$lib`.
- Environment variables are declared in `src/env.ts` (`defineEnvVars`) and read from
  `$app/env/private`; `building` comes from `$app/env`.
- `ServerInit` is from `@sveltejs/kit/hooks`; `SubmitFunction` from `$app/forms`.
- Shallow navigation: `goto(url, { shallow: true, replace: true })` (`pushState`/`replaceState`
  are deprecated).
- Runes only. To edit a prop-derived value locally, use a writable `$derived`; initialise state
  from props inside a function to avoid `state_referenced_locally` warnings.
- Comments explain *why*; keep the existing tone (short, plain sentences).

## Data and storage

- `data/` is gitignored and is the user's library: `library.db`, `managed/`, `unmanaged/`,
  `failures/`, `index-rules.txt`. Never modify it while testing; work on a copy.
- Two trees, shown merged: `data/managed` is the library's own (it writes and deletes there);
  `data/unmanaged` holds symlinks into other repositories. Never write into it. An item's file
  is its `tree` plus `file_path`; the same path in both trees is two items. Index rules apply to
  the path alone.
- Links are `.link` files (front matter, then the URL); their page text is stored in the
  database and fetched again only when the URL changes or on Re-index.
- Text files are stored as pointers: chunks are character ranges into the files, and the
  database keeps only previews, hashes, vectors and a contentless FTS5 index. Only text with no
  file (link pages, image descriptions) is stored.
- "Remove from library" is a soft delete (`items.removed_at`) so items can be restored with
  their places on spaces; code that lists or reconciles items must respect it.
- Items whose files can't be found are hidden (`listShownItems`), not deleted.

## Gotchas

- Edits to `sync.ts`, `hooks.server.ts` or migration code need a dev-server **restart**: the
  files watcher and rule-change hook are registered once per process, so HMR leaves the old
  code running. Say so when a change needs it.
- Vite refuses a second dev server for the same project; use `--bypass-lock` for a test server.
- Grabbing on the canvas captures the pointer, so per-element click/dblclick handlers don't fire
  in grab mode; handle them on the canvas and hit-test (see `ondblclick` in `SpaceView`).
- Prompt reading on the local GPU is slow (~75 tokens/s): keep answer prompts around 3–4k tokens.

## Testing

Test against a copy of the database in a scratch directory, with a second dev server:

```sh
sqlite3 data/library.db ".backup /tmp/x/data/library.db"   # plus index-rules.txt, files/ links as needed
DATA_DIR=/tmp/x/data npx vite dev --port 5199 --strictPort --bypass-lock
```

Drive it with `playwright-core` (installed outside the project) and Playwright's cached
Chromium headless shell; wait for `networkidle` before interacting, or clicks land before
hydration. Avoid heavy Ollama work (embedding, chat) while the user may be using the app, and
stop test servers when done.

## Working agreements

- Commit only when asked: one commit per finished feature on `develop`, with a message that
  says what changed and why. Never push.
- Ask before adding dependencies; disk space is tight.
