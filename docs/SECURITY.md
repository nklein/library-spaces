# Security

Library-Spaces is meant for one person or a few who trust each other, on their own computer or
private network. It has no security of its own. Everything below follows from that, and none of
it is a bug to report.

## No login

There are no accounts and no passwords. Anyone who can reach its port can read everything in the
library and change and delete it: edit and delete files in `data/managed`, remove items, change
the index rules, and rearrange spaces.

So don't expose it to the internet as it is. Before running it anywhere but your own computer,
put something in front of it that decides who gets in:

- **A private network**: Tailscale or WireGuard, with the port reachable only there. The simplest
  choice. Run the production build for this (see
  [INSTALL-LOCAL.md](INSTALL-LOCAL.md#the-production-build)).
- **A reverse proxy with a login**: Caddy, nginx, or Traefik with basic auth or single sign-on
  in front of port 3000, serving HTTPS. Set `ORIGIN` to the proxy's address (see
  [ENVIRONMENT.md](ENVIRONMENT.md#for-the-server)).

The production build listens on every network interface unless `HOST` says otherwise, so on a
shared network (an office, a café) anyone there can reach it. On a laptop, set `HOST=127.0.0.1`
unless you mean to reach it from elsewhere.

The only check it makes is that form posts come from `ORIGIN`. That stops other websites from
posting forms to it from your browser, but nothing else.

## Your files are trusted

The library assumes that everything in it is yours and that you'd be happy to run it.

- **Markdown is shown as trusted HTML.** HTML in the body of a Markdown file or in a `.space`
  file's description is shown as it is, scripts included (front matter is shown as plain text).
  A Markdown file from somewhere else can run JavaScript in the app's pages, where it can do
  anything you can do.
- **Other files** (images, SVGs, text, and so on) are served in a way that keeps their scripts
  from running in the app's pages.
- **Linked pages** are shown in a sandboxed frame: a page from another site runs as itself and
  can't reach the app.

Only add Markdown you trust, as you would only put trusted pages on your own website.

## It reads what the server can read

The server can read and serve any file it can reach, with its own permissions:

- **`data/unmanaged`** holds symlinks to folders anywhere. Every file under them that the index
  rules let in is indexed and shown to anyone who can reach the library. Hidden files and folders
  (`.env`, `.git/`, `.ssh/`, and the like) are always left out, whatever the
  [index rules](DETAILS.md#index-rules) say, but check what a linked folder holds before linking
  it: secrets in ordinary files (`config.php`, say) aren't.
- **`data/managed`** is written to and deleted from by the app: uploads, notes, links, edits on
  item pages, and Delete on the Controls page.
- Run it as a user who can read only what you mean it to. In Docker, it can reach only its own
  volume.

Apart from what you link into `data/unmanaged`, the app serves nothing from outside the library's
folders, and never its own database or the other files in `data/`.

## Links fetch any URL

"+ Add here → Link…" fetches whatever URL it's given, from the server. On a server, that can
reach machines on its own network that you can't, and the page's text is then shown to whoever
asked. Another reason to let only trusted people reach it.

## Models on other servers

With models on another server ([AI-MODELS.md](AI-MODELS.md)), your library's text goes there:
every passage of every indexed file to the embedding service, every image to the chat service,
and, for each question, the passages it's answered from. Use services you'd trust with your
files, or keep both models in Ollama on machines you own.

API keys go in `.env`, which is gitignored. Keep them out of anything you commit or share.

## ssh in Docker

With `AUTHORIZED_KEYS` set, the container runs sshd on port 2222, for the keys given, logging in
as `library`, which can change anything in `/data` (see
[INSTALL-DOCKER.md](INSTALL-DOCKER.md#getting-files-in-and-out)). Keep that port limited, as you
would the app's, or leave `AUTHORIZED_KEYS` unset when you don't need it.
