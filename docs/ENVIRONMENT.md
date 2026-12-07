# Environment variables

Settings are environment variables. Put them in a `.env` file at the top of the repository (it's
gitignored): the app, the tools, and Docker Compose all read it.

Keep keys out of anything you commit or share.

## Models

How the two models are used and examples of these together are in
[AI-MODELS.md](AI-MODELS.md).

| Variable | Default | |
| --- | --- | --- |
| `EMBED_MODEL` | `embeddinggemma` | the embedding model. Recorded in the database; see [Changing the embedding model](AI-MODELS.md#changing-the-embedding-model) |
| `EMBED_MODEL_CHANGE_CONFIRM` | (empty) | confirms a change of `EMBED_MODEL`: the code the library printed when it saw the change (see [Changing the embedding model](AI-MODELS.md#changing-the-embedding-model)) |
| `CHAT_MODEL` | `gemma4-12b-128k:latest` | the model for answers and image descriptions; it must accept images. E.g. `gemma4:cloud` after `ollama signin` for a larger, faster model |
| `OLLAMA_HOST` | `http://localhost:11434` | the Ollama server for any model without a base URL of its own |
| `OLLAMA_API_KEY` | (empty) | bearer key for `OLLAMA_HOST`, e.g. when it is `https://ollama.com` |
| `EMBED_API`, `CHAT_API` | `ollama` | `openai` for an OpenAI-compatible service (OpenRouter, Together, a hosted vLLM, …) |
| `EMBED_BASE_URL`, `CHAT_BASE_URL` | (`OLLAMA_HOST`) | each model's own server. For `openai`, include the version path (`https://openrouter.ai/api/v1`). Left empty with `openai`, it is `OLLAMA_HOST/v1`, Ollama's own OpenAI endpoint |
| `EMBED_API_KEY`, `CHAT_API_KEY` | (`OLLAMA_API_KEY` if no base URL) | bearer key for that server |
| `CHAT_REASONING_EFFORT` | `none` | with `CHAT_API=openai`, sent as `reasoning_effort`, so thinking models answer without reasoning first. Set it empty if a service rejects it |

## For the server

| Variable | Default | |
| --- | --- | --- |
| `DATA_DIR` | `data` | the data folder (see [BACKUPS.md](BACKUPS.md#whats-in-the-data-folder)). `/data` in Docker |
| `ORIGIN` | (`http://localhost:3000` in Docker) | the address you browse to, for the production build (`npm start`) and Docker. Form posts from anywhere else are refused as cross-site |
| `PORT` | `3000` | the production build's port and the port Docker publishes |
| `HOST` | `0.0.0.0` | the network address the production build listens on: every interface by default; `127.0.0.1` for this computer only |

The dev server's port is 5180.

## For Docker

See [INSTALL-DOCKER.md](INSTALL-DOCKER.md).

| Variable | Default | |
| --- | --- | --- |
| `AUTHORIZED_KEYS` | (empty) | ssh public keys, one per line (in double quotes for several). When set, the container runs sshd for the user `library`; when empty, there's no ssh |
| `SSH_PORT` | `2222` | the port Docker publishes for ssh |
| `COMPOSE_PROFILES` | (empty) | `ollama` runs Ollama in a container too, without typing `--profile ollama` |

In Docker, `OLLAMA_HOST` defaults to `http://ollama:11434`, the Ollama container.

## For the tools

| Variable | Default | |
| --- | --- | --- |
| `GOOGLE_BOOKS_KEY` | (empty) | for the StoryGraph importer: Google Books is tried last for covers (see [DETAILS-STORYGRAPH.md](DETAILS-STORYGRAPH.md#covers)) |

`fetch-models` reads the model variables above (see [TOOLS.md](TOOLS.md#fetch-models)).
