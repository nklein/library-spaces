# File formats

Everything in the library is a file in `data/managed` or `data/unmanaged`, one item per file.
A file's kind comes from its extension.

| Kind | Extensions |
| --- | --- |
| [Markdown](#markdown) | `.md`, `.markdown` |
| [Link](#link-files) | `.link` |
| [Space](#space-files) | `.space` |
| [LaTeX](#latex) | `.tex`, `.sty`, `.bib` |
| Code | `.js`, `.py`, `.json`, and many more |
| Image | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg` |
| PDF | `.pdf` |
| Text | anything else |
| File | anything that can't be read as one of the above: binary, not UTF-8, or over 1 GiB |

What's indexed for each kind, for searching, is in [SEARCHING.md](SEARCHING.md#whats-indexed).

## Front matter

Markdown, `.link`, and `.space` files may start with front matter: a YAML block between `---`
lines.

```
---
title: The Complete Stories
cover: /books/cover-art/complete-stories.jpg
tags: [book, short stories]
author: Flannery O'Connor
---
```

Values are read as text, as they're written: `isbn: 0441478123` keeps its leading zero, and
`done: no` is the word "no". A list (`[a, b]`, or `- item` lines) is a list of values; fields
nested under a field are shown on one line. Front matter that isn't valid YAML (say,
`title: [Dev] Site`, which YAML reads as the start of a list) is read line by line instead, as
`key: value` lines, and its item page says so: quoting the value fixes it.

The following fields mean something to the library:

- **`title`** names the item instead of its file name.
- **`cover`** is an image shown on the item's card instead of its excerpt. It's one of:
  - a path relative to the file, inside its folder (`images/cover.jpg`);
  - a path from the top of the file's tree, starting with `/`
    (`/books/cover-art/a.jpg` is `data/managed/books/cover-art/a.jpg`, for a file in
    `data/managed/`), which keeps working when the file moves;
  - an http(s) URL.
- **`tags`** are the item's tags: `tags: a, b`, `tags: [a, b]`, or a `- a` list. They're shown
  outlined on the item page and can only be changed in the file. You can add more tags in the app,
  and remove them there; those are kept in the library's database, rather than written into the
  file (see [`DETAILS.md`](DETAILS.md#tags)).

Any other fields are shown in a table on the item page. `.space` files have one more field of
their own, `space` (see [below](#space-files)).

## Markdown

HTML in a Markdown file is shown as it is, scripts included: see
[SECURITY.md](SECURITY.md#your-files-are-trusted).

## Link files

Links saved in the library are stored in `.link` files. A `.link` file contains (optional) front
matter, then the URL.

```
---
title: Kissing number - Wikipedia
cover: https://en.wikipedia.org/static/apple-touch/wikipedia.png
---
https://en.wikipedia.org/wiki/Kissing_number
```

A link can be to a web page, a PDF, or an image. The library fetches it, indexes its text (or,
for an image, a description), and keeps nothing else: no copy of the page, the PDF, or the image.
Links to anything else (a video, say) are kept, but only their front matter is indexed.

The front matter is indexed too, all but the cover, so a link's title, tags, and other fields
find it. Editing them doesn't fetch the page again: only the front matter is indexed again,
or, for a new title, the page as it was fetched.

## Space files

A space is described by a `.space` file: Markdown with front matter.

```
---
title: Shortwave Design
space: shortwave-design
tags: shortwave
cover: /some/image.jpeg
---
What the space is for: shown in its details panel.
```

- **The file holds** the space's name (`title`), tags, cover, and description (the body). Its
  cards and arrows aren't in the file: they're kept in the library's database. So a copy of the
  file elsewhere doesn't bring them, and backups need the database (see
  [BACKUPS.md](BACKUPS.md)).
- **`space`** is a unique identifier for the space, and its address: `/?space=shortwave-design`.
  In `data/managed/`, if a file has none, or one another space already uses, the app gives it
  one. Leave it there: there are edge cases where changing or deleting it while also moving the
  file loses the space's cards, and changing it breaks bookmarks to the old address.
- **Moving or editing the file** keeps the space, with its cards. A copy of the file becomes a new,
  empty space.

How spaces are used is in [DETAILS.md](DETAILS.md#spaces).

## LaTeX

LaTeX projects can be brought in from Overleaf with the [Overleaf importer](TOOLS.md#overleaf).

## Editing files

Text files in `data/managed/` can be edited on their item page.
