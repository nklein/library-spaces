import { error } from '@sveltejs/kit';
import { scopeFromQuery } from '#lib/browse.ts';
import { streamAnswer } from '#lib/server/search.ts';
import type { AskEvent } from '#lib/types.ts';
import type { RequestHandler } from './$types';

/**
 * The question currently being answered. Ollama works through requests one at a time, so an
 * unfinished question would make every newer one wait behind it; a new question cancels it.
 */
let current: AbortController | null = null;
const SUPERSEDED = 'superseded';

/**
 * Streams an answer as newline-delimited JSON AskEvents. Closing the connection stops generation.
 * The address can limit it as the search page's does (`?dir=…&tag=…&kind=…`).
 */
export const POST: RequestHandler = async ({ request, url }) => {
	const scope = scopeFromQuery(url.searchParams);
	const { question } = (await request.json().catch(() => ({}))) as { question?: unknown };
	if (typeof question !== 'string' || !question.trim()) error(400, 'Ask a question.');

	current?.abort(SUPERSEDED);
	const abort = new AbortController();
	current = abort;

	const encoder = new TextEncoder();
	let closed = false;
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (e: AskEvent) => {
				if (!closed) controller.enqueue(encoder.encode(JSON.stringify(e) + '\n'));
			};
			try {
				for await (const event of streamAnswer(question.trim(), abort.signal, scope)) {
					if (abort.signal.aborted) break;
					send(event);
				}
			} catch (e) {
				if (!abort.signal.aborted) send({ type: 'error', message: e instanceof Error ? e.message : String(e) });
			} finally {
				if (current === abort) current = null;
				if (abort.signal.reason === SUPERSEDED)
					send({ type: 'error', message: 'Stopped because a newer question was asked.' });
				if (!closed) {
					closed = true;
					controller.close();
				}
			}
		},
		cancel() {
			closed = true;
			abort.abort(); // client disconnected or pressed Stop
		}
	});

	return new Response(body, {
		headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' }
	});
};
