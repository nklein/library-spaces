# The StoryGraph importer, in detail

The StoryGraph tools ([TOOLS.md](TOOLS.md#storygraph)) turn a StoryGraph export into a book file
per book and keep those files up to date as you export again. They look up covers, descriptions,
and subjects for you, and let you choose covers by hand where the lookups fail. Files you've edited by hand are never
overwritten.

The sections below say where covers, descriptions, and subjects come from, how to choose covers
by hand, and how books are followed from one export to the next.

## The importer's own files

The tools keep a few files of their own in the output folder (`data/managed/books/storygraph`
through npm). They're hidden from the library, which always leaves out hidden files.

| File | Kept by | What it holds |
| --- | --- | --- |
| `.covers.json` | the importer | what each cover lookup found, so it isn't looked up again |
| `.covers-manual.json` | you and `pick-covers` | covers chosen by hand |
| `.details.json` | the importer | what each lookup of descriptions and subjects found |
| `.written.json` | the importer | a record of what it wrote, to tell which files were edited by hand |

Only `.covers-manual.json` is meant to be edited. Deleting `.covers.json` or `.details.json` makes
the next run look every cover, or every description, up again; deleting `.written.json` makes it treat every file as edited by hand.

## Covers

Each book's `cover` is the first of these that has one:

1. **Chosen by hand**, in `.covers-manual.json` (below).
2. **Open Library, by ISBN.** For an edition with no cover of its own, another edition's cover.
3. **Open Library, by title and author**, for a book with no ISBN or no cover either way, if a
   result has the same title and author.
4. **Google Books**, if `GOOGLE_BOOKS_KEY` is set (in the environment or `.env`; see
   [ENVIRONMENT.md](ENVIRONMENT.md#for-the-tools)): by ISBN, then by title and author. Its covers
   are smaller.

Lookups by ISBN are made at most once a second, as Open Library asks, so the first run over a
large export takes a while. What every lookup found is kept in `.covers.json`, so later runs are
quick. Delete the file to have them all looked up again (say, once Open Library has more covers).

Open Library covers are linked rather than downloaded (see
[FILE-FORMATS.md](FILE-FORMATS.md#front-matter)). A cover that has gone missing shows the book's
excerpt instead.

The run ends by saying how many books still have no cover. `pick-covers` goes through them.

## Descriptions and subjects

StoryGraph's export says little about what a book is: a title, authors, and your review if you
wrote one. So the importer adds what Open Library and Google Books know, for the library to
index and show (search finds books by them, and guessed tags get much more to go on):

- **Open Library Description**, a section of the body: its description of your edition if it
  has one, else of the book's work (all its editions), usually a synopsis. A work's description
  is in whatever language its editor wrote it in, so now and then it's in another language.
  Nothing is left out for its language: better to index some text that isn't wanted than to miss
  some that is.
- **Google Description**, another section: Google Books' description, often a publisher's blurb.
  Both are kept when both have one: between them most books get one. They come after your review
  and content warnings, so a card's excerpt still shows your own words first. They're in the body
  rather than the front matter so their paragraphs and lists show as they should; HTML in them is
  turned into Markdown.

In the front matter:

- **`subjects`**: Open Library's subject headings, which are much like tags (Feminism, African
  American women, Data structures (Computer science)). At most 30.
- **`subject_people`** and **`subject_places`**: the people and places it lists, at most 15 each.

How they're found:

- **Open Library:** the edition by ISBN leads to its work. A book with no ISBN, or one Open
  Library doesn't know, is searched for by title and author, and only a result with the same title
  and one of the authors counts.
- **Google Books** (with `GOOGLE_BOOKS_KEY`): by ISBN, then by title and author, matched the same
  way. If Google refuses (its daily quota, which a first run over a large export uses up), the
  run says how many were left, and later runs look them up.

Open Library's headings are tidied before they're written. Machine-made entries go
(`award:hugo_award=2013`, `nyt:…`, `series:Harry_Potter`, classification and call numbers, BISAC
codes like `Soc001000`), along with duplicates. Headings in other languages stay (Féminisme,
Feminismus), and so do Open Library's own mistakes. Guessed tags still need your ✓.

What every lookup found is kept in `.details.json`, with the headings as Open Library has them,
so changing the tidying needs no lookups. The first run over a large export makes about two Open
Library requests a book, at most one a second: around 40 minutes for 1,200 books. (Runs before
editions' descriptions were kept look each ISBN's edition up once more: about 20 minutes.) `--no-details`
makes no new lookups: books keep what earlier runs found, and new ones get none. Files edited by hand don't get them, as with any other change.

### Covers chosen by hand

`.covers-manual.json` maps a book to the `cover` its file should have. A book is named by its
ISBN (or StoryGraph's UID, for a book with none), or by `"title|author"`, with the first author:

```json
{
	"9780000000002": "https://covers.openlibrary.org/b/id/12345-M.jpg?default=false",
	"2043...A Merman I Should Turn to Be|Nisi Shawl": "/books/cover-art/2043-nisi-shawl-cover.jpeg"
}
```

Titles and authors are compared loosely (case, punctuation, and the like don't matter).

The cover is a URL or a path from the top of the tree (starting with `/`), which keeps working
when the importer moves the book to another folder.

The importer writes it into the book's file instead of looking anything up. So you don't edit
the books' files by hand to change a cover, and they still get StoryGraph's changes.

`pick-covers` adds to this file: it saves the image you choose in the cover-art folder and lists
it here. Run the importer afterwards to write the covers into the books.

## Running it again

Run the importer after each new export.

- **Books are found again** by their ISBN (or StoryGraph's UID), even if the title changed.
- **A book whose folder changed** (you read it again; it moved from to-read to read) is moved and
  keeps its places on spaces and its tags.
- **Files are rewritten only if their content changed.**
- **Nothing is deleted.** The run says how many files weren't in the export, listing them when
  there are few.

### A changed edition

A book whose edition you changed on StoryGraph comes with a new ISBN (or its first). Its old file
is used for it when no other book in the export claims that file and it's the only one by the
same authors with the same title. Among several such (or when no title is alike, as for a
translation), it's the one with the same date added, then the same reading dates. The file is
moved to its new name and rewritten, so the item keeps its places on spaces and its tags.

A book that fits more than one old file is written as a new book, and the run lists it.

### Files edited by hand

A file you've edited isn't rewritten (though it's still moved to its folder). It doesn't get
StoryGraph's later changes either. The run lists it, and deleting the file makes the next run
write it afresh.

To change a book's cover, use `.covers-manual.json` rather than editing the file.
