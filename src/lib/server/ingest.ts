import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Resvg } from '@resvg/resvg-js';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { checkEmbedModel, db, ensureVectorTable, getItemByPath, hasVectorTable, setItemTags } from './db';
import { describeImage, embed, ModelError } from './models';
import { locateFile, type FileRef } from './paths';
import type { Item, ItemKind, Tree } from '#lib/types.ts';
import { cleanTags } from '#lib/tags.ts';
import { coverPath, frontSnippet, frontText, parseFrontMatter } from './frontmatter';
import { fetchUrl, htmlToText, LINK_EXT, parseLinkFile, type Fetched } from './links';

/** Files bigger than this aren't read for indexing. */
export const MAX_READ_BYTES = 2 ** 30;

/** A problem with the file itself; retrying won't help, so it goes to data/failures. */
export class UnsupportedFileError extends Error {
	/** The kind its item takes, when the file's extension says something it isn't (binary .txt). */
	kind?: ItemKind;
	constructor(message: string, kind?: ItemKind) {
		super(message);
		this.kind = kind;
	}
}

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
	if (ext === LINK_EXT) return 'link';
	if (ext === '.space') return 'space';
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
	tree?: Tree;
	sha256?: string;
	tags?: string;
	/** What cards show, if not the start of `content` (e.g. Markdown front matter tidied). */
	preview?: string;
	/** An image for the item's card, relative to its file's folder (Markdown front matter). */
	cover?: string | null;
	/** Tags from the file (Markdown front matter): replace those it had, when given. */
	fileTags?: string[];
	/**
	 * A link's front matter, indexed as a chunk of its own (see FIELDS_ORD): `content` is its page,
	 * which cards show and which is kept to index again without fetching.
	 */
	fields?: string;
}

/**
 * The chunk holding a link's front matter has this `ord`, before the page's chunks, so it can be
 * found and replaced alone when only the front matter changes.
 */
export const FIELDS_ORD = -1;

/**
 * The chunk holding a description of the item's cover image has this `ord`. It's made from
 * cover_descriptions (see covers.ts, which describes covers in the background), so indexing never
 * waits on describing a cover.
 */
export const COVER_ORD = -2;

/**
 * Where an item's cover is, as cover_descriptions keys it: the URL, or "<tree>:<path from the top
 * of the tree>" for a path (relative to the item's folder, or from the top with a leading "/").
 */
export function coverRef(item: Pick<Item, 'cover' | 'tree' | 'file_path'>): string | null {
	const cover = item.cover;
	if (!cover) return null;
	if (/^https?:\/\//i.test(cover)) return cover;
	if (!item.file_path) return null;
	const folder = item.file_path.split('/').slice(0, -1);
	const path = cover.startsWith('/') ? cover.slice(1) : [...folder, cover].join('/');
	return `${item.tree ?? 'managed'}:${path}`;
}

/** The text indexed for an item's cover, if it has been described. */
function coverText(item: Pick<Item, 'cover' | 'tree' | 'file_path'>): string {
	const ref = coverRef(item);
	const row = ref
		? (db.prepare(`SELECT text FROM cover_descriptions WHERE ref = ?`).get(ref) as { text: string | null } | undefined)
		: undefined;
	return row?.text ? `Cover image: ${row.text}` : '';
}

/** Bring an item's cover chunk up to date with its cover and cover_descriptions. */
export async function syncCoverChunk(id: number) {
	const item = db.prepare(`SELECT title, cover, tree, file_path, removed_at FROM items WHERE id = ?`).get(id) as
		| (Pick<Item, 'title' | 'cover' | 'tree' | 'file_path'> & { removed_at: string | null })
		| undefined;
	if (!item) return;
	await setOwnChunk(id, COVER_ORD, item.title, item.removed_at ? '' : coverText(item));
}

/** What's embedded for a chunk: EmbeddingGemma's document prompt format, harmless for other models. */
export const documentPrompt = (title: string, text: string) => `title: ${title} | text: ${text.replace(/\f/g, '')}`;

/**
 * Chunk, embed and store an item. With `replaceId`, that item is re-indexed in place (same id,
 * new content and chunks). Returns the item id.
 */
export async function addItem(item: NewItem, replaceId?: number): Promise<number> {
	checkEmbedModel();
	const ranges = chunkRanges(item.content);
	const texts = ranges.map((r) => item.content.slice(r.start, r.end));
	const fields = item.fields?.trim() ?? '';
	const all = fields ? [...texts, fields] : texts;
	// An empty file has nothing to embed (and the vector table may not exist yet).
	const vectors = all.length ? await embed(all.map((t) => documentPrompt(item.title, t))) : [];
	const pages = item.paged ? ranges.map((r) => pageAt(item.content, r.start)) : [];
	if (vectors.length) ensureVectorTable(vectors[0].length);
	const hasVectors = hasVectorTable();

	const values = [
		item.kind, item.title, item.source ?? null, item.mime ?? null, item.filePath ?? null,
		item.filePath ? (item.tree ?? 'managed') : null, item.fromFile ? '' : item.content, item.sha256 ?? null,
		(item.preview ?? item.content.slice(0, PREVIEW_CHARS)).replace(/\f/g, ''), item.cover ?? null
	];
	const insertChunk = db.prepare(
		`INSERT INTO chunks (item_id, ord, text, start, end, page) VALUES (?, ?, ?, ?, ?, ?)`
	);
	const insertKeywords = db.prepare(`INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)`);
	const insertVec = hasVectors ? db.prepare(`INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)`) : null;

	const tx = db.transaction(() => {
		let itemId: number;
		if (replaceId !== undefined) {
			if (hasVectors)
				db.prepare(`DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE item_id = ?)`).run(replaceId);
			db.prepare(`DELETE FROM chunks WHERE item_id = ?`).run(replaceId);
			db.prepare(
				`UPDATE items SET kind = ?, title = ?, source = ?, mime = ?, file_path = ?, tree = ?, content = ?,
				 sha256 = ?, preview = ?, cover = ?, indexed_at = datetime('now'), removed_at = NULL, unindexed = NULL,
				 index_error = NULL, index_retry = NULL
				 WHERE id = ?`
			).run(...values, replaceId);
			itemId = replaceId;
		} else {
			itemId = Number(
				db.prepare(
					`INSERT INTO items (kind, title, source, mime, file_path, tree, content, sha256, preview, cover, tags, indexed_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
				).run(...values, item.tags ?? '').lastInsertRowid
			);
		}
		if (item.fileTags) setItemTags(itemId, item.fileTags, true);
		ranges.forEach((r, i) => {
			const { lastInsertRowid: chunkId } = item.fromFile
				? insertChunk.run(itemId, i, '', r.start, r.end, null)
				: insertChunk.run(itemId, i, texts[i], null, null, pages[i] ?? null);
			insertKeywords.run(chunkId, texts[i]);
			// vec0 requires an integer key; better-sqlite3 sends plain numbers as REAL, so use BigInt.
			insertVec!.run(BigInt(chunkId), Buffer.from(new Float32Array(vectors[i]).buffer));
		});
		if (fields) {
			const { lastInsertRowid: chunkId } = insertChunk.run(itemId, FIELDS_ORD, fields, null, null, null);
			insertKeywords.run(chunkId, fields);
			insertVec!.run(BigInt(chunkId), Buffer.from(new Float32Array(vectors[texts.length]).buffer));
		}
		return itemId;
	});
	const id = tx();
	await syncCoverChunk(id);
	return id;
}

/**
 * Record that indexing a file failed, on its item: a new file gets one (a card with the reason, no
 * text in the index), so it still shows in the library and can go on spaces; an indexed file keeps
 * its earlier text. Returns the item's id.
 */
export function markIndexFailed(tree: Tree, rel: string, hash: string | null, e: unknown): number {
	const why = e instanceof Error ? e.message : String(e);
	const retry = e instanceof ModelError ? 1 : null;
	const existing = getItemByPath(tree, rel);
	if (existing) {
		db.prepare(`UPDATE items SET index_error = ?, index_retry = ? WHERE id = ?`).run(why, retry, existing.id);
		return existing.id;
	}
	const title = basename(rel);
	return Number(
		db.prepare(
			`INSERT INTO items (kind, title, file_path, tree, sha256, content, preview, index_error, index_retry, tags)
			 VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, '')`
		).run((e instanceof UnsupportedFileError && e.kind) || detectKind(title), title, rel, tree, hash, `Not indexed: ${why}`, why, retry).lastInsertRowid
	);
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
export function looksBinary(bytes: Uint8Array): boolean {
	return bytes.subarray(0, 8192).includes(0);
}

export interface IndexResult {
	itemId: number;
	/** False when the file's hash matched what was already indexed, so nothing was redone. */
	changed: boolean;
}

/**
 * Index the file at `absPath` as the item for `rel` in `tree` (where it will be, if it's being
 * moved there). Re-indexes the existing item for that place if the content changed; skips it if
 * not. `replaceId`: the item to index it into when it has none yet. `refetch`: for a .link file,
 * fetch its page again even if the URL hasn't changed.
 */
export async function indexFile(
	tree: Tree,
	rel: string,
	absPath: string,
	{ replaceId, refetch = false }: { replaceId?: number; refetch?: boolean } = {}
): Promise<IndexResult> {
	checkEmbedModel(); // fail before describing an image
	// Big files (videos, mostly) aren't read: they can't be indexed, and reading one is slow and
	// takes its size in memory (past 2 GiB, Node won't). They're shown as files the library can't read.
	const { size } = await stat(absPath);
	if (size > MAX_READ_BYTES)
		throw new UnsupportedFileError(`Too large to index (${(size / 2 ** 30).toFixed(1)} GiB).`, 'file');
	const bytes = new Uint8Array(await readFile(absPath));
	const hash = sha256(bytes);
	const existing = getItemByPath(tree, rel);
	if (existing?.sha256 === hash && !refetch && !existing.index_error) return { itemId: existing.id, changed: false };

	const title = basename(rel);
	const kind = detectKind(title);
	const ext = extname(title).toLowerCase();
	if (kind === 'link') return { itemId: await indexLinkFile(tree, rel, bytes, hash, existing, replaceId, refetch), changed: true };
	let content: string;
	if (ext === '.svg') {
		content = await describeSvg(bytes);
	} else if (kind === 'image') {
		content = await describeImage(bytes);
	} else if (kind === 'pdf') {
		content = await pdfText(absPath);
	} else {
		if (looksBinary(bytes))
			throw new UnsupportedFileError(`Unsupported binary file type "${ext || '(none)'}".`, 'file');
		try {
			content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		} catch {
			throw new UnsupportedFileError('Not valid UTF-8 text.', 'file');
		}
		// An empty file is still an item (to tag, edit, or put on a space): it just has no chunks.
	}

	const itemId = await addItem(
		{
			kind, title, content, fromFile: kind !== 'image' && kind !== 'pdf', paged: kind === 'pdf',
			mime: ext === '.svg' ? SVG_MIME : kind === 'pdf' ? PDF_MIME : IMAGE_MIME[ext], filePath: rel, tree,
			sha256: hash,
			fileTags: [],
			...(kind === 'markdown' ? frontMatterFields(content, title) : {}),
			...(kind === 'space' ? spaceFields(content, title) : {})
		},
		existing?.id ?? replaceId
	);
	return { itemId, changed: true };
}

/** A .link file as its item: where it is and what its front matter says. */
export interface LinkFields {
	tree: Tree;
	rel: string;
	sha256: string;
	title?: string;
	cover: string | null;
	fileTags: string[];
	/** Its front matter as "key: value" lines, for the index. */
	fields: string;
}

/**
 * Index a .link file. Its page is fetched only when the URL is new or changed (or with
 * `refetch`); otherwise only what the front matter says is updated. An indexed link whose page
 * can't be fetched again keeps its text.
 */
async function indexLinkFile(
	tree: Tree,
	rel: string,
	bytes: Uint8Array,
	hash: string,
	existing: Item | undefined,
	replaceId: number | undefined,
	refetch: boolean
): Promise<number> {
	const link = parseLinkFile(decodeText(bytes));
	if (!link) throw new UnsupportedFileError('A .link file holds front matter (if any), then an http(s) URL.');
	const fields: LinkFields = {
		tree, rel, sha256: hash, title: link.title, cover: link.cover, fileTags: link.tags, fields: link.fields
	};
	const samePage = existing?.source === link.url;
	if (existing && samePage && !refetch) {
		// Back from being removed (its chunks went), or its last indexing failed: its text is still here.
		if ((existing.removed_at || existing.index_error) && !existing.unindexed && existing.content)
			return addItem(
				{
					...linkItem(link.url, existing.content, existing.mime, { ...fields, title: fields.title ?? existing.title }),
					paged: existing.mime === PDF_MIME
				},
				existing.id
			);
		if (!existing.index_error) {
			// A new title is in every chunk's vector (see documentPrompt): index the kept page again.
			const retitled = !!fields.title && fields.title !== existing.title;
			if (retitled && !existing.unindexed && existing.content)
				return addItem(
					{ ...linkItem(link.url, existing.content, existing.mime, fields), paged: existing.mime === PDF_MIME },
					existing.id
				);
			updateLinkFields(existing.id, fields, existing.title);
			await setOwnChunk(existing.id, FIELDS_ORD, fields.title || existing.title, fields.fields);
			await syncCoverChunk(existing.id); // the cover may have changed
			return existing.id;
		}
	}
	const fetched = await fetchUrl(link.url);
	if ('why' in fetched && existing && samePage && !existing.unindexed && !existing.removed_at)
		throw new Error(`Couldn't fetch the page: ${fetched.why}. The text indexed before is kept.`);
	return indexFetchedLink(link.url, fetched, fields, existing?.id ?? replaceId);
}

const linkItem = (url: string, text: string, mime: string | null, f: LinkFields): NewItem => ({
	kind: 'link', title: f.title || url, content: text || url, source: url, mime: mime ?? undefined,
	filePath: f.rel, tree: f.tree, sha256: f.sha256, cover: f.cover, fileTags: f.fileTags, fields: f.fields
});

/** The name at the end of a URL ("paper.pdf"), as a title for a link to a file. */
function urlFileName(url: string): string | undefined {
	try {
		return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '') || undefined;
	} catch {
		return undefined;
	}
}

/** Run `work` on `bytes` in a temporary file, deleted afterwards (nothing fetched is kept). */
async function withTempFile<T>(bytes: Uint8Array, ext: string, work: (path: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), 'library-'));
	try {
		const path = join(dir, `fetched${ext}`);
		await writeFile(path, bytes);
		return await work(path);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** A fetched image's description, as a local image's is made. */
export async function describeFetchedImage(bytes: Uint8Array, type: string): Promise<string> {
	if (/svg/i.test(type)) return describeSvg(bytes);
	if (/^image\/(png|jpeg|gif|webp)\b/i.test(type)) return describeImage(bytes);
	// Others (AVIF, HEIC, TIFF, BMP): made a PNG for the model, with ImageMagick.
	let png: Buffer;
	try {
		png = await withTempFile(bytes, '', async (path) =>
			(await run('magick', [`${path}[0]`, '-auto-orient', '-resize', '2048x2048>', 'png:-'], {
				encoding: 'buffer', maxBuffer: 256 * 2 ** 20, timeout: 120_000
			})).stdout
		);
	} catch {
		throw new UnsupportedFileError(`Not an image ImageMagick can read (${type}).`);
	}
	return describeImage(new Uint8Array(png));
}

/**
 * Replace one of an item's own chunks (front matter, cover: see FIELDS_ORD and COVER_ORD), if its
 * text changed; the rest stay as they are. Empty text leaves none.
 */
async function setOwnChunk(id: number, ord: number, title: string, text: string) {
	const fields = text.trim();
	const old = db.prepare(`SELECT id, text FROM chunks WHERE item_id = ? AND ord = ?`).all(id, ord) as {
		id: number;
		text: string;
	}[];
	if (old.length === (fields ? 1 : 0) && (old[0]?.text ?? '') === fields) return;
	const vector = fields ? (await embed([documentPrompt(title, fields)]))[0] : null;
	if (vector) ensureVectorTable(vector.length);
	const hasVectors = hasVectorTable();
	db.transaction(() => {
		for (const c of old) {
			if (hasVectors) db.prepare(`DELETE FROM vec_chunks WHERE chunk_id = ?`).run(BigInt(c.id));
			db.prepare(`DELETE FROM chunks WHERE id = ?`).run(c.id);
		}
		if (!fields) return;
		const { lastInsertRowid: chunkId } = db
			.prepare(`INSERT INTO chunks (item_id, ord, text, start, end, page) VALUES (?, ?, ?, NULL, NULL, NULL)`)
			.run(id, ord, fields);
		db.prepare(`INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)`).run(chunkId, fields);
		db.prepare(`INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)`).run(
			BigInt(chunkId),
			Buffer.from(new Float32Array(vector!).buffer)
		);
	})();
}

/** Only the front matter changed (same URL and title): no fetching; only its own chunk is embedded. */
function updateLinkFields(id: number, f: LinkFields, oldTitle: string) {
	db.prepare(
		`UPDATE items SET kind = 'link', title = ?, cover = ?, sha256 = ?, file_path = ?, tree = ?, removed_at = NULL WHERE id = ?`
	).run(f.title || oldTitle, f.cover, f.sha256, f.rel, f.tree, id);
	setItemTags(id, f.fileTags, true);
}

/**
 * The item for a link from its fetched page. A page that can't be fetched (it needs a password,
 * the site is down) or isn't text still makes an item, so it can have a card, but with nothing
 * in the index; its preview (what cards show) says why, and Re-index tries again.
 */
export async function indexFetchedLink(url: string, fetched: Fetched, f: LinkFields, replaceId?: number): Promise<number> {
	if ('why' in fetched) return unindexedLink(url, fetched.why, f, replaceId);
	const { type, bytes } = fetched;
	const mime = type.split(';')[0].trim().toLowerCase();
	// A PDF or an image is fetched, read, and let go: only its text, or description, is kept.
	if (mime === PDF_MIME || mime.startsWith('image/')) {
		const named = { ...f, title: f.title || urlFileName(url) };
		try {
			const text =
				mime === PDF_MIME ? await withTempFile(bytes, '.pdf', pdfText) : await describeFetchedImage(bytes, mime);
			return addItem({ ...linkItem(url, text, mime, named), paged: mime === PDF_MIME }, replaceId);
		} catch (e) {
			// A scanned PDF, an unreadable image: still shown (by its address), with nothing indexed.
			if (e instanceof UnsupportedFileError) return unindexedLink(url, e.message, named, replaceId, mime);
			throw e;
		}
	}
	if (type && !/^text\/|html|xml|json/i.test(type))
		return unindexedLink(url, `not a web page, PDF, or image (${mime})`, { ...f, title: f.title || urlFileName(url) }, replaceId, mime);
	const body = decodeText(bytes);
	const page = /html/i.test(type) ? htmlToText(body) : { title: '', text: body };
	return addItem(linkItem(url, page.text, type, { ...f, title: f.title || page.title }), replaceId);
}

/** A link with no page to index: only its front matter is (so its title and tags still find it). */
async function unindexedLink(url: string, why: string, f: LinkFields, replaceId?: number, mime: string | null = null): Promise<number> {
	const fields = [f.title || url, url, mime, f.rel, f.tree, f.sha256, `Not indexed: ${why}`, f.cover, why];
	const id = db.transaction(() => {
		if (replaceId === undefined)
			return Number(
				db.prepare(
					`INSERT INTO items (kind, title, source, mime, file_path, tree, sha256, content, preview, cover, unindexed, tags, indexed_at)
					 VALUES ('link', ?, ?, ?, ?, ?, ?, '', ?, ?, ?, '', datetime('now'))`
				).run(...fields).lastInsertRowid
			);
		if (hasVectorTable())
			db.prepare(`DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE item_id = ?)`).run(replaceId);
		db.prepare(`DELETE FROM chunks WHERE item_id = ?`).run(replaceId);
		db.prepare(
			`UPDATE items SET kind = 'link', title = ?, source = ?, mime = ?, file_path = ?, tree = ?, sha256 = ?, content = '',
			 preview = ?, cover = ?, unindexed = ?, removed_at = NULL, index_error = NULL, index_retry = NULL,
			 indexed_at = datetime('now') WHERE id = ?`
		).run(...fields, replaceId);
		return replaceId;
	})();
	setItemTags(id, f.fileTags, true);
	await setOwnChunk(id, FIELDS_ORD, f.title || url, f.fields);
	await syncCoverChunk(id);
	return id;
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
 * What a .space file's front matter says about its space's item, as for Markdown, except that its
 * card shows the start of its description (the body), not the front matter fields (the slug).
 */
function spaceFields(content: string, fileName: string): ReturnType<typeof frontMatterFields> {
	const name = fileName.replace(/\.space$/i, '');
	const fields = frontMatterFields(content, name);
	const body = parseFrontMatter(content)?.body ?? content;
	// Without a first heading that only repeats the title.
	const heading = body.match(/^\s*#\s+(.+?)\s*#*\s*(?:\r?\n|$)/);
	const rest = heading && heading[1].trim().toLowerCase() === fields.title.toLowerCase() ? body.slice(heading[0].length) : body;
	return { ...fields, preview: rest.trim().slice(0, PREVIEW_CHARS) };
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
	ref: FileRef,
	indexedHash: string | null
): Promise<{ text: string; bytes: Uint8Array; current: boolean } | null> {
	const found = await locateFile(ref);
	if (!found) return null;
	try {
		const bytes = new Uint8Array(await readFile(found.abs));
		return { text: decodeText(bytes), bytes, current: !!indexedHash && sha256(bytes) === indexedHash };
	} catch {
		return null;
	}
}
