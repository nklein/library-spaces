import { checkEmbedModel, db, ensureVectorTable, hasVectorTable } from './db';
import { cancellableChatClient, embed } from './ollama';
import { config } from './config';
import { readItemFile } from './ingest';
import type { AskEvent, SearchHit } from '#lib/types.ts';

export async function search(query: string, k = 8): Promise<SearchHit[]> {
	if (!hasVectorTable()) return [];
	checkEmbedModel();
	// EmbeddingGemma's query prompt format.
	const [vec] = await embed([`task: search result | query: ${query}`]);
	ensureVectorTable(vec.length); // validates the dimension too
	const rows = db
		.prepare(
			`SELECT c.item_id, i.kind, i.title, c.text, v.distance, c.start, c.end, i.file_path, i.sha256
			 FROM (SELECT chunk_id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ?) v
			 JOIN chunks c ON c.id = v.chunk_id
			 JOIN items i ON i.id = c.item_id
			 ORDER BY v.distance`
		)
		.all(Buffer.from(new Float32Array(vec).buffer), k) as (SearchHit & {
		start: number | null;
		end: number | null;
		file_path: string | null;
		sha256: string | null;
	})[];

	// Chunks of text files are ranges of the file: read them from the files themselves.
	const files = new Map<string, ReturnType<typeof readItemFile>>();
	return Promise.all(
		rows.map(async ({ start, end, file_path, sha256, ...hit }): Promise<SearchHit> => {
			if (start === null || end === null || !file_path) return hit;
			if (!files.has(file_path)) files.set(file_path, readItemFile(file_path, sha256));
			const file = await files.get(file_path)!;
			if (!file) return { ...hit, text: '', note: 'The file is missing.' };
			const text = file.text.slice(start, end);
			return file.current ? { ...hit, text } : { ...hit, text, note: 'The file changed since it was indexed; this excerpt may be off.' };
		})
	);
}

/** How many best-matching chunks (~1200 chars each, ~3k tokens total) to send with a question. */
const ANSWER_CHUNKS = 8;

const SYSTEM_PROMPT =
	'Answer using only the numbered sources, which are excerpts from documents. ' +
	'Cite sources like [1]. If the sources do not contain the answer, say so.';

const NS_PER_SECOND = 1e9;

/**
 * Retrieval-augmented answer from the best-matching excerpts, streamed as events: sources first,
 * then answer tokens as they are generated, then token counts and timings.
 * Aborting `signal` stops generation in Ollama too.
 */
export async function* streamAnswer(question: string, signal: AbortSignal): AsyncGenerator<AskEvent> {
	const sources = await search(question, ANSWER_CHUNKS);
	yield { type: 'sources', sources };
	if (!sources.length) {
		yield { type: 'token', text: 'Nothing in the library yet.' };
		yield { type: 'done' };
		return;
	}

	if (signal.aborted) return; // superseded while searching: don't queue work in Ollama

	const context = sources
		.map((s, i) => `[${i + 1}] (${s.kind}) ${s.title}\n${s.text}`)
		.join('\n\n---\n\n');
	const stream = await cancellableChatClient(signal).chat({
		model: config.chatModel,
		stream: true,
		think: false, // gemma4 is a thinking model; skip reasoning for faster replies
		messages: [
			{ role: 'system', content: SYSTEM_PROMPT },
			{ role: 'user', content: `Sources:\n\n${context}\n\nQuestion: ${question}` }
		]
	});
	const stop = () => stream.abort();
	signal.addEventListener('abort', stop, { once: true });
	try {
		for await (const part of stream) {
			if (part.message.content) yield { type: 'token', text: part.message.content };
			if (part.done)
				yield {
					type: 'done',
					promptTokens: part.prompt_eval_count,
					answerTokens: part.eval_count,
					readSeconds: part.prompt_eval_duration / NS_PER_SECOND,
					writeSeconds: part.eval_duration / NS_PER_SECOND
				};
		}
	} finally {
		signal.removeEventListener('abort', stop);
		stream.abort(); // no-op if finished; stops Ollama if the consumer bailed out early
	}
}
