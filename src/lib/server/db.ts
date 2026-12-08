import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config';
import { locateFileSync, paths } from './paths';
import type { Item, ItemKind, Tree } from '#lib/types.ts';

// data/managed and data/unmanaged are made at startup, after data/files moves (see splitTrees).
mkdirSync(paths.failures, { recursive: true });

export const db = new Database(join(config.dataDir, 'library.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
sqliteVec.load(db);

db.exec(`
	CREATE TABLE IF NOT EXISTS items (
		id         INTEGER PRIMARY KEY,
		kind       TEXT NOT NULL,
		title      TEXT NOT NULL,
		source     TEXT,          -- original URL, if any
		mime       TEXT,
		file_path  TEXT,          -- path relative to its tree (see the tree column)
		content    TEXT NOT NULL, -- text that has no file: link pages, image descriptions ('' for text files)
		tags       TEXT NOT NULL DEFAULT '', -- unused: item tags are in item_tags
		created_at TEXT NOT NULL DEFAULT (datetime('now'))
	);
	-- Tags on items: added on the item page, or (from_file) read from a Markdown file's front
	-- matter, which re-indexing the file replaces.
	CREATE TABLE IF NOT EXISTS item_tags (
		item_id   INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		tag       TEXT NOT NULL COLLATE NOCASE,
		from_file INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (item_id, tag)
	);
	CREATE TABLE IF NOT EXISTS chunks (
		id      INTEGER PRIMARY KEY,
		item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		ord     INTEGER NOT NULL,
		text    TEXT NOT NULL      -- '' when the chunk is a range of its item's file (see start/end)
	);
	CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

	-- Spaces: infinite canvases of cards. The view is the world point at the canvas center + scale.
	-- Each is named, tagged and described by its item, a .space file (kind 'space'); its slug is
	-- the id in that file's front matter, which finds the space again when the file moves.
	CREATE TABLE IF NOT EXISTS spaces (
		id         INTEGER PRIMARY KEY,
		item_id    INTEGER REFERENCES items(id) ON DELETE SET NULL,
		slug       TEXT,
		scale      REAL NOT NULL DEFAULT 1,
		center_x   REAL NOT NULL DEFAULT 0,
		center_y   REAL NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL DEFAULT (datetime('now'))
	);
	-- An item can be on many spaces, at a different place on each.
	CREATE TABLE IF NOT EXISTS space_cards (
		space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
		item_id  INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		x        REAL NOT NULL,
		y        REAL NOT NULL,
		PRIMARY KEY (space_id, item_id)
	);
	-- Arrows join two cards on the same space and go when either card leaves it.
	CREATE TABLE IF NOT EXISTS space_arrows (
		id        INTEGER PRIMARY KEY,
		space_id  INTEGER NOT NULL,
		from_item INTEGER NOT NULL,
		to_item   INTEGER NOT NULL,
		style     TEXT NOT NULL,
		bend_x    REAL,
		bend_y    REAL,
		FOREIGN KEY (space_id, from_item) REFERENCES space_cards(space_id, item_id) ON DELETE CASCADE,
		FOREIGN KEY (space_id, to_item) REFERENCES space_cards(space_id, item_id) ON DELETE CASCADE
	);
	-- Descriptions of cover images (front matter "cover"), by where the image is: an http(s) URL,
	-- or "<tree>:<path>". Kept apart from items so re-indexing a file doesn't describe its cover
	-- again, and items sharing a cover share one. "error" says why one couldn't be described.
	-- Guessed tags turned down on an item (see guesses.ts), so they aren't offered again.
	CREATE TABLE IF NOT EXISTS tag_dismissals (
		item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
		tag     TEXT NOT NULL COLLATE NOCASE,
		PRIMARY KEY (item_id, tag)
	);
	CREATE TABLE IF NOT EXISTS cover_descriptions (
		ref          TEXT PRIMARY KEY,
		text         TEXT,
		error        TEXT,
		described_at TEXT NOT NULL DEFAULT (datetime('now'))
	);
`);

// Columns added after the first release; add them to existing databases.
const itemColumns = new Set(
	(db.prepare(`PRAGMA table_info(items)`).all() as { name: string }[]).map((c) => c.name)
);
if (!itemColumns.has('sha256')) db.exec(`ALTER TABLE items ADD COLUMN sha256 TEXT`); // of the indexed bytes
if (!itemColumns.has('indexed_at')) db.exec(`ALTER TABLE items ADD COLUMN indexed_at TEXT`);
// The first ~400 characters of the indexed text, for cards and lists.
if (!itemColumns.has('preview')) db.exec(`ALTER TABLE items ADD COLUMN preview TEXT`);
// Where a fileless item appears (see Item.folder in types.ts).
if (!itemColumns.has('folder')) db.exec(`ALTER TABLE items ADD COLUMN folder TEXT`);
// Removed from the library (see Item.removed_at in types.ts).
if (!itemColumns.has('removed_at')) db.exec(`ALTER TABLE items ADD COLUMN removed_at TEXT`);
// Why a link isn't indexed (see Item.unindexed in types.ts).
if (!itemColumns.has('unindexed')) db.exec(`ALTER TABLE items ADD COLUMN unindexed TEXT`);
// Why the file's last indexing failed, and whether trying again could help (see types.ts).
if (!itemColumns.has('index_error')) db.exec(`ALTER TABLE items ADD COLUMN index_error TEXT`);
if (!itemColumns.has('index_retry')) db.exec(`ALTER TABLE items ADD COLUMN index_retry INTEGER`);
// The size and modification time (ms) of the file as indexed: a file that still matches both is
// taken as unchanged without reading it (see syncFile in sync.ts).
if (!itemColumns.has('file_size')) db.exec(`ALTER TABLE items ADD COLUMN file_size INTEGER`);
if (!itemColumns.has('file_mtime')) db.exec(`ALTER TABLE items ADD COLUMN file_mtime REAL`);
// A Markdown file's cover image (see Item.cover in types.ts).
if (!itemColumns.has('cover')) db.exec(`ALTER TABLE items ADD COLUMN cover TEXT`);
// Which tree its file is in: data/managed or data/unmanaged (see paths.ts).
if (!itemColumns.has('tree')) db.exec(`ALTER TABLE items ADD COLUMN tree TEXT`);
const chunkColumns = new Set(
	(db.prepare(`PRAGMA table_info(chunks)`).all() as { name: string }[]).map((c) => c.name)
);
// For text files, a chunk is the character range [start, end) of the file as decoded when indexed.
if (!chunkColumns.has('start')) db.exec(`ALTER TABLE chunks ADD COLUMN start INTEGER`);
if (!chunkColumns.has('end')) db.exec(`ALTER TABLE chunks ADD COLUMN end INTEGER`);
// PDFs: the page a chunk starts on. Its text keeps the form feeds that end pages, so the pages
// of anything inside it can be counted from there.
if (!chunkColumns.has('page')) db.exec(`ALTER TABLE chunks ADD COLUMN page INTEGER`);
const cardColumns = new Set(
	(db.prepare(`PRAGMA table_info(space_cards)`).all() as { name: string }[]).map((c) => c.name)
);
// Stacking order on the space: higher is drawn on top.
if (!cardColumns.has('z')) db.exec(`ALTER TABLE space_cards ADD COLUMN z INTEGER NOT NULL DEFAULT 0`);
// Spaces became items (see spacesAsItems in migrate.ts, which drops the old name and space_tags).
const spaceColumns = new Set(
	(db.prepare(`PRAGMA table_info(spaces)`).all() as { name: string }[]).map((c) => c.name)
);
if (!spaceColumns.has('item_id')) db.exec(`ALTER TABLE spaces ADD COLUMN item_id INTEGER REFERENCES items(id) ON DELETE SET NULL`);
if (!spaceColumns.has('slug')) db.exec(`ALTER TABLE spaces ADD COLUMN slug TEXT`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS spaces_slug ON spaces(slug) WHERE slug IS NOT NULL`);
// Keyword index over chunk text, for exact terms (names, identifiers) that embeddings miss.
// Trigram tokens match any substring of 3+ characters, case-insensitively. It is contentless: only
// the index is stored, not the text (that stays in the files). Rows share ids with chunks.
db.exec(`
	CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
		text, content = '', contentless_delete = 1, tokenize = 'trigram'
	);
	CREATE TRIGGER IF NOT EXISTS chunks_fts_delete AFTER DELETE ON chunks BEGIN
		DELETE FROM chunks_fts WHERE rowid = old.id;
	END;
`);

// A file's tree and path identify its item: dropping a file at the same place again re-indexes
// that item. The same path in both trees is two items.
db.exec(`
	DROP INDEX IF EXISTS items_file_path;
	CREATE UNIQUE INDEX IF NOT EXISTS items_tree_path ON items(coalesce(tree, 'managed'), file_path) WHERE file_path IS NOT NULL;
`);

export function getItemByPath(tree: Tree, filePath: string): Item | undefined {
	return db.prepare(`SELECT * FROM items WHERE coalesce(tree, 'managed') = ? AND file_path = ?`).get(tree, filePath) as
		| Item
		| undefined;
}

export function getMeta(key: string): string | undefined {
	const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined;
	return row?.value;
}

export function setMeta(key: string, value: string) {
	db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`).run(key, value);
}

export function deleteMeta(key: string) {
	db.prepare(`DELETE FROM meta WHERE key = ?`).run(key);
}

/** Ollama treats `embeddinggemma` and `embeddinggemma:latest` as the same model. */
export function normalizeModel(name: string): string {
	const last = name.split('/').pop() ?? name;
	return last.includes(':') ? name : `${name}:latest`;
}

// The startup check (embedmodel.ts) stops a changed EMBED_MODEL before anything is embedded, so
// these only guard against a change it didn't see.
const reindexHint = () =>
	'Set EMBED_MODEL back, or restart the server: it explains how to change embedding models.';

/**
 * Vectors from different embedding models are not comparable, even when they have the same
 * dimension, so refuse to mix them. Call before embedding anything for storage or search.
 */
export function checkEmbedModel() {
	const stored = getMeta('embed_model');
	if (stored && stored !== normalizeModel(config.embed.model))
		throw new Error(
			`This library was indexed with embedding model "${stored}", but EMBED_MODEL is ` +
				`"${config.embed.model}". ${reindexHint()}`
		);
}

/** vec0 tables need a fixed dimension, so the vector table is created on first embed. */
export function ensureVectorTable(dims: number) {
	checkEmbedModel();
	const storedDims = getMeta('embed_dims');
	if (storedDims) {
		if (Number(storedDims) !== dims)
			throw new Error(
				`Index was built with ${storedDims}-dim embeddings but "${config.embed.model}" returned ${dims}: ` +
					'the model behind that name has changed. Use a model that returns the old size, or another name ' +
					'for this one, and restart the server: it explains how to change embedding models.'
			);
		// Libraries indexed before the model name was recorded: adopt the current model.
		if (!getMeta('embed_model')) setMeta('embed_model', normalizeModel(config.embed.model));
		return;
	}
	const create = db.transaction(() => {
		db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
			chunk_id INTEGER PRIMARY KEY, embedding float[${dims}] distance_metric=cosine)`);
		setMeta('embed_dims', String(dims));
		setMeta('embed_model', normalizeModel(config.embed.model));
	});
	create();
}

export function hasVectorTable() {
	return !!db.prepare(`SELECT 1 FROM meta WHERE key = 'embed_dims'`).get();
}

export function listItems(kind?: ItemKind): Item[] {
	// `content` here is only the preview; getItem has the stored text, if any.
	const sql = `SELECT id, kind, title, source, mime, file_path, tree, folder, cover,
		coalesce(preview, substr(content, 1, 400)) AS content, created_at,
		(SELECT s.id FROM spaces s WHERE s.item_id = items.id) AS space_id,
		(SELECT s.slug FROM spaces s WHERE s.item_id = items.id) AS space_slug
		FROM items WHERE removed_at IS NULL ${kind ? 'AND kind = ?' : ''} ORDER BY created_at DESC, id DESC`;
	const items = (kind ? db.prepare(sql).all(kind) : db.prepare(sql).all()) as Item[];
	const tags = new Map<number, string[]>();
	for (const r of db.prepare(`SELECT item_id, tag FROM item_tags ORDER BY tag`).all() as { item_id: number; tag: string }[])
		(tags.get(r.item_id) ?? tags.set(r.item_id, []).get(r.item_id)!).push(r.tag);
	for (const i of items) i.tags = tags.get(i.id) ?? [];
	return items;
}

/** An item's tags, those from its file's front matter marked. */
export function itemTags(id: number): { tag: string; fromFile: boolean }[] {
	return (
		db.prepare(`SELECT tag, from_file FROM item_tags WHERE item_id = ? ORDER BY from_file DESC, tag`).all(id) as {
			tag: string;
			from_file: number;
		}[]
	).map((r) => ({ tag: r.tag, fromFile: !!r.from_file }));
}

/**
 * Set an item's tags of one kind: from its file (front matter) or added by hand. A tag added by
 * hand that the file has too is kept as the file's.
 */
export function setItemTags(id: number, tags: string[], fromFile: boolean) {
	db.transaction(() => {
		db.prepare(`DELETE FROM item_tags WHERE item_id = ? AND from_file = ?`).run(id, fromFile ? 1 : 0);
		const add = db.prepare(
			fromFile
				? `INSERT INTO item_tags (item_id, tag, from_file) VALUES (?, ?, 1)
				   ON CONFLICT (item_id, tag) DO UPDATE SET from_file = 1`
				: `INSERT OR IGNORE INTO item_tags (item_id, tag, from_file) VALUES (?, ?, 0)`
		);
		for (const t of tags) add.run(id, t);
	})();
}

/** Every tag used on items, for suggestions. */
export const allItemTags = () =>
	db.prepare(`SELECT DISTINCT tag FROM item_tags ORDER BY tag`).pluck().all() as string[];

/**
 * Items as the library shows them: those whose files can't be found right now (say a linked
 * folder was removed) are left out, but stay in the index and on their spaces, so they come back
 * as they were if the files do.
 */
export function listShownItems(kind?: ItemKind): Item[] {
	return listItems(kind).filter((i) => !i.file_path || locateFileSync(i) !== null);
}

/** Items per kind, among those given. */
export function getItem(id: number): Item | undefined {
	const item = db
		.prepare(
			`SELECT *, (SELECT s.id FROM spaces s WHERE s.item_id = items.id) AS space_id,
			        (SELECT s.slug FROM spaces s WHERE s.item_id = items.id) AS space_slug
			 FROM items WHERE id = ?`
		)
		.get(id) as Item | undefined;
	if (item) item.tags = itemTags(id).map((t) => t.tag);
	return item;
}

export function kindCounts(): Record<string, number> {
	const rows = db.prepare(`SELECT kind, count(*) AS n FROM items GROUP BY kind`).all() as {
		kind: string;
		n: number;
	}[];
	return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
}

/**
 * Remove an item from the library but keep it restorable: its chunks, vectors and keyword entries
 * go (so it's out of search), the item row stays with its folder and its cards and arrows on
 * spaces. Its hash is cleared so re-indexing it later really re-indexes.
 */
export function softRemoveItem(id: number) {
	db.transaction(() => {
		if (hasVectorTable())
			db.prepare(`DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE item_id = ?)`).run(id);
		db.prepare(`DELETE FROM chunks WHERE item_id = ?`).run(id); // a trigger clears chunks_fts
		db.prepare(`UPDATE items SET removed_at = datetime('now'), sha256 = NULL WHERE id = ?`).run(id);
	})();
}

export function listRemovedItems(): Item[] {
	return db
		.prepare(`SELECT * FROM items WHERE removed_at IS NOT NULL ORDER BY removed_at DESC, id DESC`)
		.all() as Item[];
}

export function deleteItem(id: number) {
	const tx = db.transaction(() => {
		if (hasVectorTable())
			db.prepare(
				`DELETE FROM vec_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE item_id = ?)`
			).run(id);
		db.prepare(`DELETE FROM items WHERE id = ?`).run(id);
	});
	tx();
}
