# Your data, and backing it up

Everything the library has is in one folder: `data/` on your own computer (or wherever
`DATA_DIR` says, see [ENVIRONMENT.md](ENVIRONMENT.md)) or the `data` volume in Docker.

## What's in the data folder

| | |
| --- | --- |
| `library.db` | the database: the search index, spaces' cards and arrows, tags added in the app, and removed items |
| `managed/` | the library's own files: uploads, notes, links (`.link` files), spaces (`.space` files), and anything you put there |
| `unmanaged/` | symlinks to folders elsewhere (other repositories); the library never writes there. In Docker it stays empty, since links would point outside the container |
| `index-rules.txt` | rules about what does and does not get indexed (edited on the Controls page; see [DETAILS.md](DETAILS.md#index-rules)) |
| `failures/` | notes about files that couldn't be indexed; safe to delete |
| `thumbs/` | thumbnails of large images; safe to delete |

You can add, edit, move, and delete files in `managed/` directly: the library notices within a
second or two, and an item whose file moved keeps its places on spaces (see
[STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md)).

What's only in `library.db`, and so lost without it: spaces' cards, arrows, and views; tags added
in the app (tags in front matter are in the files); and removed items, with their places. It also
holds the search index, with the text of fetched link pages, image descriptions, and PDF text,
but all of that can be made again by indexing everything again.

Files reached through `unmanaged/` are only links: back up the folders they point to in their
own right.

## On your own computer

Copy the whole data folder, with the app stopped, so the database is copied in a consistent
state: stop the dev server (or `npm start`), copy `data/`, and start it again.

If you can't stop it, `sqlite3 data/library.db ".backup /some/where/library.db"` makes a
consistent copy of the database while it runs; copy the rest of the folder beside it.

## In Docker

ssh runs inside the app's container and stops with it, so copy the volume instead:

```sh
docker compose stop app
docker run --rm -v library-spaces_data:/data -v "$PWD":/backup alpine \
  tar czf /backup/library-data.tgz -C /data .
docker compose start app
```

The volume named `library-spaces_data` above is named after the folder `compose.yaml`
is in. Use `docker volume ls`, and look for it there.

## Restoring

With the app stopped, put the folder (or the volume's contents) back where it was and start it.
The library remembers which embedding model it was indexed with; start it with the same
`EMBED_MODEL` (see [AI-MODELS.md](AI-MODELS.md#changing-the-embedding-model)).
