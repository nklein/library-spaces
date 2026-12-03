import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Resvg } from '@resvg/resvg-js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';
import { promisify } from 'node:util';
import { checkEmbedModel, db, ensureVectorTable, getItemByPath, setItemTags } from './db';
import { describeImage, embed } from './ollama';
import { locateFile, paths, within } from './paths';
import type { ItemKind } from '#lib/types.ts';
import { cleanTags } from '#lib/tags.ts';
import { coverPath, frontSnippet, frontText, parseFrontMatter } from './frontmatter';

/** A problem with the file itself; retrying won't help, so it goes to data/failures. */
export class UnsupportedFileError extends Error {}

const CODE_EXTS = new Set([
	'.js', '.mjs', '.ts', '.tsx', '.jsx', '.svelte', '.py', '.rb', '.go', '.rs', '.c', '.h',
	'.cpp', '.hpp', '.cc', '.java', '.kt', '.swift', '.cs', '.php', '.sh', '.zsh', '.bash',
	'.lisp', '.lsp', '.cl', '.asd', '.el', '.clj', '.scm', '.hs', '.ml', '.sql', '.lua', '.r', '.jl',
	'.json', '.yaml', '.yml', '.toml', '.css', '.scss', '.html', '.xml'
]);

/** Image types the chat model can describe. */
const IMAGE_MIME: Record<string, string> = {
	'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
	'.webp': 'image/webp'
};

const SVG_MIME = 'image/svg+xml';
const PDF_MIME = 'application/pdf';

export function detectKind(filename: string, mime = ''): ItemKind {
	const ext = extname(filename).toLowerCase();
	if (mime.startsWith('image/') || ext in IMAGE_MIME || ext === '.svg') return 'image';
	if (ext === '.pdf' || mime === PDF_MIME) return 'pdf';
	if (ext === '.tex' || ext === '.sty' || ext === '.bib') return 'latex';
	if (ext === '.md' || ext === '.markdown') return 'markdown';
	if (CODE_EXTS.has(ext)) return 'code';
	return 'text';
}

export interface Range {
	start: number;
	end: number;
}

/**
 * Split text into ~maxChars chunks at paragraph boundaries, as [start, end) ranges of `text`, so a
 * chunk can be stored as a pointer into its file. Oversized paragraphs are hard-split.
 */
export function chunkRanges(text: string, maxChars = 1200): Range[] {
	// Paragraphs: runs of text between blank lines, with surrounding whitespace trimmed.
	const paras: Range[] = [];
	for (const m of text.matchAll(/\S(?:[\s\S]*?\S)?(?=\s*\n\s*\n|\s*$)/g)) {
		paras.push({ start: m.index, end: m.index + m[0].length });
	}
	const chunks: Range[] = [];
	let cur: Range | null = null;
	for (const p of paras) {
		if (p.end - p.start > maxChars) {
			if (cur) chunks.push(cur), (cur = null);
			for (let i = p.start; i < p.end; i += maxChars)
				chunks.push({ start: i, end: Math.min(i + maxChars, p.end) });
		} else if (cur && p.end - cur.start > maxChars) {
			chunks.push(cur);
			cur = { ...p };
		} else if (cur) cur.end = p.end;
		else cur = { ...p };
	}
	if (cur) chunks.push(cur);
	return chunks.length ? chunks : [{ start: 0, end: Math.min(text.length, maxChars) }];
}

export const PREVIEW_CHARS = 400;

export function sha256(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

interface NewItem {
	kind: ItemKind;
	title: string;
	/** The text to index. */
	content: string;
	/**
	 * True when `content` is the decoded text of the item's file: only ranges into the file are
	 * stored, not the text. Otherwise (links, image descriptions) the text is stored.
	 */
	fromFile?: boolean;
	/** True for PDF text: form feeds in it end pages, and each chunk records the page it starts on. */
	paged?: boolean;
	source?: string;
	mime?: string;
	filePath?: string;
	sha256?: string;
	tags?: string;
	/** What cards show, if not the start of `content` (e.g. Markdown front matter tidied). */
	preview?: string;
	/** An image for the item's card, relative to its file's folder (Markdown front matter). */
	cover?: string | null;
	/** Tags from the file (Markdown front matter): replace those it had, when given. */
	fileTags?: string[];
}

/**
 * Chunk, embed and store an item. With `replaceId`, that item is re-indexed in place (same id,
 * new content and chunks). Returns the item id.
 */
export async function addItem(item: NewItem, replaceId?: number): Promise<number> {
	checkEmbedModel();
	const ranges = chunkRanges(item.content);
	const texts = ranges.map((r) => item.content.slice(r.start, r.end));
	// EmbeddingGemma's document prompt format; harmless for other embedding models.
	const vectors = await embed(texts.map((t) => `title: ${item.title} | text: ${t.replace(/\f/g, '')}`));
	const pages = item.paged ? ranges.map((r) => pageAt(item.content, r.start)) : [];
	ensureVectorTable(vectors[0].length);

	const fields = [
		item.kind, item.title, item.source ?? null, item.mime ?? null, item.filePath ?? null,
		item.fromFile ? '' : item.content, item.sha256 ?? null,
		(item.preview ?? item.content.slice(0, PREVIEW_CHARS)).replace(/\f/g, ''), item.cover ?? null
	];
	const insertChunk = db.prepare(
		`INSERT INTO chunks (item_id, ord, text, start, end, page) VALUES (?, ?, ?, ?, ?, ?)`
	);
	const insertKeywords = db.prepare(`INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)`);
	const insertVec = db.prepare(`INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)`);

	const tx = db.transaction(() => {
		let itemId: number;
		if (replaceId !== undefined) {
			db.prepare(
				`DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE item_id = ?)`
			).run(replaceId);
			db.prepare(`DELETE FROM chunks WHERE item_id = ?`).run(replaceId);
			db.prepare(
				`UPDATE items SET kind = ?, title = ?, source = ?, mime = ?, file_path = ?, content = ?,
				 sha256 = ?, preview = ?, cover = ?, indexed_at = datetime('now'), removed_at = NULL, unindexed = NULL
				 WHERE id = ?`
			).run(...fields, replaceId);
			itemId = replaceId;
		} else {
			itemId = Number(
				db.prepare(
					`INSERT INTO items (kind, title, source, mime, file_path, content, sha256, preview, cover, tags, indexed_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
				).run(...fields, item.tags ?? '').lastInsertRowid
			);
		}
		if (item.fileTags) setItemTags(itemId, item.fileTags, true);
		ranges.forEach((r, i) => {
			const { lastInsertRowid: chunkId } = item.fromFile
				? insertChunk.run(itemId, i, '', r.start, r.end, null)
				: insertChunk.run(itemId, i, texts[i], null, null, pages[i] ?? null);
			insertKeywords.run(chunkId, texts[i]);
			// vec0 requires an integer key; better-sqlite3 sends plain numbers as REAL, so use BigInt.
			insertVec.run(BigInt(chunkId), Buffer.from(new Float32Array(vectors[i]).buffer));
		});
		return itemId;
	});
	return tx();
}

/** The page of PDF text at `offset`: one more than the form feeds before it. */
export function pageAt(text: string, offset: number): number {
	let page = 1;
	for (let i = text.indexOf('\f'); i !== -1 && i < offset; i = text.indexOf('\f', i + 1)) page++;
	return page;
}

const run = promisify(execFile);

/**
 * A PDF's text, from poppler's pdftotext, in reading order. Pages end with a form feed (\f), kept
 * so page numbers can be counted. The text is stored in the database: unlike a text file's, it
 * exists nowhere else, and it's small next to the PDF.
 */
async function pdfText(absPath: string): Promise<string> {
	let text: string;
	try {
		({ stdout: text } = await run('pdftotext', ['-enc', 'UTF-8', absPath, '-'], {
			maxBuffer: 256 * 1024 * 1024,
			timeout: 120_000
		}));
	} catch (e) {
		// Not installed: worth retrying once it is, so not a failure of the file.
		if ((e as NodeJS.ErrnoException).code === 'ENOENT')
			throw new Error('pdftotext is not installed (it comes with poppler: brew install poppler).');
		const why = String((e as { stderr?: string }).stderr ?? '').trim().split('\n')[0];
		throw new UnsupportedFileError(`Not a readable PDF${why ? `: ${why}` : '.'}`);
	}
	text = text.replace(/\r\n?/g, '\n');
	if (!text.replace(/\f/g, '').trim())
		throw new UnsupportedFileError('No text in this PDF (scanned pages would need OCR, which is not supported).');
	return text;
}

/** True if the bytes look binary (a NUL byte early on), which text decoding would mangle. */
function looksBinary(bytes: Uint8Array): boolean {
	return bytes.subarray(0, 8192).includes(0);
}

export interface IndexResult {
	itemId: number;
	/** False when the file's hash matched what was already indexed, so nothing was redone. */
	changed: boolean;
}

/**
 * Index the file at `absPath` as the item for `relPath` (its path under data/files once moved).
 * Re-indexes the existing item for that path if the content changed; skips it if not.
 */
/** `replaceId`: the item to index it into when it has none yet (a link fetched again). */
export async function indexFile(relPath: string, absPath: string, replaceId?: number): Promise<IndexResult> {
	checkEmbedModel(); // fail before describing an image
	const bytes = new Uint8Array(await readFile(absPath));
	const hash = sha256(bytes);
	const existing = getItemByPath(relPath);
	if (existing?.sha256 === hash) return { itemId: existing.id, changed: false };

	const title = basename(relPath);
	const kind = detectKind(title);
	const ext = extname(title).toLowerCase();
	let content: string;
	if (ext === '.svg') {
		content = await describeSvg(bytes);
	} else if (kind === 'image') {
		content = await describeImage(bytes);
	} else if (kind === 'pdf') {
		content = await pdfText(absPath);
	} else {
		if (looksBinary(bytes))
			throw new UnsupportedFileError(`Unsupported binary file type "${ext || '(none)'}".`);
		try {
			content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		} catch {
			throw new UnsupportedFileError('Not valid UTF-8 text.');
		}
		if (!content.trim()) throw new UnsupportedFileError('File is empty.');
	}

	const itemId = await addItem(
		{
			kind, title, content, fromFile: kind !== 'image' && kind !== 'pdf', paged: kind === 'pdf',
			mime: ext === '.svg' ? SVG_MIME : kind === 'pdf' ? PDF_MIME : IMAGE_MIME[ext], filePath: relPath,
			sha256: hash,
			fileTags: [],
			...(kind === 'markdown' ? frontMatterFields(content, title) : {})
		},
		existing?.id ?? replaceId
	);
	return { itemId, changed: true };
}

/**
 * What a Markdown file's front matter says about its item: `title` names it, `cover` is an image
 * for its card, and without a cover the card's excerpt starts with the other fields.
 */
export function frontMatterFields(
	content: string,
	fileName: string
): { title: string; cover: string | null; preview?: string; fileTags: string[] } {
	const fm = parseFrontMatter(content);
	if (!fm) return { title: fileName, cover: null, fileTags: [] };
	const tags = fm.data.tags ?? [];
	return {
		title: frontText(fm.data.title).trim() || fileName,
		cover: coverPath(fm.data.cover),
		preview: frontSnippet(fm, PREVIEW_CHARS),
		// `tags: [a, b]`, a `- a` list, or `tags: a, b`.
		fileTags: cleanTags(Array.isArray(tags) ? tags : tags.split(','))
	};
}

/**
 * What an SVG is, for the index: the chat model can't read SVG, so it's rendered to a PNG (in
 * memory) and described like any image; text in the SVG itself (title, desc, text labels) is
 * added, since that's often what you'd search for in a diagram.
 */
async function describeSvg(bytes: Uint8Array): Promise<string> {
	let source: string;
	let png: Uint8Array;
	try {
		source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		png = new Resvg(Buffer.from(bytes), {
			fitTo: { mode: 'width', value: 768 },
			background: 'white',
			font: { loadSystemFonts: true }
		})
			.render()
			.asPng();
	} catch (e) {
		throw new UnsupportedFileError(`Not a readable SVG: ${e instanceof Error ? e.message : e}`);
	}
	const description = await describeImage(png);
	const words = svgText(source);
	return words ? `${description}\n\nText in the image: ${words}` : description;
}

/** The human-readable text in an SVG: <title>, <desc> and <text> contents, de-duplicated. */
export function svgText(source: string): string {
	const found: string[] = [];
	for (const m of source.matchAll(/<(title|desc|text)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
		const text = m[2]
			.replace(/<[^>]+>/g, ' ')
			.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
			.replace(/&amp;/g, '&')
			.replace(/\s+/g, ' ')
			.trim();
		if (text && !found.includes(text)) found.push(text);
	}
	return found.join(' · ');
}

/** Decode a file's bytes the way indexing does, so stored ranges line up. */
export function decodeText(bytes: Uint8Array): string {
	return new TextDecoder('utf-8').decode(bytes);
}

/**
 * The current text of an item's file and whether it still matches what was indexed. Null if the
 * file is gone.
 */
export async function readItemFile(
	filePath: string,
	indexedHash: string | null
): Promise<{ text: string; bytes: Uint8Array; current: boolean } | null> {
	const found = await locateFile(filePath);
	if (!found) return null;
	try {
		const bytes = new Uint8Array(await readFile(found.abs));
		return { text: decodeText(bytes), bytes, current: !!indexedHash && sha256(bytes) === indexedHash };
	} catch {
		return null;
	}
}

function htmlToText(html: string): { title: string; text: string } {
	const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? '';
	const text = html
		.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
		.replace(/<\/(p|div|li|h[1-6]|br|tr|section|article)>/gi, '\n\n')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
		.replace(/[ \t]+/g, ' ')
		.replace(/\n\s*\n\s*(\n\s*)+/g, '\n\n')
		.trim();
	return { title, text };
}

/**
 * Add a link. `title` is a name to use instead of the page's own title (or the URL).
 * `replaceId` fetches again into that item: a link that couldn't be fetched before.
 * A page that can't be fetched (it needs a password, the site is down) still becomes an item, so
 * it can have a card, but with nothing in the index; see addUnindexedLink. With `keep` (re-indexing
 * a link that is indexed), a page that can't be fetched is an error instead, and the item is left
 * as it was.
 */
export async function ingestLink(
	url: string,
	{ title: name, replaceId, keep }: { title?: string; replaceId?: number; keep?: boolean } = {}
): Promise<number> {
	checkEmbedModel();
	const unfetched = (why: string) => {
		if (keep) throw new Error(`Couldn't fetch the page: ${why}. The text indexed before is kept.`);
		return addUnindexedLink(url, name, why, replaceId);
	};
	let res: Response;
	try {
		res = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'follow' });
	} catch (e) {
		const err = e as Error & { cause?: { code?: string } };
		return unfetched(err.name === 'TimeoutError' ? 'timed out' : `couldn't reach it (${err.cause?.code ?? err.message})`);
	}
	if (!res.ok) return unfetched(`${res.status} ${res.statusText}`.trim());
	const type = res.headers.get('content-type') ?? '';

	if (type.startsWith('image/')) {
		// Downloaded images need a home on disk; keep them under data/files/downloads/.
		const bytes = new Uint8Array(await res.arrayBuffer());
		const file = basename(new URL(url).pathname) || 'image';
		const relPath = `downloads/${Date.now()}-${file}`;
		const abs = within(paths.files, relPath);
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, bytes);
		const content = await describeImage(bytes);
		return addItem({
			kind: 'image', title: name || file, content, source: url, mime: type, filePath: relPath,
			sha256: sha256(bytes)
		}, replaceId);
	}

	if (type.startsWith(PDF_MIME)) {
		// Like images: saved under data/files/downloads/ and indexed as a file.
		const bytes = new Uint8Array(await res.arrayBuffer());
		let file = basename(new URL(url).pathname) || 'document';
		if (!file.toLowerCase().endsWith('.pdf')) file += '.pdf';
		const relPath = `downloads/${Date.now()}-${file}`;
		const abs = within(paths.files, relPath);
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, bytes);
		const { itemId } = await indexFile(relPath, abs, replaceId);
		db.prepare(`UPDATE items SET source = ?, title = coalesce(?, title) WHERE id = ?`).run(url, name || null, itemId);
		return itemId;
	}

	const body = await res.text();
	const { title, text } = type.includes('html') ? htmlToText(body) : { title: '', text: body };
	return addItem({ kind: 'link', title: name || title || url, content: text || url, source: url, mime: type }, replaceId);
}

/**
 * A link whose page couldn't be fetched: an item with no text and nothing in the index, so it can
 * still go on spaces. Its preview (what cards show) says why; fetching it again can fill it in.
 */
function addUnindexedLink(url: string, title: string | undefined, why: string, replaceId?: number): number {
	const preview = `Not indexed: ${why}`;
	if (replaceId !== undefined) {
		db.prepare(`UPDATE items SET unindexed = ?, preview = ? WHERE id = ?`).run(why, preview, replaceId);
		return replaceId;
	}
	return Number(
		db.prepare(
			`INSERT INTO items (kind, title, source, content, preview, tags, unindexed) VALUES ('link', ?, ?, '', ?, '', ?)`
		).run(title || url, url, preview, why).lastInsertRowid
	);
}
