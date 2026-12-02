import { Ollama } from 'ollama';
import { Agent, fetch as undiciFetch } from 'undici';
import { config } from './config';

/**
 * Node's built-in fetch aborts if response headers take over 5 minutes. A cold model load plus a
 * long prompt or a non-streamed image description can exceed that on a laptop, so disable the
 * header/body timeouts for Ollama calls.
 */
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

function makeClient(host: string, apiKey: string, cancel?: AbortSignal) {
	return new Ollama({
		host,
		headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
		fetch: ((input: string | URL, init?: { signal?: AbortSignal | null }) => {
			const signals = [init?.signal, cancel].filter((s): s is AbortSignal => !!s);
			const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
			return undiciFetch(input, { ...init, signal, dispatcher });
		}) as unknown as typeof fetch
	});
}

const embedClient = makeClient(config.embedHost, config.embedApiKey);
const chatClient = makeClient(config.chatHost, config.chatApiKey);

/**
 * A chat client whose requests are cancelled when `signal` aborts, even before Ollama responds.
 * A streamed chat only returns its iterator once Ollama sends headers, which happens after it has
 * read the whole prompt, so the iterator's own abort() can't stop the prompt-reading phase.
 */
export function cancellableChatClient(signal: AbortSignal) {
	return makeClient(config.chatHost, config.chatApiKey, signal);
}

/** Batch-embed texts. Vectors come back unit-length, so cosine distance is appropriate. */
export async function embed(input: string[]): Promise<number[][]> {
	const res = await embedClient.embed({ model: config.embedModel, input });
	return res.embeddings;
}

/** Ask the chat model (vision-capable) to describe an image so it can be indexed as text. */
export async function describeImage(bytes: Uint8Array): Promise<string> {
	const res = await chatClient.chat({
		model: config.chatModel,
		think: false, // gemma4 is a thinking model; skip reasoning for faster replies
		// A description can fall into a repetition loop and run on until the context is full
		// (hours with a 128k context). Cap its length so a loop ends in about a minute.
		options: { num_predict: 1024, repeat_penalty: 1.1 },
		messages: [
			{
				role: 'user',
				content:
					'Describe this image for a search index. Include any visible text verbatim, ' +
					'the subject, and notable details. Plain text, no preamble.',
				images: [bytes]
			}
		]
	});
	return res.message.content.trim();
}
