import { readFileSync } from 'node:fs';
import { db, getMeta, setItemTags, setMeta } from './db';
import { decodeText, detectKind, frontMatterFields, PREVIEW_CHARS, sha256, type Range } from './ingest';
import { locateFileSync } from './paths';

/**
 * Text files used to be stored whole in the database: once in items.content and again, in pieces,
 * in chunks.text. Now a file's chunks are character ranges of the file. This converts items
 * indexed the old way, keeping their embeddings (nothing is re-embedded).
 *
 * Items whose file changed or went missing since indexing can't be matched up; they keep their
 * stored text until they're re-indexed. Runs at startup and is cheap once nothing is left.
 */
/**
 * SVGs used to be indexed as text; they're images now. Clearing their hash has them
 * re-indexed at startup (see reindexUnhashed in sync.ts).
 */
export function markSvgsForReindex() {
	const n = db
		.prepare(`UPDATE items SET sha256 = NULL WHERE lower(file_path) LIKE '%.svg' AND kind != 'image' AND removed_at IS NULL`)
		.run().changes;
	if (n) console.log(`[migrate] ${n} SVG file${n === 1 ? '' : 's'} will be re-indexed as images`);
}

export function migrateStorage() {
	db.exec(`UPDATE items SET preview = substr(content, 1, ${PREVIEW_CHARS}) WHERE preview IS NULL`);

	const items = db
		.prepare(
			`SELECT id, file_path, sha256 FROM items
			 WHERE file_path IS NOT NULL AND kind NOT IN ('image', 'pdf') AND content != ''`
		)
		.all() as { id: number; file_path: string; sha256: string | null }[];
	if (!items.length) return;

	const chunksOf = db.prepare(`SELECT id, text FROM chunks WHERE item_id = ? ORDER BY ord`);
	const setChunk = db.prepare(`UPDATE chunks SET text = '', start = ?, end = ? WHERE id = ?`);
	const clearItem = db.prepare(`UPDATE items SET content = '' WHERE id = ?`);

	let converted = 0;
	for (const item of items) {
		const abs = locateFileSync(item.file_path);
		if (!abs) continue;
		const bytes = new Uint8Array(readFileSync(abs));
		if (sha256(bytes) !== item.sha256) continue;
		const chunks = chunksOf.all(item.id) as { id: number; text: string }[];
		const ranges = findChunks(decodeText(bytes), chunks.map((c) => c.text));
		if (!ranges) continue;
		db.transaction(() => {
			chunks.forEach((c, i) => setChunk.run(ranges[i].start, ranges[i].end, c.id));
			clearItem.run(item.id);
		})();
		converted++;
	}
	console.log(
		`[migrate] ${converted} of ${items.length} text files now point into their files instead of storing text`
	);
	if (converted) db.exec('VACUUM'); // give the space back
}

/**
 * Where each old chunk lies in the file. Old chunks were whole paragraphs (trimmed, joined with a
 * blank line) or hard-split pieces of one, in order, with only whitespace between them.
 */
function findChunks(text: string, chunks: string[]): Range[] | null {
	const out: Range[] = [];
	let pos = 0;
	const skipSpace = () => {
		while (pos < text.length && /\s/.test(text[pos])) pos++;
	};
	for (const chunk of chunks) {
		let start = -1;
		for (const para of chunk.split('\n\n')) {
			if (!text.startsWith(para, pos)) {
				skipSpace();
				if (!text.startsWith(para, pos)) return null;
			}
			if (start < 0) start = pos;
			pos += para.length;
		}
		out.push({ start, end: pos });
	}
	return out;
}

/**
 * Fill the keyword index (chunks_fts) for chunks indexed before it existed. Text comes from the
 * files (or the stored text for images and links). Runs once; new chunks are added on ingest.
 */
export function buildKeywordIndex() {
	if (getMeta('keyword_index') === '1') return;
	const chunks = db
		.prepare(
			`SELECT c.id, c.text, c.start, c.end, i.file_path FROM chunks c JOIN items i ON i.id = c.item_id`
		)
		.all() as { id: number; text: string; start: number | null; end: number | null; file_path: string | null }[];
	const texts = new Map<string, string | null>();
	const fileText = (rel: string) => {
		if (!texts.has(rel)) {
			const abs = locateFileSync(rel);
			texts.set(rel, abs ? decodeText(new Uint8Array(readFileSync(abs))) : null);
		}
		return texts.get(rel);
	};
	const insert = db.prepare(`INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)`);
	let missing = 0;
	db.transaction(() => {
		db.exec(`DELETE FROM chunks_fts`);
		for (const c of chunks) {
			let text = c.text;
			if (c.start !== null && c.end !== null && c.file_path) {
				const file = fileText(c.file_path);
				if (file === null || file === undefined) {
					missing++;
					continue;
				}
				text = file.slice(c.start, c.end);
			}
			insert.run(c.id, text);
		}
		setMeta('keyword_index', '1');
	})();
	console.log(
		`[migrate] keyword index built for ${chunks.length - missing} chunks` +
			(missing ? ` (${missing} skipped: file missing)` : '')
	);
}

/**
 * Text kinds come from file extensions, and the list grows (e.g. .asd files became code). An
 * unchanged file isn't re-indexed, so bring existing items' kinds up to date here. Only between
 * the plain-text kinds: their stored data doesn't depend on the kind. Runs at startup.
 */
export function updateTextKinds() {
	const TEXT_KINDS = ['text', 'code', 'markdown', 'latex'];
	const rows = db
		.prepare(`SELECT id, kind, file_path FROM items WHERE file_path IS NOT NULL AND kind IN ('text', 'code', 'markdown', 'latex')`)
		.all() as { id: number; kind: string; file_path: string }[];
	const set = db.prepare(`UPDATE items SET kind = ? WHERE id = ?`);
	let n = 0;
	for (const r of rows) {
		const kind = detectKind(r.file_path);
		if (kind !== r.kind && TEXT_KINDS.includes(kind)) {
			set.run(kind, r.id);
			n++;
		}
	}
	if (n) console.log(`[migrate] ${n} item${n === 1 ? '' : 's'} now shown as a different kind of text`);
}

/**
 * Markdown front matter now names items (`title`), gives them a cover, and shapes their excerpt.
 * Files indexed before that aren't re-indexed while unchanged, so apply it to them once (again
 * for v2: covers may now be URLs; v3: links are left out of excerpts; v4: tags).
 */
export function applyFrontMatter() {
	if (getMeta('frontmatter_v4')) return;
	const rows = db
		.prepare(`SELECT id, file_path FROM items WHERE kind = 'markdown' AND file_path IS NOT NULL AND removed_at IS NULL`)
		.all() as { id: number; file_path: string }[];
	const set = db.prepare(`UPDATE items SET title = ?, cover = ?, preview = coalesce(?, preview) WHERE id = ?`);
	let n = 0;
	for (const r of rows) {
		const abs = locateFileSync(r.file_path);
		if (!abs) continue;
		const text = readFileSync(abs, 'utf8');
		if (!text.startsWith('---') && !text.startsWith('\uFEFF---')) continue;
		const f = frontMatterFields(text, r.file_path.split('/').at(-1)!);
		set.run(f.title, f.cover, f.preview ?? null, r.id);
		setItemTags(r.id, f.fileTags, true);
		n++;
	}
	setMeta('frontmatter_v4', '1');
	if (n) console.log(`[migrate] front matter applied to ${n} Markdown item${n === 1 ? '' : 's'}`);
}
