# Installing Library-Spaces

There are two ways to run it:

- **On your own computer**, with Node and Ollama installed. This is the simplest way, and the
  fastest if your computer has a GPU that Ollama can use (Apple Silicon, or NVIDIA).
- **In Docker**, on a server or anywhere that runs containers. Your library lives in a Docker
  volume, and you get files in and out with rsync or sftp over ssh.

Either way, the library needs two models: one for **embeddings** (search) and one for **chat**
(answers and image descriptions). Both can run in Ollama, on the same machine or another one, or
come from a hosted service with an OpenAI-compatible API. See [Choosing where the models
run](#choosing-where-the-models-run).

> [!WARNING]
> The library has no login. Anyone who can reach its port can read, change and delete your
> library. It also renders Markdown from your files as trusted HTML, and fetches any URL it is
> given. Don't expose it to the internet as it is: see [Keeping it private](#keeping-it-private).

## On your own computer

You need:

- [Node.js](https://nodejs.org/) 24 or newer
- [Ollama](https://ollama.com/download), unless both models come from a hosted service
- `pdftotext`, for PDFs: in poppler (`brew install poppler`, `apt install poppler-utils`)
- ImageMagick 7, for the thumbnails of large images: its command is `magick`
  (`brew install imagemagick`; on Linux, ImageMagick 6 has no `magick` command)

Then:

```sh
git clone <this repository> library-spaces
cd library-spaces
npm install
node tools/fetch-models.mjs   # fetches the models into Ollama (about 8 GB the first time)
npm run dev
```

Open <http://localhost:5180>. Your library is in `data/` (see [Your data](#your-data)).

`tools/fetch-models.mjs` fetches `EMBED_MODEL` and `CHAT_MODEL` into the Ollama at
`OLLAMA_HOST` (by default `embeddinggemma`, and `gemma4:12b` with a 128k context, made as
`Modelfile` says and named `gemma4-12b-128k`). It skips models already there, and models that
come from an OpenAI-compatible service. Settings go in a `.env` file in the same folder; the
variables are listed under Configuration in [README.md](README.md#configuration).

To run the production build instead of the dev server:

```sh
npm run build
ORIGIN=http://localhost:3000 node build
```

`ORIGIN` must be the address you browse to, or form posts are refused as cross-site. `PORT` sets
the port (3000 by default).

## In Docker

You need Docker with Compose (Docker Desktop, or Docker Engine with the compose plugin). From a
copy of this repository:

1. Make a `.env` file with your settings (see below). At the least, set `ORIGIN` to the address
   you'll browse to, if it isn't `http://localhost:3000`.
2. Start it, in one of these ways:

   ```sh
   docker compose --profile ollama up -d   # with Ollama in a container too
   docker compose up -d                    # models elsewhere (OLLAMA_HOST, or a hosted service)
   ```

3. Open <http://localhost:3000>, or your `ORIGIN`.

With the `ollama` profile, the first start also fetches the models into the Ollama container
(about 8 GB); `docker compose logs -f ollama-models` shows how it's going. Search and answers
work once it has finished.

| Service | Starts with | What it does |
| --- | --- | --- |
| `app` | always | the library, on port 3000 (`PORT`); with ssh on port 2222 (`SSH_PORT`) if `AUTHORIZED_KEYS` is set |
| `ollama` | `--profile ollama` | Ollama, keeping its models in the `ollama` volume |
| `ollama-models` | `--profile ollama` | fetches the models that are missing, then exits |

To use the profile without typing it each time, put `COMPOSE_PROFILES=ollama` in `.env`.

A `.env` for Ollama in a container, with ssh access:

```sh
ORIGIN=https://library.example.net
AUTHORIZED_KEYS="ssh-ed25519 AAAA... you@laptop
ssh-ed25519 AAAA... you@desktop"
COMPOSE_PROFILES=ollama
```

### Ollama in the container and GPUs

Ollama in a container uses only the CPU unless it is given a GPU, and on the CPU, answers and
image descriptions are slow (minutes rather than seconds). Embeddings are light enough for a
CPU.

- **Linux with an NVIDIA GPU**: install the NVIDIA Container Toolkit, then uncomment the
  `deploy:` section under `ollama` in `compose.yaml`.
- **macOS**: containers can't use the GPU. Run Ollama on the Mac itself instead, and point the
  container at it with `OLLAMA_HOST=http://host.docker.internal:11434` (and no `ollama`
  profile). Fetch the models with `node tools/fetch-models.mjs` on the Mac, or as below.

### Your own Ollama

Set `OLLAMA_HOST` in `.env` to its address, start without the `ollama` profile, and fetch the
models into it once:

```sh
docker compose run --rm --no-deps ollama-models
```

(`--no-deps` keeps Compose from starting the bundled Ollama as well.) If your Ollama is behind a
proxy that wants a bearer token, set `OLLAMA_API_KEY` too.

## Choosing where the models run

Each of the two models can be reached through Ollama's API (the default) or an
OpenAI-compatible one (OpenRouter, Together, a hosted vLLM, and many others). For example, chat
from a hosted service and embeddings from a small local Ollama:

```sh
CHAT_API=openai
CHAT_BASE_URL=https://openrouter.ai/api/v1
CHAT_API_KEY=sk-...
CHAT_MODEL=google/gemma-3-27b-it   # any model that accepts images
```

Or both from a hosted service, with no Ollama at all:

```sh
EMBED_API=openai
EMBED_BASE_URL=https://api.example.com/v1
EMBED_API_KEY=...
EMBED_MODEL=...
CHAT_API=openai
CHAT_BASE_URL=https://api.example.com/v1
CHAT_API_KEY=...
CHAT_MODEL=...
```

Things to know:

- **The chat model must accept images**, or images and SVGs can't be described (they'd show up
  in the library without their text).
- **The embedding model is fixed when the library is first indexed.** Changing `EMBED_MODEL`
  later, or moving to the same model on another service under another name, is refused until
  you re-index everything by deleting `data/library.db`, and that file holds your spaces, tags and
  removed items too. Choose the embedding model before you add much.
- **Thinking models**: with `CHAT_API=openai`, the library sends `reasoning_effort: none` so that
  models like gemma4 answer without reasoning first. If a service rejects that, set
  `CHAT_REASONING_EFFORT=` (empty).
- **If the service fails** (key refused, out of credit, unreachable), files still show up in the
  library, without their text, and the Controls page counts them, with one button to retry them
  all once it's fixed.

The full list of settings is under Configuration in [README.md](README.md#configuration).

## Your data

Everything is in one folder, `data/` on your computer or the `data` volume in Docker:

| | |
| --- | --- |
| `library.db` | the database: index, spaces, tags, removed items |
| `managed/` | the library's own files: uploads, notes, links (`.link` files), and anything you put there |
| `unmanaged/` | symlinks to folders elsewhere (other repositories); the library never writes there. In Docker it stays empty, since links would point outside the container |
| `index-rules.txt` | what gets indexed (edited on the Controls page) |
| `failures/`, `thumbs/` | notes about files that couldn't be indexed, and image thumbnails; both safe to delete |

You can add, edit, move and delete files in `managed/` directly: the library notices within a
second or two, and an item whose file moved keeps its places on spaces.

### Getting files in and out of the container

Set `AUTHORIZED_KEYS` in `.env` to your ssh public key (several: one per line, inside double
quotes, as in the example above) and restart. The container then runs sshd on port 2222
(`SSH_PORT`), for the user `library`:

```sh
rsync -av -e 'ssh -p 2222' ~/Documents/papers/ library@server:/data/managed/papers/   # copy files in
rsync -av -e 'ssh -p 2222' library@server:/data/managed/ ~/library-copy/              # copy them out
sftp -P 2222 library@server
ssh -p 2222 library@server
```

(A `Host` entry in `~/.ssh/config` with `Port 2222` saves typing the port.)

Without `AUTHORIZED_KEYS`, there's no ssh, and the log says so. The user `library` can change
anything in `/data` but not the app in `/app`. The tools are there, for example the StoryGraph
import:

```sh
ssh -p 2222 library@server node /app/tools/storygraph.mjs /data/export.csv /data/managed/books
```

(Put the CSV in `/data` rather than `/data/managed`, so it isn't indexed.)

### Backups

Copy the whole data folder, with the app stopped so the database is copied in a consistent
state. On your own computer, stop the dev server and copy `data/`. In Docker, ssh runs inside the
app's container and stops with it, so copy the volume instead:

```sh
docker compose stop app
docker run --rm -v library-spaces_data:/data -v "$PWD":/backup alpine \
  tar czf /backup/library-data.tgz -C /data .
docker compose start app
```

The volume is named after the folder `compose.yaml` is in (`docker volume ls` lists it).

## Keeping it private

The library is meant for one person, or a few who trust each other. Before running it anywhere
but your own computer, put something in front of it that decides who gets in:

- **A private network**: Tailscale or WireGuard, with the port reachable only there. The
  simplest choice. For the dev server, add the machine's name to
  `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` in `.env`.
- **A reverse proxy with a login**: Caddy, nginx or Traefik with basic auth or single sign-on in
  front of port 3000, serving HTTPS. Set `ORIGIN` to the proxy's address.

Keep port 2222 (ssh) limited the same way, or leave `AUTHORIZED_KEYS` unset when you don't need
it.

## Updating

```sh
git pull
npm install && npm run dev        # on your own computer (restart the dev server)
docker compose up -d --build      # in Docker
```

Data migrations run by themselves at startup.
