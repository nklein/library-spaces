# Installing with Docker

Run Library-Spaces on a server or anywhere that runs containers. Your library lives in a Docker
volume, and you get files in and out with rsync or sftp over ssh. To run it directly on your
own computer instead, see [INSTALL-LOCAL.md](INSTALL-LOCAL.md).

> [!WARNING]
> The library has no login. Anyone who can reach its port can read, change, and delete your
> library. Don't expose it to the internet as it is: see [SECURITY.md](SECURITY.md).

## Starting it

You need Docker with Compose (Docker Desktop or Docker Engine with the compose plugin). From a
copy of this repository:

1. Make a `.env` file with your settings ([ENVIRONMENT.md](ENVIRONMENT.md) lists them). At the
   least, set `ORIGIN` to the address you'll browse to, if it isn't `http://localhost:3000`.
2. Start it, in one of these ways:

   ```sh
   docker compose --profile ollama up -d   # with Ollama in a container too
   docker compose up -d                    # models elsewhere (OLLAMA_HOST or a hosted service)
   ```

3. Open <http://localhost:3000> or your `ORIGIN`.

With the `ollama` profile, the first start also fetches the models into the Ollama container
(about 8 GB); `docker compose logs -f ollama-models` shows how it's going. Search and answers
work once it has finished.

| Service | Starts with | What it does |
| --- | --- | --- |
| `app` | always | the library, on port 3000 (`PORT`); with ssh on port 2222 (`SSH_PORT`) if `AUTHORIZED_KEYS` is set |
| `ollama` | `--profile ollama` | Ollama, keeping its models in the `ollama` volume |
| `ollama-models` | `--profile ollama` | fetches the models that are missing ([fetch-models](TOOLS.md#fetch-models)), then exits |

To use the profile without typing it each time, put `COMPOSE_PROFILES=ollama` in `.env`.

A `.env` for Ollama in a container, with ssh access:

```sh
ORIGIN=https://library.example.net
AUTHORIZED_KEYS="ssh-ed25519 AAAA... you@laptop
ssh-ed25519 AAAA... you@desktop"
COMPOSE_PROFILES=ollama
```

## Models

Which models are used and how to use other ones (Ollama elsewhere, Ollama's cloud models, or a
hosted service with an OpenAI-compatible API) are in [AI-MODELS.md](AI-MODELS.md). Two things are
particular to Docker:

### Ollama in the container and GPUs

Ollama in a container uses only the CPU unless it is given a GPU, and on the CPU, answers and
image descriptions are slow (minutes rather than seconds). Embeddings are light enough for a
CPU.

- **Linux with an NVIDIA GPU**: install the NVIDIA Container Toolkit, then uncomment the
  `deploy:` section under `ollama` in `compose.yaml`.
- **macOS**: containers can't use the GPU. Run Ollama on the Mac itself instead and point the
  container at it with `OLLAMA_HOST=http://host.docker.internal:11434` (and no `ollama`
  profile). Fetch the models with `npm run tool:fetch-models` on the Mac or as below.

### Your own Ollama

Set `OLLAMA_HOST` in `.env` to its address, start without the `ollama` profile, and fetch the
models into it once:

```sh
docker compose run --rm --no-deps ollama-models
```

(`--no-deps` keeps Compose from starting the bundled Ollama as well.) If your Ollama is behind a
proxy that wants a bearer token, set `OLLAMA_API_KEY` too.

## Getting files in and out

The library is in the `data` volume, mounted at `/data` in the container. What's in it is
described in [BACKUPS.md](BACKUPS.md#whats-in-the-data-folder). `data/unmanaged` stays empty in
Docker, since symlinks there would point outside the container.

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
anything in `/data` but not the app in `/app`. The [tools](TOOLS.md) are there, for example the
StoryGraph import:

```sh
ssh -p 2222 library@server node /app/tools/storygraph.mjs /data/managed/books/storygraph /data/export.csv
```

> [!TIP]
> Put files you only want to hand to a tool, like the CSV here, in `/data` rather than
> `/data/managed`. Everything in `/data/managed` is added to the library and indexed.

## Backups

See [BACKUPS.md](BACKUPS.md#in-docker).

## Updating

```sh
git pull
docker compose up -d --build
```

Data migrations run by themselves at startup (see
[STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md)).
