import { readFileSync } from 'node:fs';
import { db } from './db';
import { decodeText, PREVIEW_CHARS, sha256, type Range } from './ingest';
import { locateFileSync } from './paths';

/**
 * Text files used to be stored whole in the database: once in items.content and again, in pieces,
 * in chunks.text. Now a file's chunks are character ranges of the file. This converts items
 * indexed the old way, keeping their embeddings (nothing is re-embedded).
 *
 * Items whose file changed or went missing since indexing can't be matched up; they keep their
 * stored text until they're re-indexed. Runs at startup and is cheap once nothing is left.
 */
export function migrateStorage() {
	db.exec(`UPDATE items SET preview = substr(content, 1, ${PREVIEW_CHARS}) WHERE preview IS NULL`);

	const items = db
		.prepare(
			`SELECT id, file_path, sha256 FROM items
			 WHERE file_path IS NOT NULL AND kind != 'image' AND content != ''`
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
