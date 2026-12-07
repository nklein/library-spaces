# Installing on your own computer

This is the simplest way to run Library-Spaces and the fastest if your computer has a GPU that
Ollama can use (Apple Silicon or NVIDIA). To run it on a server or in containers instead, see
[INSTALL-DOCKER.md](INSTALL-DOCKER.md).

> [!WARNING]
> The library has no login. Anyone who can reach its port can read, change, and delete your
> library. Read [SECURITY.md](SECURITY.md) before letting anyone but you reach it.

## What you need

- [Node.js](https://nodejs.org/) 24 or newer
- [Ollama](https://ollama.com/download), unless both models come from a hosted service (see
  [Models](#models))
- `pdftotext`, for PDFs: it's in poppler (`brew install poppler`, `apt install poppler-utils`)
- ImageMagick 7, for thumbnails of large images: its command is `magick`
  (`brew install imagemagick`; on Linux, ImageMagick 6 has no `magick` command)

## Installing

```sh
git clone <this repository> library-spaces
cd library-spaces
npm install
npm run tool:fetch-models   # fetches the models into Ollama (about 8 GB the first time)
npm run dev
```

Open <http://localhost:5180>. Your library is in `data/`: [BACKUPS.md](BACKUPS.md) says what's in
it and how to keep a copy.

Settings go in a `.env` file in the same folder. [ENVIRONMENT.md](ENVIRONMENT.md) lists them all.

## Models

The library uses two models: one for **embeddings** (search) and one for **chat** (answers and
image descriptions). By default both run in the Ollama on your computer:

- `embeddinggemma` for embeddings;
- `gemma4-12b-128k` for chat.

`npm run tool:fetch-models` fetches them into Ollama (see [TOOLS.md](TOOLS.md#fetch-models)).

To use other models, an Ollama on another machine, Ollama's cloud models, or a hosted service
with an OpenAI-compatible API (OpenRouter, Together, a hosted vLLM, …), see
[AI-MODELS.md](AI-MODELS.md). Choose the embedding model before you add much: changing it later
means embedding everything again (see
[Changing the embedding model](AI-MODELS.md#changing-the-embedding-model)).

## The production build

The dev server is for this computer only. To reach the library from other machines, read
[SECURITY.md](SECURITY.md) and then run the production build:

```sh
npm run build
npm start
```

Set these in `.env` first:

- **`ORIGIN`**: the address you'll browse to, such as `http://laptop.example.ts.net:3000`. Form
  posts from any other address are refused as cross-site.
- **`PORT`**: the port, if not 3000.

The production build listens on every network interface, so anyone on the same network can
reach it. To keep it to this computer, set `HOST=127.0.0.1` and
`ORIGIN=http://localhost:3000`.

## Updating

```sh
git pull
npm install
npm run dev   # restart the dev server
```

For the production build, run `npm run build` again and restart it.

Data migrations run by themselves at startup (see
[STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md)).
