import { Ollama } from 'ollama';
import { Agent, fetch as undiciFetch } from 'undici';
import { config, type ModelApi } from './config';

/**
 * The models: embeddings, answers and image descriptions. Each of the two (embedding, chat) is
 * reached through either Ollama's own API or an OpenAI-compatible one (hosted services, or
 * Ollama's own /v1), set by EMBED_API and CHAT_API.
 */

/**
 * Node's built-in fetch aborts if response headers take over 5 minutes. A cold model load plus a
 * long prompt or a non-streamed image description can exceed that on a laptop, so disable the
 * header/body timeouts for model calls.
 */
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

const anySignal = (...all: (AbortSignal | null | undefined)[]) => {
	const signals = all.filter((s): s is AbortSignal => !!s);
	return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
};

function ollamaClient(host: string, apiKey: string, cancel?: AbortSignal) {
	return new Ollama({
		host,
		headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
		fetch: ((input: string | URL, init?: { signal?: AbortSignal | null }) =>
			undiciFetch(input, { ...init, signal: anySignal(init?.signal, cancel), dispatcher })) as unknown as typeof fetch
	});
}

/** POST to an OpenAI-compatible endpoint (`base` includes the /v1 or equivalent). */
async function openai(base: string, apiKey: string, path: string, body: object, signal?: AbortSignal) {
	const res = await undiciFetch(`${base.replace(/\/+$/, '')}${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
		body: JSON.stringify(body),
		signal,
		dispatcher
	});
	if (!res.ok) {
		const detail = (await res.text().catch(() => '')).slice(0, 300);
		throw new Error(`${base}${path}: ${res.status} ${res.statusText}${detail ? `: ${detail}` : ''}`);
	}
	return res;
}

/**
 * A model call that failed: the server unreachable, the key refused, credit or quota used up.
 * Nothing wrong with the file being indexed, so it's worth trying again later (Controls page).
 */
export class ModelError extends Error {}

/** Run a model call, turning any failure into a ModelError (aborts pass through as they are). */
async function modelCall<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (e) {
		if (e instanceof Error && e.name === 'AbortError') throw e;
		const err = e as Error & { cause?: { code?: string; message?: string } };
		const why = err.message === 'fetch failed' && err.cause ? `couldn't reach the model server (${err.cause.code ?? err.cause.message})` : err.message;
		throw new ModelError(why ?? String(e));
	}
}

const { embed: embedCfg, chat: chatCfg } = config;
const is = (api: ModelApi) => (cfg: { api: ModelApi }) => cfg.api === api;
const isOllama = is('ollama');

const embedClient = ollamaClient(embedCfg.baseUrl, embedCfg.apiKey);
const chatClient = ollamaClient(chatCfg.baseUrl, chatCfg.apiKey);

/** Batch-embed texts. Vectors come back unit-length, so cosine distance is appropriate. */
export function embed(input: string[]): Promise<number[][]> {
	return modelCall(() => embedWith(input));
}

async function embedWith(input: string[]): Promise<number[][]> {
	if (isOllama(embedCfg)) return (await embedClient.embed({ model: embedCfg.model, input })).embeddings;
	const res = await openai(embedCfg.baseUrl, embedCfg.apiKey, '/embeddings', { model: embedCfg.model, input });
	const json = (await res.json()) as { data: { index: number; embedding: number[] }[] };
	// Not every service normalizes its vectors; Ollama's do, and the index assumes it.
	return json.data
		.sort((a, b) => a.index - b.index)
		.map(({ embedding: v }) => {
			const norm = Math.hypot(...v) || 1;
			return v.map((x) => x / norm);
		});
}

/**
 * Thinking models (gemma4) reason before answering, which is slow and not needed here. Ollama
 * turns it off with `think`; the OpenAI API with `reasoning_effort`, which some services reject
 * for models that don't reason (CHAT_REASONING_EFFORT= empty leaves it out).
 */
const noThinking = () => (chatCfg.reasoningEffort ? { reasoning_effort: chatCfg.reasoningEffort } : {});

/** The image's type from its first bytes, for a data: URL (Ollama's API doesn't need it). */
function imageType(b: Uint8Array): string {
	if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
	if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
	if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
	return 'image/png';
}

const DESCRIBE_PROMPT =
	'Describe this image for a search index. Include any visible text verbatim, ' +
	'the subject, and notable details. Plain text, no preamble.';

/** Ask the chat model (vision-capable) to describe an image so it can be indexed as text. */
export function describeImage(bytes: Uint8Array): Promise<string> {
	return modelCall(() => describeWith(bytes));
}

async function describeWith(bytes: Uint8Array): Promise<string> {
	// A description can fall into a repetition loop and run on until the context is full
	// (hours with a 128k context). Cap its length so a loop ends in about a minute.
	const MAX_TOKENS = 1024;
	if (isOllama(chatCfg)) {
		const res = await chatClient.chat({
			model: chatCfg.model,
			think: false,
			options: { num_predict: MAX_TOKENS, repeat_penalty: 1.1 },
			messages: [{ role: 'user', content: DESCRIBE_PROMPT, images: [bytes] }]
		});
		return res.message.content.trim();
	}
	const url = `data:${imageType(bytes)};base64,${Buffer.from(bytes).toString('base64')}`;
	const res = await openai(chatCfg.baseUrl, chatCfg.apiKey, '/chat/completions', {
		model: chatCfg.model,
		max_tokens: MAX_TOKENS,
		frequency_penalty: 0.3, // the OpenAI API's nearest thing to repeat_penalty
		...noThinking(),
		messages: [
			{
				role: 'user',
				content: [
					{ type: 'text', text: DESCRIBE_PROMPT },
					{ type: 'image_url', image_url: { url } }
				]
			}
		]
	});
	const json = (await res.json()) as { choices: { message: { content?: string | null } }[] };
	return (json.choices[0]?.message.content ?? '').trim();
}

export type ChatMessage = { role: 'system' | 'user'; content: string };

/** What a streamed answer yields: text as it's written, then counts and timings if known. */
export type ChatPart =
	| { text: string }
	| { done: true; promptTokens?: number; answerTokens?: number; readSeconds?: number; writeSeconds?: number };

const NS_PER_SECOND = 1e9;

/**
 * Stream an answer. Aborting `signal` stops generation on the server too, even while it is still
 * reading the prompt (before any response headers arrive).
 */
export async function* streamChat(messages: ChatMessage[], signal: AbortSignal): AsyncGenerator<ChatPart> {
	if (isOllama(chatCfg)) {
		const stream = await ollamaClient(chatCfg.baseUrl, chatCfg.apiKey, signal).chat({
			model: chatCfg.model,
			stream: true,
			think: false,
			messages
		});
		const stop = () => stream.abort();
		signal.addEventListener('abort', stop, { once: true });
		try {
			for await (const part of stream) {
				if (part.message.content) yield { text: part.message.content };
				if (part.done)
					yield {
						done: true,
						promptTokens: part.prompt_eval_count,
						answerTokens: part.eval_count,
						readSeconds: part.prompt_eval_duration / NS_PER_SECOND,
						writeSeconds: part.eval_duration / NS_PER_SECOND
					};
			}
		} finally {
			signal.removeEventListener('abort', stop);
			stream.abort(); // no-op if finished; stops the model if the consumer bailed out early
		}
		return;
	}

	// OpenAI-compatible: server-sent events, one JSON chunk per `data:` line. The API reports no
	// timings, so reading is measured as the wait for the first text and writing as the rest.
	const started = performance.now();
	let firstText: number | undefined;
	let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
	const res = await openai(
		chatCfg.baseUrl,
		chatCfg.apiKey,
		'/chat/completions',
		{ model: chatCfg.model, stream: true, stream_options: { include_usage: true }, ...noThinking(), messages },
		signal
	);
	const decoder = new TextDecoder();
	let buffer = '';
	for await (const chunk of res.body!) {
		buffer += decoder.decode(chunk as Uint8Array, { stream: true });
		let nl: number;
		while ((nl = buffer.indexOf('\n')) >= 0) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line.startsWith('data:')) continue;
			const data = line.slice(5).trim();
			if (data === '[DONE]') continue;
			const json = JSON.parse(data) as {
				choices?: { delta?: { content?: string | null } }[];
				usage?: typeof usage;
			};
			if (json.usage) usage = json.usage;
			const text = json.choices?.[0]?.delta?.content;
			if (text) {
				firstText ??= performance.now();
				yield { text };
			}
		}
	}
	const ended = performance.now();
	yield {
		done: true,
		promptTokens: usage?.prompt_tokens,
		answerTokens: usage?.completion_tokens,
		readSeconds: ((firstText ?? ended) - started) / 1000,
		writeSeconds: firstText ? (ended - firstText) / 1000 : undefined
	};
}
