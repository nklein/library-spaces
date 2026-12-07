# AI models

The library uses two models. Each can run in Ollama (on your own computer, on another machine,
or in Ollama's cloud) or come from any service with an OpenAI-compatible API. The settings named
here are all in [ENVIRONMENT.md](ENVIRONMENT.md#models).

## What each model does

### The embedding model (`EMBED_MODEL`)

The embedding model lets search find passages close in meaning to a question, even when they
use other words. What's indexed for each kind of file is in
[SEARCHING.md](SEARCHING.md#whats-indexed).

The default, `embeddinggemma`, is small enough to run on a CPU.

### The chat model (`CHAT_MODEL`)

- **Answers:** asking a question on the Search page sends the best-matching passages to the chat
  model, which answers from them, citing them.
- **Image descriptions:** every image, SVGs included, is sent to the chat model to describe,
  including any text it shows. The generated description is indexed, so images can be found by
  search.

**The chat model must accept images**. With one that doesn't, images show up in the library
without any text.

The default, `gemma4-12b-128k`, is made from [`../Modelfile`](../Modelfile).

On a laptop's GPU it takes most of a minute to read the sources for a question before the answer
starts. On a CPU only, it takes many minutes. A cloud or hosted model is much faster.

## Fetching models into Ollama

`npm run tool:fetch-models` fetches `EMBED_MODEL` and `CHAT_MODEL` into the Ollama at
`OLLAMA_HOST` and makes `gemma4-12b-128k` from `Modelfile`.
`npm run tool:fetch-models -- --update` fetches them again.

This step will skip updating models that aren't using Ollama locally or
through Ollama protocols. See [TOOLS.md](TOOLS.md#fetch-models).

In Docker, the `ollama-models` service runs the same tool (see
[INSTALL-DOCKER.md](INSTALL-DOCKER.md#models)).

## Ollama on another machine

Point `OLLAMA_HOST` at it:

```sh
OLLAMA_HOST=http://gpu-box.local:11434
```

If it's behind a proxy that wants a bearer token, set `OLLAMA_API_KEY` too. Each model can also
have its own server, with `EMBED_BASE_URL` or `CHAT_BASE_URL` (and `EMBED_API_KEY` or
`CHAT_API_KEY`): say, embeddings from the Ollama on your laptop and chat from a bigger machine.

## Ollama's cloud models

Ollama runs some larger models on its own servers. Sign in once with `ollama signin`, then name
a cloud model, and your local Ollama passes requests on to it:

```sh
CHAT_MODEL=gemma4:cloud
```

Or reach ollama.com directly, without a local Ollama, with an API key from your ollama.com
account:

```sh
CHAT_BASE_URL=https://ollama.com
CHAT_API_KEY=...
CHAT_MODEL=gemma4:cloud
```

## Hosted and licensed models (OpenAI-compatible services)

Set a model's API to `openai` to reach it through the OpenAI-compatible API that most services
offer (OpenRouter, Together, Groq, a hosted vLLM, a paid model from a commercial provider, and
many others). The base URL includes the version path. For example, chat from a hosted service
and embeddings from the local Ollama:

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

- **Your text goes to the models.** Every passage of every indexed file goes to the embedding
  service; every image and the sources for every question go to the chat service. See
  [SECURITY.md](SECURITY.md#models-on-other-servers).
- **Thinking models:** with `CHAT_API=openai`, the library asks models like gemma4 to answer
  without reasoning first (`CHAT_REASONING_EFFORT`). If a service rejects that, set
  `CHAT_REASONING_EFFORT=` (empty).
- **If the service fails** (key refused, out of credit, unreachable), files still show up in the
  library, without their text, and the Controls page counts them, with one button to retry them
  all once it's fixed (see [STARTUP-AND-MONITORING.md](STARTUP-AND-MONITORING.md#when-indexing-fails)).

## Changing the embedding model

TO BE WRITTEN SOON
