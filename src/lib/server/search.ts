import { checkEmbedModel, db, ensureVectorTable, hasVectorTable } from './db';
import { embed, streamChat } from './models';
import { config } from './config';
import { readItemFile } from './ingest';
import type { FileRef } from './paths';
import type { AskEvent, ItemKind, SearchHit, Tree } from '#lib/types.ts';
import { isScoped, type Scope } from '#lib/browse.ts';

/**
 * Hybrid retrieval. Embeddings find passages close in *meaning*, but miss exact names: a question
 * about `email-replaced` ranks passages about that email above the one line that queues it. So
 * terms that look exact (in backticks or quotes, or identifier-shaped like queueMail or
 * email-replaced) are also looked up in the keyword index, and the lines containing them are
 * returned with line numbers. Both kinds go to the model.
 */

/** Chunks close in meaning, when there are no exact matches (~1200 chars each). */
const MEANING_HITS = 8;
/** ...and when there are, so the prompt stays about the same size. */
const MEANING_HITS_WITH_EXACT = 6;
/** Most characters of exact-match lines to include (~1,400 tokens). */
const EXACT_BUDGET = 5000;
/** Lines of context around each matching line. */
const CONTEXT_LINES = 2;
/** Longer lines (minified code, data) are cut. */
const MAX_LINE = 200;
/** Only this many best keyword-matching chunks are looked at for lines. */
const MAX_KEYWORD_CHUNKS = 60;

export interface Terms {
	/** Searched for literally (case-insensitive). */
	words: string[];
	/** File extensions like ".ts": exact matches are limited to those files. */
	exts: string[];
}

const EXT = /^\*?\.[A-Za-z0-9]{1,10}$/;
/** Identifier-shaped: has _ or $, inner - . or /, camelCase, or letters next to digits. */
const IDENTIFIER = /[_$]|\w[-./]\w|[a-z][A-Z]|[A-Za-z]\d|\d[A-Za-z]/;

/** The exact terms in a question: `backticked`, "quoted", and identifier-shaped words. */
export function extractTerms(question: string): Terms {
	const found: string[] = [];
	const rest = question.replace(/`([^`]+)`|"([^"]+)"/g, (_, a: string, b: string) => {
		found.push((a ?? b).trim());
		return ' ';
	});
	for (const raw of rest.match(/[\p{L}\p{N}_$./*-]+/gu) ?? []) {
		const tok = raw.replace(/[.,;:!?]+$/, '');
		if (EXT.test(tok) || IDENTIFIER.test(tok)) found.push(tok);
	}
	const words = new Map<string, string>();
	const exts = new Set<string>();
	for (const f of found) {
		if (EXT.test(f)) exts.add(f.replace(/^\*/, '').toLowerCase());
		else if (f.length >= 3) words.set(f.toLowerCase(), f); // the index can't match shorter terms
	}
	return { words: [...words.values()], exts: [...exts] };
}

/** FTS5 query for one literal term: a quoted phrase, which the trigram tokenizer matches as a substring. */
const ftsPhrase = (term: string) => `"${term.replace(/"/g, '""')}"`;

interface ChunkRow {
	id: number;
	item_id: number;
	kind: ItemKind;
	title: string;
	file_path: string | null;
	tree: Tree | null;
	sha256: string | null;
	text: string;
	start: number | null;
	end: number | null;
	page: number | null;
}

/** Text of items' files, read once per search. Null if the file is gone. */
function fileReader() {
	const cache = new Map<string, ReturnType<typeof readItemFile>>();
	return (ref: FileRef, sha: string | null) => {
		const key = `${ref.tree}/${ref.file_path}`;
		if (!cache.has(key)) cache.set(key, readItemFile(ref, sha));
		return cache.get(key)!;
	};
}

/** Offsets where each line starts, for turning a character offset into a line number. */
function lineStarts(text: string): number[] {
	const starts = [0];
	for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
	return starts;
}
function lineAt(starts: number[], offset: number): number {
	let lo = 0;
	let hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (starts[mid] <= offset) lo = mid;
		else hi = mid - 1;
	}
	return lo; // 0-based
}

/**
 * The ids of the chunks within a scope, as SQL with its parameters; null for the whole library.
 * Both kinds of retrieval take it as `chunk id IN (…)`: sqlite-vec then finds the nearest chunks
 * among those (not the nearest overall, filtered, which a narrow scope would leave nearly empty).
 */
function scopeSql(scope: Scope | undefined): { sql: string; params: unknown[] } | null {
	if (!scope || !isScoped(scope)) return null;
	const where: string[] = [];
	const params: unknown[] = [];
	if (scope.dir) {
		// In the folder or below it, in either tree (they're shown merged).
		const like = scope.dir.replace(/[\\%_]/g, (c) => `\\${c}`) + '/%';
		where.push(`(i.file_path LIKE ? ESCAPE '\\' OR i.folder = ? OR i.folder LIKE ? ESCAPE '\\')`);
		params.push(like, scope.dir, like);
	}
	if (scope.kind) {
		where.push(`i.kind = ?`);
		params.push(scope.kind);
	}
	for (const tag of scope.tags) {
		where.push(`EXISTS (SELECT 1 FROM item_tags t WHERE t.item_id = i.id AND t.tag = ? COLLATE NOCASE)`);
		params.push(tag);
	}
	return { sql: `SELECT c.id FROM chunks c JOIN items i ON i.id = c.item_id WHERE ${where.join(' AND ')}`, params };
}

/** Lines containing the question's exact terms, with a little context, best first. */
async function exactHits(
	terms: Terms,
	queryVec: Buffer,
	read: ReturnType<typeof fileReader>,
	scope: ReturnType<typeof scopeSql>
): Promise<SearchHit[]> {
	if (!terms.words.length) return [];
	// Rarity is judged within the scope: it's what the terms are picked out of.
	const total = scope
		? (db.prepare(`SELECT count(*) FROM (${scope.sql})`).pluck().get(...scope.params) as number)
		: (db.prepare(`SELECT count(*) AS n FROM chunks`).get() as { n: number }).n;
	const matchStmt = db
		.prepare(`SELECT rowid AS id FROM chunks_fts WHERE chunks_fts MATCH ?${scope ? ` AND rowid IN (${scope.sql})` : ''}`)
		.pluck();
	const matchIds = { all: (phrase: string) => matchStmt.all(phrase, ...(scope?.params ?? [])) };

	// Weigh each term by how rare it is: a term in 3 chunks says more than one in 300.
	const weight = new Map<string, number>();
	const chunkScore = new Map<number, number>();
	for (const term of terms.words) {
		const ids = matchIds.all(ftsPhrase(term)) as number[];
		if (!ids.length) continue;
		const w = Math.log(1 + total / ids.length);
		weight.set(term.toLowerCase(), w);
		for (const id of ids) chunkScore.set(id, (chunkScore.get(id) ?? 0) + w);
	}
	if (!chunkScore.size) return [];

	const best = [...chunkScore.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, MAX_KEYWORD_CHUNKS)
		.map(([id]) => id);
	let chunks = db
		.prepare(
			`SELECT c.id, c.item_id, i.kind, i.title, i.file_path, i.tree, i.sha256, c.text, c.start, c.end, c.page
			 FROM chunks c JOIN items i ON i.id = c.item_id
			 WHERE c.id IN (${best.map(() => '?').join(',')})`
		)
		.all(...best) as ChunkRow[];
	if (terms.exts.length) {
		const inExts = chunks.filter((c) => terms.exts.some((e) => c.file_path?.toLowerCase().endsWith(e)));
		if (inExts.length) chunks = inExts; // if nothing has that extension, don't filter
	}

	// How close in meaning each chunk is, to order matches that are otherwise equally good.
	const distance = new Map<number, number>();
	for (const r of db
		.prepare(
			`SELECT chunk_id, vec_distance_cosine(embedding, ?) AS d FROM vec_chunks
			 WHERE chunk_id IN (${chunks.map(() => '?').join(',')})`
		)
		.all(queryVec, ...chunks.map((c) => BigInt(c.id))) as { chunk_id: number; d: number }[])
		distance.set(Number(r.chunk_id), r.d);

	// Matching lines per file (a file can have several matching chunks), or per chunk when the
	// chunk's text is stored (link pages, PDFs): then lines are counted within the chunk.
	interface Source {
		chunk: ChunkRow;
		text: string;
		lines: string[];
		current: boolean;
		hits: Map<number, number>; // line index -> score
		distance: number;
	}
	const sources = new Map<string, Source>();
	const words = [...weight.keys()];
	for (const chunk of chunks) {
		let full = chunk.text;
		let current = true;
		let from = 0;
		let to = full.length;
		if (chunk.start !== null && chunk.end !== null && chunk.file_path) {
			const file = await read(chunk, chunk.sha256);
			if (!file) continue;
			full = file.text;
			current = file.current;
			from = chunk.start;
			to = chunk.end;
		}
		const key = chunk.start !== null ? `item ${chunk.item_id}` : `chunk ${chunk.id}`;
		const src =
			sources.get(key) ??
			({ chunk, text: full, lines: full.split('\n'), current, hits: new Map(), distance: Infinity } as Source);
		src.distance = Math.min(src.distance, distance.get(chunk.id) ?? 1);
		sources.set(key, src);
		const starts = lineStarts(full);
		const lower = full.toLowerCase();
		for (const word of words) {
			for (let at = lower.indexOf(word, from); at !== -1 && at < to; at = lower.indexOf(word, at + 1)) {
				const line = lineAt(starts, at);
				if (src.hits.has(line)) continue;
				const text = src.lines[line].toLowerCase();
				src.hits.set(line, words.reduce((s, w) => s + (text.includes(w) ? weight.get(w)! : 0), 0));
			}
		}
	}

	// Windows of context around matching lines; overlapping windows merge.
	const hits: (SearchHit & { score: number })[] = [];
	for (const src of sources.values()) {
		const lines = [...src.hits.keys()].sort((a, b) => a - b);
		let i = 0;
		while (i < lines.length) {
			const first = Math.max(0, lines[i] - CONTEXT_LINES);
			let last = Math.min(src.lines.length - 1, lines[i] + CONTEXT_LINES);
			let score = src.hits.get(lines[i])!;
			while (i + 1 < lines.length && lines[i + 1] - CONTEXT_LINES <= last + 1) {
				i++;
				last = Math.min(src.lines.length - 1, lines[i] + CONTEXT_LINES);
				score = Math.max(score, src.hits.get(lines[i])!);
			}
			i++;
			// PDF lines are shown without numbers (which would count within the chunk), with pages.
			const page = src.chunk.page;
			const cut = (l: string) => (l.length > MAX_LINE ? l.slice(0, MAX_LINE) + '…' : l);
			const shown = src.lines.slice(first, last + 1);
			const text =
				page === null
					? shown.map((l, k) => `${first + k + 1}| ${cut(l)}`).join('\n')
					: shown.map((l) => cut(l.replace(/\f/g, ''))).join('\n');
			hits.push({
				item_id: src.chunk.item_id,
				kind: src.chunk.kind,
				title: src.chunk.title,
				path: src.chunk.file_path ?? undefined,
				...(page === null
					? { lines: { start: first + 1, end: last + 1 } }
					: { pages: pagesOf(src.lines, page, first, last) }),
				text,
				distance: src.distance,
				match: 'exact',
				score,
				note: src.current ? undefined : 'The file changed since it was indexed; other matches may be missing.'
			});
		}
	}

	// Best first: rarer terms, then closer in meaning. Then fill the budget.
	hits.sort((a, b) => b.score - a.score || a.distance - b.distance || (a.path ?? '').localeCompare(b.path ?? ''));
	const out: SearchHit[] = [];
	let used = 0;
	for (const { score: _, ...hit } of hits) {
		if (out.length && used + hit.text.length > EXACT_BUDGET) continue;
		out.push(hit);
		used += hit.text.length;
	}
	return out;
}

/** Form feeds in `s`: in PDF text, one ends each page. */
const formFeeds = (s: string) => s.split('\f').length - 1;

/**
 * Pages of lines first..last of a PDF chunk starting on page `page`. A page's first line starts
 * with the form feed that ended the page before.
 */
function pagesOf(lines: string[], page: number, first: number, last: number) {
	const before = formFeeds(lines.slice(0, first + 1).join('\n'));
	return { start: page + before, end: page + before + formFeeds(lines.slice(first + 1, last + 1).join('\n')) };
}

/** Chunks closest in meaning to the question (within the scope, if any). */
async function meaningHits(
	queryVec: Buffer,
	k: number,
	read: ReturnType<typeof fileReader>,
	scope: ReturnType<typeof scopeSql>
): Promise<SearchHit[]> {
	const rows = db
		.prepare(
			`SELECT c.item_id, i.kind, i.title, c.text, v.distance, c.start, c.end, c.page, i.file_path, i.tree, i.sha256
			 FROM (SELECT chunk_id, distance FROM vec_chunks
			       WHERE embedding MATCH ? AND k = ?${scope ? ` AND chunk_id IN (${scope.sql})` : ''}) v
			 JOIN chunks c ON c.id = v.chunk_id
			 JOIN items i ON i.id = c.item_id
			 ORDER BY v.distance`
		)
		.all(queryVec, k, ...(scope?.params ?? [])) as (Omit<SearchHit, 'match'> & {
		start: number | null;
		end: number | null;
		page: number | null;
		file_path: string | null;
		tree: Tree | null;
		sha256: string | null;
	})[];

	// Chunks of text files are ranges of the file: read them from the files themselves.
	return Promise.all(
		rows.map(async ({ start, end, page, file_path, tree, sha256, ...row }): Promise<SearchHit> => {
			const hit: SearchHit = { ...row, match: 'meaning', path: file_path ?? undefined };
			if (page !== null)
				return {
					...hit,
					text: row.text.replace(/\f/g, ''),
					pages: { start: page, end: page + formFeeds(row.text) }
				};
			if (start === null || end === null || !file_path) return hit;
			const file = await read({ tree, file_path }, sha256);
			if (!file) return { ...hit, text: '', note: 'The file is missing.' };
			const text = file.text.slice(start, end);
			return file.current
				? { ...hit, text }
				: { ...hit, text, note: 'The file changed since it was indexed; this excerpt may be off.' };
		})
	);
}

/**
 * Exact-term matches (if the question has exact terms), then passages close in meaning. With a
 * scope, only from that part of the library.
 */
export async function search(query: string, scope?: Scope): Promise<SearchHit[]> {
	// No vectors and no chunks: nothing indexed yet. (Chunks without vectors, as just after the
	// embedding model changed, can still be found by their exact words.)
	if (!hasVectorTable() && !db.prepare(`SELECT 1 FROM chunks LIMIT 1`).get()) return [];
	checkEmbedModel();
	// EmbeddingGemma's query prompt format.
	const [vec] = await embed([`task: search result | query: ${query}`]);
	ensureVectorTable(vec.length); // validates the dimension too
	const queryVec = Buffer.from(new Float32Array(vec).buffer);
	const read = fileReader();
	const within = scopeSql(scope);
	const exact = await exactHits(extractTerms(query), queryVec, read, within);
	const meaning = await meaningHits(queryVec, exact.length ? MEANING_HITS_WITH_EXACT : MEANING_HITS, read, within);
	return [...exact, ...meaning];
}

const SYSTEM_PROMPT =
	'Answer using only the numbered sources. Some are exact matches: lines from a file that contain ' +
	'a term from the question, each line prefixed with its line number (like "124| code"). Others are ' +
	'passages close in meaning. Cite sources like [1]. When asked where something is, give the file ' +
	'path and line number (or page, for PDFs). If the sources do not contain the answer, say so.';


/** "p. 4" or "pp. 4-5". */
const pageLabel = (p: { start: number; end: number }) =>
	p.start === p.end ? `p. ${p.start}` : `pp. ${p.start}-${p.end}`;

function describe(s: SearchHit, i: number): string {
	const at = s.pages ? pageLabel(s.pages) : `lines ${s.lines?.start}-${s.lines?.end}`;
	const where =
		s.match === 'exact'
			? `${s.path ?? s.title}, ${at} (exact match)`
			: `${s.path ?? s.title} (${s.kind}${s.pages ? `, ${pageLabel(s.pages)}` : ''})`;
	return `[${i + 1}] ${where}\n${s.text}`;
}

/**
 * Retrieval-augmented answer from the best-matching sources, streamed as events: sources first,
 * then answer tokens as they are generated, then token counts and timings.
 * Aborting `signal` stops generation on the model server too.
 */
export async function* streamAnswer(question: string, signal: AbortSignal, scope?: Scope): AsyncGenerator<AskEvent> {
	const sources = await search(question, scope);
	yield { type: 'sources', sources };
	if (!sources.length) {
		yield { type: 'token', text: scope && isScoped(scope) ? 'Nothing to search in that part of the library.' : 'Nothing in the library yet.' };
		yield { type: 'done' };
		return;
	}

	if (signal.aborted) return; // superseded while searching: don't queue work for the model

	const context = sources.map(describe).join('\n\n---\n\n');
	const messages = [
		{ role: 'system' as const, content: SYSTEM_PROMPT },
		{ role: 'user' as const, content: `Sources:\n\n${context}\n\nQuestion: ${question}` }
	];
	for await (const part of streamChat(messages, signal)) {
		if ('text' in part) yield { type: 'token', text: part.text };
		else {
			const { done: _, ...stats } = part;
			yield { type: 'done', ...stats };
		}
	}
}
