# Tools

Command-line tools in `tools/`. They need nothing beyond Node and what `npm install` brings.
Each can be run with `node tools/<tool>.mjs` or through npm with the usual arguments filled in
(arguments after `--` are passed on).

The importers write files with [front matter](FILE-FORMATS.md#front-matter) into a folder of
`data/managed/`, and the library indexes what they write, as for any file put there (see
[STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md#when-files-change)). They never write into
`data/unmanaged/`.

In Docker, the tools are in `/app/tools` and run over ssh (see
[INSTALL-DOCKER.md](INSTALL-DOCKER.md#getting-files-in-and-out)).

## utilities/

### fetch-models

```sh
npm run tool:fetch-models [-- --update]
node tools/fetch-models.mjs [--update]
```

Fetches the models the library uses, `EMBED_MODEL` and `CHAT_MODEL`, into the Ollama at
`OLLAMA_HOST` (or a model's own `EMBED_BASE_URL` or `CHAT_BASE_URL`, with its key).

- The default chat model, `gemma4-12b-128k`, isn't in Ollama's library: it's made as `Modelfile`
  says, from `gemma4:12b` with a 128k context.
- Models already there are left alone; `--update` fetches them again.
- Models reached through an OpenAI-compatible API (`EMBED_API` or `CHAT_API` set to `openai`) are
  skipped.

Settings come from the environment or `.env` ([ENVIRONMENT.md](ENVIRONMENT.md#models)). The
models are described in [AI-MODELS.md](AI-MODELS.md). In Docker, the `ollama-models` service runs
this tool.

## importers/

### storygraph

Turns a [StoryGraph](https://thestorygraph.com/) export into one Markdown file per book, with
covers. Two tools work together: the importer and `pick-covers` (for books the importer found no
cover for).

#### The importer

```sh
npm run tool:storygraph <StoryGraphExport.csv>   # into data/managed/books/storygraph
node tools/storygraph.mjs <out-dir> <StoryGraphExport.csv> [--limit N] [--no-covers] [--no-details]
```

The export's path is relative to the folder you're in, even with `npm run` (which works from any
folder in the repository).

- **One file per book:** front matter with the title, authors, ISBN, status, dates, rating, tags,
  links to StoryGraph and Open Library, and more; the review, if any, as the body. Every book is
  tagged `storygraph` and `book`, besides its own tags.
- **Folders by status and month:** `read/<year>/<month>` by the most recent reading,
  `to-read/<year>/<month>` by date added, and so on.
- **Covers** are looked up on Open Library (and on Google Books, with `GOOGLE_BOOKS_KEY` set) or
  chosen by hand. `--no-covers` makes no new lookups (books keep the covers found before). The run ends by saying how many books still
  have no cover.
- **Descriptions and subjects** come from Open Library (and a second description from Google
  Books), so the library knows what each book is about. `--no-details` makes no new
  lookups (books keep what was found before).
- **Run it again after a new export:** books are found again, moved if their folder changed (they
  keep their places on spaces), and rewritten only if they changed. Nothing is deleted; files of
  books no longer in the export are reported.
- **Files edited by hand** are left alone (though they no longer get StoryGraph's changes).
- `--limit N` takes only the first N books of the export, for trying it out.
- **Tip:** cover images saved in the library (by `pick-covers`, or ones you add) are indexed like
  any other images, and each one costs a description by the chat model. To skip them, add an
  index rule such as `exclude regex ^books/cover-art/`. They're still shown on the cards.

How covers are found, choosing covers by hand, changed editions, and edited files are in
[DETAILS-STORYGRAPH.md](DETAILS-STORYGRAPH.md).

#### pick-covers

```sh
npm run tool:pick-covers [-- read/…/a.md …]   # data/managed/books/storygraph and data/managed/books/cover-art
node tools/pick-covers.mjs <storygraph-dir> <cover-art-dir> [book.md …] [--browser "Brave Browser"] [--no-open]
```

Goes through the StoryGraph books with no cover, most recently changed first. For each, it
offers to open a Google Images search in your browser (on macOS; `--browser` chooses the browser,
and `--no-open` opens none), then asks for the image's URL: an image address, a Google Images
result link, or a `data:` URL. The image is saved in `<cover-art-dir>` and becomes the book's
cover. Enter skips a book, and `q` stops.

To pick new covers for particular books, whether or not they already have one, name their files.
Only those books are gone through, in that order:

```sh
npm run tool:pick-covers -- read/2024/05/the-complete-stories.md
```

A book's file can be named in any of these ways:

- **its path**, absolute or relative to the folder you're in (with `npm run`, where you typed the
  command, not the repository);
- **relative to `<storygraph-dir>`**, as above;
- **as the library shows it**, from the top of the tree (`books/storygraph/read/…`);
- **its file's name alone** (`the-complete-stories.md`, or without `.md`), if only one book has
  it.

Anything that isn't a book file in `<storygraph-dir>` is skipped with a warning saying why.

Run the importer afterwards to write the covers into the books' files. Both folders must be in
the same tree (`data/managed` or `data/unmanaged`). See
[DETAILS-STORYGRAPH.md](DETAILS-STORYGRAPH.md#covers-chosen-by-hand).

### overleaf

```sh
npm run tool:overleaf -- <download.zip> [--dry-run]   # into data/managed/overleaf
node tools/overleaf.mjs <dest-dir> <download.zip> [--dry-run]
```

Unpacks [Overleaf](https://www.overleaf.com/) projects into the library. Overleaf's project list
downloads several projects as one zip; a single project's zip works too.

- **A folder per project**, named after it, keeping its subfolders. LaTeX build leftovers (`.aux`,
  `.log`, `.synctex.gz`, and the like) and macOS's extra files are left out.
- **Run again with a later download**, it updates each project in place: changed files are copied
  over, files gone from the project are deleted, and unchanged files are left alone, so they
  aren't indexed again.
- **Only files it put there are deleted**: each project's folder lists them in
  `.overleaf-import.json` (hidden from the library). Leave that file be. A note or link added to
  the folder in the app stays.
- **Projects missing from the download** are left as they are.
- **Files are dated when they're unpacked**, not with the zip's dates.
- `--dry-run` says what it would do and does nothing.

It needs `unzip` (macOS has it). How LaTeX files are shown is in
[FILE-FORMATS.md](FILE-FORMATS.md#latex).
