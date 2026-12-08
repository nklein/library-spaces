import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Tree } from '#lib/types.ts';
import { config } from './config';
import { db, getMeta, setItemTags, setMeta } from './db';
import { decodeText, detectKind, FIELDS_ORD, frontMatterFields, PREVIEW_CHARS, sha256, type Range } from './ingest';
import { fetchUrl, linkFileName, linkFileText, pageIcon, parseLinkFile } from './links';
import { locateFileSync, paths, within } from './paths';
import { freeSlug, slugify } from './spacefiles';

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
			`SELECT id, file_path, tree, sha256 FROM items
			 WHERE file_path IS NOT NULL AND kind NOT IN ('image', 'pdf', 'link') AND content != ''`
		)
		.all() as { id: number; file_path: string; tree: Tree | null; sha256: string | null }[];
	if (!items.length) return;

	const chunksOf = db.prepare(`SELECT id, text FROM chunks WHERE item_id = ? ORDER BY ord`);
	const setChunk = db.prepare(`UPDATE chunks SET text = '', start = ?, end = ? WHERE id = ?`);
	const clearItem = db.prepare(`UPDATE items SET content = '' WHERE id = ?`);

	let converted = 0;
	for (const item of items) {
		const abs = locateFileSync(item);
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
			`SELECT c.id, c.text, c.start, c.end, i.file_path, i.tree FROM chunks c JOIN items i ON i.id = c.item_id`
		)
		.all() as { id: number; text: string; start: number | null; end: number | null; file_path: string | null; tree: Tree | null }[];
	const texts = new Map<string, string | null>();
	const fileText = (tree: Tree | null, rel: string) => {
		const key = `${tree}/${rel}`;
		if (!texts.has(key)) {
			const abs = locateFileSync({ tree, file_path: rel });
			texts.set(key, abs ? decodeText(new Uint8Array(readFileSync(abs))) : null);
		}
		return texts.get(key);
	};
	const insert = db.prepare(`INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)`);
	let missing = 0;
	db.transaction(() => {
		db.exec(`DELETE FROM chunks_fts`);
		for (const c of chunks) {
			let text = c.text;
			if (c.start !== null && c.end !== null && c.file_path) {
				const file = fileText(c.tree, c.file_path);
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
 * A link's front matter is now indexed too, as a chunk of its own (see FIELDS_ORD in ingest.ts).
 * Links indexed before that get the chunk, with no vector: the re-embedding at startup (see
 * startReembedding in sync.ts) gives it one, so no page is fetched again.
 */
export function indexLinkFields() {
	if (getMeta('link_fields_v1')) return;
	const rows = db
		.prepare(
			`SELECT id, file_path, tree FROM items i WHERE kind = 'link' AND file_path IS NOT NULL AND removed_at IS NULL
			 AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.item_id = i.id AND c.ord = ?)`
		)
		.all(FIELDS_ORD) as { id: number; file_path: string; tree: Tree | null }[];
	const chunk = db.prepare(`INSERT INTO chunks (item_id, ord, text, start, end, page) VALUES (?, ?, ?, NULL, NULL, NULL)`);
	const keywords = db.prepare(`INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)`);
	let n = 0;
	db.transaction(() => {
		for (const r of rows) {
			const abs = locateFileSync(r);
			const fields = abs ? parseLinkFile(readFileSync(abs, 'utf8'))?.fields.trim() : '';
			if (!fields) continue;
			keywords.run(chunk.run(r.id, FIELDS_ORD, fields).lastInsertRowid, fields);
			n++;
		}
		setMeta('link_fields_v1', '1');
	})();
	if (n) console.log(`[migrate] front matter of ${n} link${n === 1 ? '' : 's'} added to the index (embedded shortly)`);
}

/**
 * Markdown front matter now names items (`title`), gives them a cover, and shapes their excerpt.
 * Files indexed before that aren't re-indexed while unchanged, so apply it to them once (again
 * for v2: covers may now be URLs; v3: links are left out of excerpts; v4: tags).
 */
export function applyFrontMatter() {
	if (getMeta('frontmatter_v4')) return;
	const rows = db
		.prepare(`SELECT id, file_path, tree FROM items WHERE kind = 'markdown' AND file_path IS NOT NULL AND removed_at IS NULL`)
		.all() as { id: number; file_path: string; tree: Tree | null }[];
	const set = db.prepare(`UPDATE items SET title = ?, cover = ?, preview = coalesce(?, preview) WHERE id = ?`);
	let n = 0;
	for (const r of rows) {
		const abs = locateFileSync(r);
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

// ---- data/files becomes data/managed and data/unmanaged ----

/** Paths of the symlinks under `root`, not looking inside them. */
function symlinksIn(root: string): string[] {
	const out: string[] = [];
	const visit = (dir: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, e.name);
			if (e.isSymbolicLink()) out.push(relative(root, abs).split(sep).join('/'));
			else if (e.isDirectory()) visit(abs);
		}
	};
	visit(root);
	return out;
}

/** Remove `dir` and the folders above it (up to `root`) while they're empty. */
function pruneEmpty(dir: string, root: string) {
	while (dir !== root && dir.startsWith(root + sep)) {
		const names = readdirSync(dir).filter((n) => n !== '.DS_Store');
		if (names.length) return;
		rmSync(dir, { recursive: true }); // empty but for .DS_Store
		dir = dirname(dir);
	}
}

/**
 * Everything used to be in data/files, files of the library's own and symlinks into other
 * repositories alike, and links had no files. Now (once):
 *
 * - data/files becomes data/managed;
 * - each symlink in it moves to the same path in data/unmanaged (with the folders it was in), and
 *   its items, link-check times and failure notes go along;
 * - each link becomes a .link file in data/managed, at its folder's path, keeping its item.
 *
 * Runs at startup before anything watches the files.
 */
export async function splitTrees() {
	const root = resolve(config.dataDir);
	const old = join(root, 'files');
	if (existsSync(old)) {
		if (existsSync(paths.managed)) console.warn('[migrate] both data/files and data/managed exist; data/files is left alone');
		else {
			renameSync(old, paths.managed);
			console.log('[migrate] data/files is now data/managed');
		}
	}
	mkdirSync(paths.managed, { recursive: true });
	mkdirSync(paths.unmanaged, { recursive: true });
	if (getMeta('trees_v1')) return;

	db.exec(`UPDATE items SET tree = 'managed' WHERE file_path IS NOT NULL AND tree IS NULL`);
	const moved: string[] = [];
	const toUnmanaged = db.prepare(
		`UPDATE items SET tree = 'unmanaged' WHERE tree = 'managed' AND (file_path = ? OR substr(file_path, 1, ?) = ?)`
	);
	for (const rel of symlinksIn(paths.managed)) {
		const from = within(paths.managed, rel);
		const to = within(paths.unmanaged, rel);
		if (lstatSync(to, { throwIfNoEntry: false })) {
			console.warn(`[migrate] data/managed/${rel} not moved: data/unmanaged/${rel} already exists`);
			continue;
		}
		mkdirSync(dirname(to), { recursive: true });
		renameSync(from, to);
		toUnmanaged.run(rel, rel.length + 1, `${rel}/`);
		moved.push(rel);
		pruneEmpty(dirname(from), paths.managed);
		console.log(`[migrate] moved the symlink data/managed/${rel} to data/unmanaged/${rel}`);
	}
	const underMoved = (rel: string) => moved.some((l) => rel === l || rel.startsWith(`${l}/`));

	// When each linked folder was last looked inside.
	for (const { key, value } of db.prepare(`SELECT key, value FROM meta WHERE key LIKE 'link_checked:%'`).all() as {
		key: string;
		value: string;
	}[]) {
		const rel = key.slice('link_checked:'.length);
		if (rel.startsWith('managed:') || rel.startsWith('unmanaged:')) continue;
		db.prepare(`DELETE FROM meta WHERE key = ?`).run(key);
		setMeta(`link_checked:${underMoved(rel) ? 'unmanaged' : 'managed'}:${rel}`, value);
	}

	// Failure notes: data/failures/<path>.error becomes data/failures/<tree>/<path>.error.
	const notes = readdirSync(paths.failures, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile() && e.name.endsWith('.error'))
		.map((e) => relative(paths.failures, join(e.parentPath, e.name)).split(sep).join('/'))
		.filter((n) => !n.startsWith('managed/') && !n.startsWith('unmanaged/'));
	for (const note of notes) {
		const tree = underMoved(note.slice(0, -'.error'.length)) ? 'unmanaged' : 'managed';
		const to = within(paths.failures, `${tree}/${note}`);
		mkdirSync(dirname(to), { recursive: true });
		renameSync(within(paths.failures, note), to);
		pruneEmpty(dirname(within(paths.failures, note)), paths.failures);
	}

	// Folders left empty in data/failures.
	for (const e of readdirSync(paths.failures, { withFileTypes: true }))
		if (e.isDirectory() && e.name !== 'managed' && e.name !== 'unmanaged') {
			const dir = join(paths.failures, e.name);
			if (!readdirSync(dir, { recursive: true, withFileTypes: true }).some((f) => f.isFile() && f.name !== '.DS_Store'))
				rmSync(dir, { recursive: true });
		}

	await writeLinkFiles();
	setMeta('trees_v1', new Date().toISOString());
}

/**
 * Each link (that isn't removed) gets a .link file in data/managed, in the folder it's shown in,
 * and becomes that file's item: same id, so its places on spaces stay. Its page is fetched once
 * more, only to find its icon for the cover; the text indexed before is kept.
 */
async function writeLinkFiles() {
	const links = db
		.prepare(`SELECT id, title, source, folder FROM items WHERE kind = 'link' AND file_path IS NULL AND removed_at IS NULL AND source LIKE 'http%'`)
		.all() as { id: number; title: string; source: string; folder: string | null }[];
	for (const link of links) {
		const folder = link.folder ?? '';
		const fetched = await fetchUrl(link.source);
		const page = 'why' in fetched ? null : fetched;
		const html = page && /html/i.test(page.type) ? new TextDecoder().decode(page.bytes) : '';
		const cover = page && html ? pageIcon(html, page.finalUrl) : null;
		const base = linkFileName(link.source);
		let name = base;
		for (let n = 2; existsSync(within(paths.managed, folder ? `${folder}/${name}` : name)); n++)
			name = base.replace(/\.link$/, ` ${n}.link`);
		const rel = folder ? `${folder}/${name}` : name;
		const abs = within(paths.managed, rel);
		const text = linkFileText(link.source, { title: link.title !== link.source ? link.title : undefined, cover });
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, text);
		const st = statSync(abs);
		db.prepare(
			`UPDATE items SET file_path = ?, tree = 'managed', folder = NULL, cover = ?, sha256 = ?, file_size = ?, file_mtime = ?
			 WHERE id = ?`
		).run(rel, cover, sha256(new TextEncoder().encode(text)), st.size, st.mtimeMs, link.id);
		console.log(`[migrate] link ${link.id} is now data/managed/${rel}${cover ? '' : ' (no icon found for a cover)'}`);
	}
}

// ---- Spaces become items ----

/**
 * Spaces were rows with a name and a table of tags. Now each is named, tagged and described by a
 * .space file (its item). This writes a file for each space that has none, in data/managed/spaces,
 * moves its tags onto the item (as tags added in the app, not into the file), and drops the old
 * name column and space_tags table. Done once: it runs only while spaces still has a name column.
 */
export function spacesAsItems() {
	const columns = new Set((db.prepare(`PRAGMA table_info(spaces)`).all() as { name: string }[]).map((c) => c.name));
	if (!columns.has('name')) return;
	const spaces = db.prepare(`SELECT id, name FROM spaces WHERE item_id IS NULL ORDER BY id`).all() as { id: number; name: string }[];
	const tagsOf = db.prepare(`SELECT tag FROM space_tags WHERE space_id = ?`).pluck();
	db.transaction(() => {
		for (const s of spaces) {
			const slug = freeSlug(slugify(s.name));
			const rel = `spaces/${slug}.space`;
			const abs = within(paths.managed, rel);
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, `---\ntitle: ${JSON.stringify(s.name)}\nspace: ${slug}\n---\n`, { flag: 'wx' });
			const itemId = Number(
				db
					.prepare(`INSERT INTO items (kind, title, file_path, tree, content, preview) VALUES ('space', ?, ?, 'managed', '', '')`)
					.run(s.name, rel).lastInsertRowid
			);
			setItemTags(itemId, tagsOf.all(s.id) as string[], false);
			db.prepare(`UPDATE spaces SET item_id = ?, slug = ? WHERE id = ?`).run(itemId, slug, s.id);
		}
		db.exec(`DROP TABLE IF EXISTS space_tags; ALTER TABLE spaces DROP COLUMN name;`);
	})();
	console.log(`[migrate] ${spaces.length} space${spaces.length === 1 ? '' : 's'} given .space files in data/managed/spaces`);
}
