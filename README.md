# Library-Spaces

<img src="static/logo.svg" alt="Library-Spaces logo" align="left" hspace="16" vspace="8" width="160">

Library-Spaces organizes, indexes, tags, and connects the information
you already have: notes, Markdown, links, PDFs, LaTeX, code, and
images, in folders of its own or linked in from wherever they live. It
watches the folders, keeps the files where they are, and builds an
index beside them, so you can search them by meaning or by exact
words and ask questions that are answered from your own files, with
citations.

Its heart is **spaces**, something like multi-layered mind maps. On a space, you arrange cards for
anything in the library and draw arrows between them, as in a mind map. But mind-mapping programs
keep each canvas to itself. Here, spaces are connected: a dial moves between them, blending one
into the next; a space can be a card on another space, and double-clicking it takes you there;
and spaces sit in the library's folders beside everything else, tagged and searchable like the
rest of your data. For more about spaces, see [SPACES.md](docs/SPACES.md).

<a href="https://www.youtube.com/watch?v=akXOPeuvsCI"><img src="https://img.youtube.com/vi/akXOPeuvsCI/maxresdefault.jpg" alt="Watch the introduction to Library-Spaces on YouTube" width="800"></a>

[▶ Watch the introduction to Library-Spaces](https://www.youtube.com/watch?v=akXOPeuvsCI) (about 9 minutes, on YouTube)

<a href="static/screenshot-grid-L.jpg"><img src="static/screenshot-grid-S.jpg" alt="The Library's Grid view of a folder: subfolders, code, an image, and a link" width="128" height="100"></a>
<a href="static/screenshot-item-L.jpg"><img src="static/screenshot-item-S.jpg" alt="An item page: a README rendered, with its tags and spaces" width="128" height="100"></a>

Everything is plain files on disk. Move, edit, or delete them however you like, and the
library follows.

Library-Spaces is released into the public domain: see [UNLICENSE.txt](UNLICENSE.txt).

## Quickstart

To run this locally, you need [Node.js](https://nodejs.org/) 24 or newer,
[Ollama](https://ollama.com/download),
`pdftotext` (from poppler), and ImageMagick 7. Then:

```sh
npm install
npm run tool:fetch-models   # about 8 GB the first time
npm run dev
```

Open <http://localhost:5180>.

Details on choosing other models, models on another machine, or on a hosted service are in
[INSTALL-LOCAL.md](docs/INSTALL-LOCAL.md#models).

For more information about installing Library-Spaces on your own computer, see [INSTALL-LOCAL.md](docs/INSTALL-LOCAL.md).
If you would like to run it in Docker, you can find setup instructions in [INSTALL-DOCKER.md](docs/INSTALL-DOCKER.md).

The library has no authentication: read [SECURITY.md](docs/SECURITY.md) before letting anyone else
have access to it.

### More documentation

- [SPACES.md](docs/SPACES.md): getting started with spaces.
- [AI-MODELS.md](docs/AI-MODELS.md): what AI models are used for and how to use other ones.
- [ENVIRONMENT.md](docs/ENVIRONMENT.md): every setting.
- [BACKUPS.md](docs/BACKUPS.md): what's in the data folder and backing it up.
- [SEARCHING.md](docs/SEARCHING.md): what to try when search doesn't find something, and what's
  indexed.
- [FILE-FORMATS.md](docs/FILE-FORMATS.md): the kinds of files, front matter, `.link`, and
  `.space` files.
- [STARTUP-AND-MONITORING.md](docs/STARTUP-AND-MONITORING.md): what happens at startup and when
  files change.
- [TOOLS.md](docs/TOOLS.md): fetching models; importing from StoryGraph and Overleaf.
- [DETAILS.md](docs/DETAILS.md): the library, spaces, tags, search, index rules, and undo, in
  detail.
- [DETAILS-IMPLEMENTATION.md](docs/DETAILS-IMPLEMENTATION.md): how it's built, for changing or
  extending it.

## Support

Library-Spaces isn't officially supported yet. You're welcome to open issues at
<https://github.com/nklein/library-spaces/>.
