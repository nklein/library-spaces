# How it works, in detail

## In brief

Library-Spaces shows the files in two folders as one library. It indexes them, so you can search
them and ask questions about them, and lets you tag them and arrange them on spaces.

- **The Library** (`/`) browses everything by folder (in a Grid, a List, or By type) and filters
  by type and by tags. The "+ Add here" menu adds uploads, notes, links, folders, and spaces.
- **Item pages** show one file, with its tags and the spaces it's on.
- **Spaces** are canvases of cards with arrows between them. Spaces are connected: a dial moves
  between them, and a space can be a card on another.
- **Search & ask** (`/search`) finds passages by meaning and by exact words and answers
  questions from them.
- **Controls** (`/controls`) shows what indexing is doing and holds the index rules and what's
  been removed.
- **⌘Z** undoes the last change.

The sections below go through each of these. For the files the library reads, see
[FILE-FORMATS.md](FILE-FORMATS.md); for what happens when files change,
[STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md).

## Two trees

The library's files are in two folders, shown merged as one tree (a folder can hold things from
both):

- **`data/managed/`** holds the library's own files and folders. The library writes into it
  (uploads, notes, links, and spaces) and deletes from it when asked.
- **`data/unmanaged/`** holds symlinks to folders and files elsewhere (say, other repositories),
  at whatever paths you like. The library never writes to it or deletes anything in it.

The same path in both is two items. What else is in `data/` is in
[BACKUPS.md](BACKUPS.md#whats-in-the-data-folder).

## Library

The Library page (`/`) has Grid, List, and By type views, filterable by type.

- **Folders:** all three browse by folder. Everything appears in the folder its file is in.
  Folders are directories in either tree, shown even when empty (unless an index rule leaves
  them out).
- **The Folders switch** turns browsing by folder off, to show everything at and below the
  current folder, after the current folder's subfolders (still there to go further down).
- **Filtering** by type or tag keeps the folder's subfolders as they are unfiltered, each with
  how many matches it has (0 for none). The Folders switch decides whether the matches below the
  folder are listed too.
- **The top stays put:** the header (with the view buttons), the Folders switch, the type and tag
  filters, and the breadcrumbs stay at the top of the window while the folders and items below
  them scroll. In a space's 📁 panel, the same controls stay at the top of the panel.
- **Order:** everything is listed by title, A–Z, with numbers by value, ignoring a leading "The",
  "A", or "An" ("The Complete Stories" goes under C).
- **Missing files:** items whose files can't be found (deleted, or in a linked folder that was
  removed) are hidden and not counted, but they stay on their spaces and come back when the files
  do, or when a file with the same content turns up elsewhere (a move). The Controls page lists
  them, a deleted folder as one entry, and **Forget** drops them for good, with their places on
  spaces. Until then, search can still match a missing file's item (saying the file is missing).
- **Your place carries over.** Grid, List, By type, and a space's 📁 panel all show the same
  folder, Folders switch, tag filter, and type filter, so switching between them, or going to a
  space and back, keeps your place. Each tab keeps its own. A new tab starts where you last were
  in any tab.
- **The address** keeps the view and the place, so bookmarks keep them too.

### Adding

The "+ Add here" menu by the breadcrumbs adds to the folder you're in:

- **Upload files…** saves files in that folder of `data/managed/` (replacing a file of the same
  name there, which keeps its item) and indexes them like anything put there by hand.
- **Note…** asks for a name and the note's Markdown and saves it there as a `.md` file (named
  after its first line if left unnamed and numbered if the name is taken).
- **Link…** asks for a URL and writes a [`.link` file](FILE-FORMATS.md#link-files).
- **Folder…** makes a folder in `data/managed/`.
- **Space…** makes an empty [space](#spaces) there and opens it.

Beside it, **Search here** opens the Search page limited to this folder (and below), with the tags
and type you're filtering by (see [SEARCHING.md](SEARCHING.md#searching-part-of-the-library)).

### Removing a folder

"Remove folder" removes a folder and everything in it, like
["Remove from library"](#removing-items), and the Controls page lists it as one entry, to
Restore, Delete (which also deletes the folder in `data/managed/`), or Forget (for folders with
anything in `data/unmanaged/`: what's in `data/managed/` is deleted, and nothing else is
touched).

## Item pages

An item's page (`/item/<id>/`) shows its file as it is now, in a way that suits its kind (see
[FILE-FORMATS.md](FILE-FORMATS.md)).

- **Breadcrumbs** go back to the Library in this tab's view, with its Folders switch and filters.
- **A link** shows its page in a frame, a PDF in the browser's PDF viewer, and an image as it is,
  all from where they are. A site that won't be shown inside others gets a link to open it in a
  new tab instead (and, for a PDF, a picture of its first page).
- **Cards** of images and PDFs, linked or not, show the image or the PDF's first page, from a
  thumbnail kept in `data/thumbs/`.
- **Re-index** indexes it again (for a link, it fetches its page again).
- **Edit**, for text files in `data/managed/`, edits the file in place (see
  [FILE-FORMATS.md](FILE-FORMATS.md#editing-files)).
- **Tags** and **Spaces** rows: see [Tags](#tags) and
  [Spaces on an item page](#spaces-on-an-item-page).
- **Remove from library**: see [Removing items](#removing-items).

## Tags

Every item can have tags, shown and edited on its item page (not on cards, to keep them small).

- **Tags from front matter** count too. They're outlined and only change in the file (see
  [FILE-FORMATS.md](FILE-FORMATS.md#front-matter)).
- **Clicking a tag** opens the Grid of the item's folder with Folders off, showing what has it,
  there and below.
  The breadcrumbs widen it.
- **Filtering:** Grid, List, and By type filter by tags ("Filter by tag…", then "And tag…" to
  narrow). They list the folder's subfolders as always, each with how many matches it has (0 for
  none), and then the matches in the folder, or at and below it with Folders off. The 📁 panel on a space does the same, and there ⌘A adds everything it shows
  (say, everything with the chosen tags) to the space. The tag menu is alphabetical.
- **Guessed tags:** an item's page offers tags it probably should have ("Maybe", in dashed
  outlines), going by the items most like it in meaning: ✓ adds one (⌘Z takes it off again), ✕
  turns it down for good. Filtering by tags, Grid, List, and By type end with the items that
  have all but one of the tags and look like they should have that one too, each with ✓ and ✕.
  An answered one stays where it is until the view is next loaded: one you tag with its tag
  drawn solid, one you turn down with it struck through.
  The 📁 panel on a space shows them as well, to put on the space, but without ✓ and ✕.
  - Only tags already in use are guessed, and only from items of the same type (a link to a
    page about an author isn't a book). Tags most items of a type have (`book`) aren't guessed.
  - Nothing is tagged until you say so, and nothing is asked of the chat model: guesses come
    from the vectors already in the index.

## Spaces

Spaces are infinite canvases of cards, one shown at a time. Cards can be any items, folders, or
other spaces, and arrows connect them. A dial on the right edge moves between spaces, blending
from one into the next. For a short introduction, see [SPACES.md](SPACES.md).

- **Each space is an item**, described by a [`.space` file](FILE-FORMATS.md#space-files): its
  name, tags, cover, and description.
- **Its address** is its slug: `/?space=shortwave-design`. The Spaces button opens the space last
  viewed.
- **In the Library**, spaces are listed like any item ("space" in the type filters), and clicking
  one opens it.
- **On other spaces:** the 📁 panel puts a space on another space as a card (not on itself), and
  double-clicking that card blends over to it.
- **The details panel** shows the description. Renaming there renames the space (not its file).
  Tags from the front matter are outlined and only change in the file. "Edit description…" opens
  the space's item page, with its file's editor, tags, spaces, and "Remove from library" (which
  hides the space, restorably, like any item; so does deleting its file). Removing a space goes on
  to another one: the one last viewed, or the first, or, if it was the last space, a new, empty
  "Home". ⌘Z there brings it back.
- **Where new spaces' files go:** in the folder they're made in ("+ Add here → Space…"), beside
  the item when made from an item page's Spaces row, and in `data/managed/spaces/` otherwise.
- **New space…** in the details panel asks for a name and makes a new space with the selected
  cards, in the same places and with the arrows between them, and the selected tags. It opens at
  the same view, so the cards are where they were on screen. With nothing selected, the new space
  is empty.

### Cards

- **The 📁 panel** is the Library's Grid, List, or By type, opened over the space, at your place in
  the Library. Clicking an item puts it on the space as a card, or takes it off. Clicking a
  folder opens it; its "+ Add to space" puts the folder's own card on the space. With the panel open, the header's Grid, List, and By type switch
  the panel's view, and Spaces closes it.
- **Double-click** a card to open it (a folder's card opens the folder). Shift-double-click
  selects it and every card its arrows lead to or come from, in place of the selection.
- **Right-click** a card (Ctrl-click on a Mac) for the browser's link menu: "Open Link in New
  Tab" opens its item page in a new tab. A middle click does the same.
- **Delete** (and ⌘X) take only the selected cards that are shown off the space: a card whose file
  is missing stays.

### Copy and paste between spaces

⌘C copies the selected cards with their layout and the arrows between them, and the selected
tags (⌘X does too, then takes the cards off the space; tags come off in the details panel). ⌘V
puts the cards back where they were and selects them, and adds the tags to the space if it hasn't
got them. ⌘Z undoes the whole paste: it takes off the cards and arrows it added and the tags, and
leaves cards that were already there.

On another space, they keep those places if nothing's there and they're near that space's cards;
otherwise they go near the middle of the view, clear of the cards there. On an empty space they
always go in the middle of the view. If they end up out of view (or, in the hyperbolic view, out
toward the rim), the view moves to them. Cards already on that
space stay where they are, though arrows to them are added. Pasting anywhere else gives the
cards' titles and links as text.

### Spaces on an item page

The spaces an item is on are listed under its tags, each linking to its space.

- **Typing** offers the other spaces; a name that's no space's makes a new one.
- **A card put on a space this way** goes in the free spot nearest the middle of the space's view
  (the one you'd see going there now), on top, and that space becomes the one the Spaces button
  opens.
- **×** takes it off that space, with its arrows there (asking first if it has any).
- Spaces with the same name are told apart by number: "Home (#3)".

## Search and ask

The Search page (`/search`) finds passages two ways at once:

- **By meaning:** passages close in meaning to the question, whatever words they use (see
  [AI-MODELS.md](AI-MODELS.md#the-embedding-model-embed_model)).
- **By exact words:** terms in the question that are `backticked`, "quoted", or shaped like
  identifiers (`queueMail`, `email-replaced`) are looked up word for word. The matching lines
  come back with line numbers and a little context. A backticked extension, like `.ts`, limits
  those to such files.

If a file has changed since it was indexed, its excerpts are marked as possibly off until it's
indexed again.

**Asking** sends the best of both to the chat model ([AI-MODELS.md](AI-MODELS.md#the-chat-model-chat_model)),
and the answer appears as it's written, with citations (PDFs are cited by page). Stop cancels the
answer, and a new question cancels any unfinished one, since Ollama answers one question at a
time. The question box is several lines tall and can be made taller: Enter starts a new line,
and ⌘Enter (Ctrl+Enter) asks.

## Removing items

"Remove from library" takes the item out of the library but keeps it, with its places on
spaces, its arrows, and its folder. Its file stays where it is. (It works by adding an exclude
[index rule](#index-rules) for the file.)

Removing an item that's on spaces, or a folder with anything on spaces in it, asks first: its
cards come off those spaces until it's restored.

The Controls page lists removed items, each saying whether it's on any spaces:

- **Restore** brings it back as it was. Deleting its index rule by hand restores it too.
- **Delete** drops a removed item for good (with its places on spaces), along with its file and
  rule.
- **Forget**, for files in `data/unmanaged/` (which are never deleted), drops the item but keeps
  the rule (with a "Forgotten" comment), so the file stays left out but leaves the list.

## Index rules

Index rules decide what gets indexed. Edit them on the Controls page or edit
`data/index-rules.txt` directly. One rule per line, `include|exclude name|regex <pattern>`:

- **`name`** matches a file or folder name exactly, at any depth (`exclude name node_modules`).
- **`regex`** is a JavaScript regular expression tested against the path (the same in either
  tree); folder paths end with `/` (`exclude regex ^library-app/build/$`).
- **Later lines win**; unmatched paths are included. Excluded folders are never looked inside.
- **Hidden files and folders** (names starting with `.`: `.git/`, `.env`, and the like) are
  always left out, whatever the rules say, so secrets aren't browsable. No rule can include them.
  Neither is the app's own data folder ever indexed.
- **The defaults** leave out `node_modules`, backups (`~` and `.bak`), and LaTeX build leftovers.
- **When the rules change**, newly excluded items are taken out of the index, and newly included
  files are indexed (see [STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md#when-files-change)).

The Controls page can check rules before saving them: errors by line, what would be removed, and
why a given path is included or excluded.

## Controls

The Controls page (`/controls`) has:

- what indexing is doing;
- files waiting for the model server, with Retry all (see
  [STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md#when-indexing-fails));
- the [index rules](#index-rules);
- what was [removed from the library](#removing-items).

## Undo

⌘Z takes back the last change, one level deep, in the tab it was made in, and only on the page
it was made on. Going to another page or space lets go of it, even if you come back (reloading
keeps it). ⌘Z in a text field with text in it undoes the typing instead; in an empty one (a tag
box just after adding a tag), it's the page's undo.

What it undoes:

- **Moving cards.** Moving the same cards again (without leaving the space in between) counts as
  one move, so ⌘Z puts them back where they were before both. Bringing a card to the front by
  clicking it isn't undone.
- **Delete (or ⌘X) of cards and arrows.** The cards come back where they were, with their arrows
  (⌘X's cards stay on the clipboard). Cards whose items have been removed from the library since
  aren't put back or moved back, and the note says how many.
- **Paste (⌘V).** The cards and arrows it added come off, and tags it added to the space come off
  too. Cards that were on the space already stay where they are.
- **The 📁 panel.** Everything it puts on or takes off, from opening it to closing it, is one
  change: ⌘Z (with the panel open or after) takes the space back to the cards it had when the
  panel opened, those taken off coming back where they were, with their arrows. With the panel
  open, ⌘V does nothing.
- **Tags**, on a space (in its details) or an item page. A run of tag changes, with nothing else
  undoable between, is undone together, back to the tags before it.
- **An item page's Spaces row.** A run of changes is undone together: ⌘Z puts the item back on the
  spaces it was on, where it was, with its arrows there, takes it off the others, and removes any
  space the run made, if nothing else has been put on it since.
- **Remove from library**, on an item page, is undone from the page it goes to (it says so): ⌘Z
  there brings the item back with its places on spaces and opens it. If it's been deleted for
  good or its file has gone, it says so instead, and nothing changes.
- **Remove folder** is undone the same way, from the folder above it: ⌘Z brings the folder back
  with everything in it and opens it again. If the folder has been deleted for good or has gone
  from disk, it says so and nothing changes; items whose files have gone stay removed, and it
  names them.

## Extending it

How it's built (storage, indexing, search, and where the code is) is in
[DETAILS-IMPLEMENTATION.md](DETAILS-IMPLEMENTATION.md).
