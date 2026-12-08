# Searching

The Search page (`/search`) finds passages in your library that match a question, and Ask
answers the question from them.

## When you aren't finding it

- **Describe it in your own words.** A question doesn't need the document's exact words, but the
  words it would probably use help.
- **Quote exact words.** Put a word or name in quotes or backticks (`"kissing number"`,
  `` `queueMail` ``) to find passages that contain it. Words written like code (`queueMail`,
  `email-replaced`, `utf8`) are looked for exactly even without quotes. Exact words need at least
  three letters.
- **Name a file extension** (`.ts`, `.tex`) to look for those exact words only in files of that
  kind.
- **Check what the answer was given.** Ask answers only from the passages listed with it. If the
  passage you wanted isn't among them, the answer can't use it: reword the question, or quote a
  word from that passage.
- **Search part of the library.** In Grid, List, or By type, "Search here" (beside "+ Add here")
  opens the Search page limited to what's shown: see [below](#searching-part-of-the-library).
- **Browse instead.** If you know where it is or how it's tagged, the Library's folders and tag
  filters will find it more surely than a question. Tags aren't searched.
- **Check that it's indexed.** If something never turns up, it may have nothing indexed: see
  [below](#whats-indexed).

## Searching part of the library

"Search here", beside "+ Add here" in the Library's views, opens the Search page limited to the
folder you're in (with everything below it, whether or not Folders is on), and to the tags and
type you're filtering by. The limits show above the boxes, each with a × to drop it, and "Show in
the library" goes back to those items in Grid.

- **Both Search and Ask** keep to it. For Ask that matters most: it answers from only 8 passages,
  and in a narrower part of the library none of them go to near-misses from elsewhere.
- **It's still the nearest passages**, not the nearest overall with the rest left out, so a
  narrow limit still gives a full list.
- **The address carries it**, with the views' names: `/search?dir=books&tag=math&kind=markdown`.
  Searching again keeps it.

## What's indexed

| Kind | Extensions | What's indexed |
| --- | --- | --- |
| Markdown | `.md`, `.markdown` | the file, front matter included |
| Link | `.link` | its front matter (all but the cover), and the text of the page it links to; for a PDF, its text; for an image, a description written by the chat model |
| Space | `.space` | the file, front matter included |
| LaTeX | `.tex`, `.sty`, `.bib` | the file |
| Code | `.js`, `.py`, `.json`, and many more | the file |
| Image | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg` | a description written by the chat model, including any text the image shows |
| PDF | `.pdf` | the PDF's text |
| Text | anything else | the file, if it's text |
| File | anything that can't be read: binary, not UTF-8, or over 1 GiB | nothing; it's in the library, to tag and put on spaces |

What each kind is and how it's shown is in [FILE-FORMATS.md](FILE-FORMATS.md).

### Cover images

An item's cover image (its front matter `cover`) can be indexed too: the chat model describes
it, and the description is searched with the item, so a book is found by what's on its cover.
This is off until you turn it on with "Describe covers" on the Controls page, because it keeps
the model busy for a long time: about ten seconds a cover on an Apple M3, so hours for a library
of books. It works in the background, one cover at a time, after any other indexing, and then
keeps up with new files. "Stop describing covers" stops it; what's described stays indexed.

- **Descriptions are kept** by where the cover is (its URL, or its path), so re-indexing a file
  doesn't describe its cover again, and items with the same cover share one description.
- **A cover that's an image in the library** uses that image's description.
- **Nothing of the image is kept.** One that can't be fetched or read is counted on the Controls
  page and not tried again.

Some things have nothing indexed, or not what you might expect:

- **Scanned PDFs** have no text to index: there's no OCR.
- **Empty files** have nothing to index, but are in the library like any other.
- **Images** have nothing indexed if the chat model doesn't accept images (see
  [AI-MODELS.md](AI-MODELS.md#the-chat-model-chat_model)).
- **A link's page** is indexed as it was when the link was saved. Re-index on its item page
  fetches it again. A page that couldn't be fetched (it needs a password, or the site was down)
  has only its front matter indexed; its card says why. So do links to a PDF or an image over
  256 MiB, and links to anything else (a video, say).
- **Tags added in the app** aren't searched, for any kind; tags in front matter are. Filter by
  tag on Grid, List, or By type instead.
- **Files left out by the index rules** aren't indexed, nor are items removed from the library
  (see [DETAILS.md](DETAILS.md#index-rules)).
- **Files inside symlinked folders** are only looked at again when you touch the link (see
  [STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md#symlinked-folders)).
- **Files that failed** to index, say because the model server was down, have nothing indexed
  until they're retried. The Controls page lists them, with Retry all (see
  [STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md#when-indexing-fails)).
- **A file changed since it was indexed** still shows its passages, marked as possibly off,
  until it's indexed again.
