# How it's built

You don't need any of this to use the library. It's for changing or extending it. The code's
layout and conventions are in [CLAUDE.md](../CLAUDE.md).

## Overview

- **Stack:** SvelteKit 3 and Svelte 5 (runes), on Node, with the adapter-node production build.
- **Storage:** one SQLite database, `data/library.db` (better-sqlite3), with sqlite-vec for
  vectors and FTS5 for keywords.
- **Models:** Ollama's API or an OpenAI-compatible one, for embeddings and chat
  (`src/lib/server/models.ts`).
- **Files:** the two trees are watched with `fs.watch` (recursive) and indexed one thing at a
  time.
- **Settings:** declared in `src/env.ts`.

Key files: `src/lib/server/{sync,folders,rules,ingest,search,render,db,migrate,models,paths,spaces,spacefiles}.ts`
and `src/lib/components/SpaceView.svelte` for the canvas.

## Storage

- **Text files are stored as pointers.** Each chunk is a character range of its file; the
  database keeps a ~400-character preview, the file's SHA-256, the vectors, and a contentless
  FTS5 index (it stores only the index). Excerpts are read from the files when searching; if a
  file's hash no longer matches, its excerpts are marked as possibly off.
- **Text with no file of its own is stored:** fetched link pages, image descriptions, and PDF
  text (with form feeds marking pages, so each chunk records the page it starts on).
- **A link's front matter** is a chunk of its own, with `ord` -1 (`FIELDS_ORD`), so it can be
  replaced alone when only the front matter changes. A new title re-embeds every chunk (each
  vector includes the title), from the page text kept in `items.content`.
- **A cover's description** is a chunk of its own too, with `ord` -2 (`COVER_ORD`), made from
  `cover_descriptions` (keyed by the cover's URL or `<tree>:<path>`), so indexing never waits on
  describing it. `covers.ts` describes covers; the pass in `sync.ts` runs while the `meta`
  `describe_covers` is `1`, an item per turn of the queue.
- **Spaces:** each `.space` file is an item (kind `space`); the `spaces` table ties it to its
  canvas by `item_id`, with its `slug` and its view (`scale`, `center_x`, `center_y`). Cards and
  arrows are in `space_cards` and `space_arrows`. A space's name is its item's title.
- **Tags:** `item_tags`, with `from_file = 1` for tags from front matter (read-only in the app)
  and `0` for tags added in the app.
- **Guessed tags** (`guesses.ts`, served by `/guesses`): an item's vector is the normalised mean
  of its chunks' vectors; each item's 12 nearest of the same type (cosine similarity at least
  0.45) vote for their tags, weighted by similarity. A tag with at least a third of the votes,
  from at least 3 items, is guessed. Neighbours are worked out for every item at once (about two
  seconds for 2,400 items) and kept until the index changes, at most every 10 minutes. Turned
  down guesses are in `tag_dismissals`.
- **Removal** is a soft delete (`items.removed_at`) plus an exact-path exclude rule, so a
  restored item keeps its id, and so its places on spaces.
- **The embedding model's name** is kept in `meta` (`embed_model`), with the vectors' size
  (`embed_dims`). A different `EMBED_MODEL` must be confirmed at startup (`embedmodel.ts`). The
  new model is asked for one vector first, and again on confirming; if it fails, the start exits
  with the reason and no code. Otherwise the first start stores a code with the old and new names
  in `meta` (`re-index confirm`) and exits; a start with `EMBED_MODEL_CHANGE_CONFIRM` set to that
  code drops `vec_chunks`, records the new model, and clears the code. Restoring the old model
  clears it too.

## Indexing

- **Chunking:** text is split at paragraph breaks into chunks of about 1200 characters; longer
  paragraphs are split hard.
- **Embedding prompts:** chunks are embedded as `title: <title> | text: <chunk>`, and questions
  as `task: search result | query: <question>`, the prompts `embeddinggemma` was trained with.
  Other embedding models get them too.
- **Vectors** go in a sqlite-vec table, compared by cosine distance. Its dimension is set by the
  first vector stored.
- **Image descriptions** are capped at 1024 tokens, with a repeat penalty, as a description can
  otherwise loop until the context is full. SVGs are rendered to PNG in memory with resvg first,
  and their text (title, desc, and text labels) is added.
- **PDFs** are read with `pdftotext`. **Thumbnails** (images over ~300 KB) are WebP, made with
  ImageMagick's `magick`, in `data/thumbs/`.
- **Rendering:** Markdown with marked (as trusted HTML), code and LaTeX source with Shiki, and
  LaTeX display math with KaTeX (`\label{…}` removed, as KaTeX doesn't know it).

## Watching and the queue

- **One thing at a time:** all indexing goes through one queue (`serialize` in `sync.ts`), as
  Ollama answers one request per model at a time.
- **Settling:** a changed file is indexed once its modification time is 2 seconds old. A file
  dated in the future is indexed straight away.
- **Skipping:** each item records the SHA-256 of the bytes indexed and the file's size and
  modification time. A file whose size and time still match isn't read; one whose hash matches
  isn't indexed again.
- **Moves:** a new file with the same hash as an item whose file has gone missing is that item's
  file, moved. A `.space` file is matched first by its `space:` slug, so a file moved *and*
  edited keeps its space (`adoptMovedSpace` in `spacefiles.ts`). After indexing, `syncSpaceFile`
  settles slugs: a copy gets a new one, a file changed to another space's slug gets its own back,
  and a change to an unused slug is adopted. Slugs are only written into files in `data/managed`.
- **Retries:** temporary errors are retried every 30 seconds, up to 3 attempts. Unreadable files
  get a note at `data/failures/<managed|unmanaged>/<path>.error`, which stops them being tried
  again until they change. Every failure still gets an item (`markIndexFailed`), of kind `file`
  when the file can't be read at all; at startup, notes left without an item from before are
  dropped and their files indexed again (`retryFailuresWithoutItems`). Files over 1 GiB
  (`MAX_READ_BYTES`) aren't read or hashed, so they can't be followed when moved.
- **Symlinked folders** aren't watched inside. The time each link was last looked inside is kept
  in `meta`; at startup, a linked folder is looked inside only if its link's modification time is
  later.
- **Hooks:** the watcher and the rule-change hook are registered once per process, so changes to
  `sync.ts`, `hooks.server.ts`, or the migrations need a server restart, not just a reload.

## Startup

`init` in `src/hooks.server.ts` runs before the first request:

1. The embedding model check (above), first, so refusing a change leaves everything as it was.
2. The migrations in `migrate.ts`, each cheap once done:
   - `splitTrees`: the old `data/files/` becomes `data/managed/`, its symlinks move to the same
     paths in `data/unmanaged/`, and links stored only in the database become `.link` files;
   - `migrateStorage`: text files stored whole become pointers into their files, keeping their
     embeddings;
   - `buildKeywordIndex`: fills the keyword index for chunks from before it existed;
   - `markSvgsForReindex`: SVGs once indexed as text are indexed again, as images;
   - `updateTextKinds`: brings items' kinds up to date with the list of extensions;
   - `applyFrontMatter`: applies front matter to files indexed before it was read;
   - `indexLinkFields`: adds front matter chunks to links indexed before they had them, with no
     vectors: the re-embedding at startup embeds them;
   - `spacesAsItems`: gives spaces stored only in the database `.space` files, in
     `data/managed/spaces/`.
3. `startSync`: starts the watchers, then queues removing newly excluded items, emptying the
   retired `data/inbox/`, the catch-up pass, re-indexing items with no recorded hash, retrying
   PDFs that failed before PDFs could be read, and re-embedding.
   - **Re-embedding** (`startReembedding` in `sync.ts`) embeds chunks that have no vectors, which
     after a change of model is all of them, from the text already there: stored text, or the
     chunk's range of its file. A file whose hash no longer matches is indexed again instead.
     Each item is its own turn in the queue, so new files aren't kept waiting. It stops if the
     model server fails and tries again a minute later, and it runs at every start, so an
     interrupted run carries on.

## Search

- **Exact matches:** terms in the question are looked up in an FTS5 trigram index over the chunks
  (contentless), and the matching lines read from the files, with line numbers and context.
- **Meaning:** the nearest chunks to the question's vector. 6 are taken when there are exact
  matches, 8 when there are none.
- **Answers:** the sources, numbered, go to the chat model with a system prompt telling it to
  answer only from them and cite them, and the answer streams back from `POST /search/ask` as
  newline-delimited JSON (sources first, then text, then token counts and timings). Stopping
  aborts the request to the model.

## Serving files

- **`/files/<id>`** serves an item's file, and **`/item/<id>/<path>`** files beside it (down from
  its folder only: no `..`, and no symlinks below it). The item page's address ends in a slash so
  relative references in Markdown resolve there.
- **Served files** get `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline';
  sandbox` and `X-Content-Type-Options: nosniff`, so a stored file can't run script in the app's
  origin. PDFs are left without it, as browsers won't show them under it.
- **Link pages** are framed with `sandbox="allow-scripts allow-forms allow-popups
  allow-popups-to-escape-sandbox"`, plus `allow-same-origin` only for pages from other origins.

## Model calls

- Node's fetch gives up on response headers after 5 minutes, which a cold model and a long
  prompt can exceed, so model calls use an undici agent with no header or body timeout.
- With `CHAT_API=openai`, `reasoning_effort` (from `CHAT_REASONING_EFFORT`) is sent, so thinking
  models answer without reasoning first. The OpenAI endpoints used are `/embeddings` and
  `/chat/completions`.
- The default chat model's 128k context comes from `Modelfile` (`num_ctx 131072`); Ollama's
  default context is too small for answer prompts.

## The tools' own files

- **`.overleaf-import.json`**, in each Overleaf project's folder, lists the files the importer
  put there, the only ones it ever deletes.
- **`.covers.json`**, in the StoryGraph output folder, keys lookups by ISBN (Open Library, the
  work's cover included), `search:<title>|<author>` (Open Library's search), and
  `google:<isbn>` or `google:<title>|<author>` (Google Books), with titles and authors lowercased
  and simplified. A value is a cover ID, a URL, or `0` for nothing found.
- **`.written.json`**, beside it, maps each file the importer wrote to the SHA-256 of what it
  wrote; a file that no longer matches was edited by hand.
