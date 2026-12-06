import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Item, Tree } from '#lib/types.ts';
import { db, deleteItem, getItemByPath, itemTags, setItemTags } from './db';
import { frontText, parseFrontMatter } from './frontmatter';
import { locateFileSync, paths, within } from './paths';

/**
 * Spaces' files. A space is named, tagged and described by a .space file (its item, kind
 * 'space'): Markdown with front matter, like a note.
 *
 *     ---
 *     title: Shortwave Design
 *     space: shortwave-design
 *     tags: shortwave
 *     cover: /some/image.jpeg
 *     ---
 *     What the space is for, shown in its details panel.
 *
 * Its cards, arrows and view stay in the database (the spaces table and the rest). `space:` is the
 * space's slug: when the file moves (and changes, so its hash doesn't find it), the slug finds its
 * space again. The app writes it into files in data/managed that have none; it never writes into
 * data/unmanaged, where a file's space is found by its path alone.
 */

export const SPACE_EXT = '.space';
export const isSpaceFile = (rel: string) => rel.toLowerCase().endsWith(SPACE_EXT);

/** "Shortwave Design" → "shortwave-design". */
export function slugify(text: string): string {
	return (
		text
			.normalize('NFKD')
			.replace(/[̀-ͯ]/g, '')
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 60)
			.replace(/-+$/, '') || 'space'
	);
}

const slugOwner = db.prepare(`SELECT id FROM spaces WHERE slug = ?`).pluck();

/** `base`, or `base-2` etc. if a space has it already. */
export function freeSlug(base: string): string {
	for (let n = 1; ; n++) {
		const slug = n === 1 ? base : `${base}-${n}`;
		if (slugOwner.get(slug) === undefined) return slug;
	}
}

/** A value as YAML front matter writes it: quoted if plain text would read differently. */
const yamlValue = (v: string) => (/^[^\s"'[{>|&*!%@`#-][^:#]*$/.test(v) && v === v.trim() ? v : JSON.stringify(v));

/**
 * `text` with its front matter's `key` set to `value`: the line replaced, or added at the end of
 * the front matter (made if there's none). Only for single-line values such as the title and slug.
 */
export function setFrontField(text: string, key: string, value: string): string {
	const line = `${key}: ${yamlValue(value)}`;
	const m = text.match(/^(﻿?---[ \t]*\r?\n)([\s\S]*?\r?\n)?((?:---|\.\.\.)[ \t]*(?:\r?\n|$))/);
	if (!m) return `---\n${line}\n---\n${text}`;
	const body = m[2] ?? '';
	const at = new RegExp(`^${key}[ \\t]*:.*$`, 'm');
	const front = at.test(body) ? body.replace(at, line) : `${body}${line}\n`;
	return m[1] + front + m[3] + text.slice(m[0].length);
}

/** A new space's file. */
const newSpaceText = (title: string, slug: string) => `---\ntitle: ${yamlValue(title)}\nspace: ${slug}\n---\n`;

/**
 * Write a new .space file in `folder` of data/managed (made if need be), named after its slug,
 * with "-2" etc. if that's taken. Returns its path in the tree.
 */
function writeNewSpaceFile(folder: string, slug: string, text: string): string {
	const dir = folder ? within(paths.managed, folder) : paths.managed;
	mkdirSync(dir, { recursive: true });
	for (let n = 1; ; n++) {
		const name = `${n === 1 ? slug : `${slug}-${n}`}${SPACE_EXT}`;
		const rel = folder ? `${folder}/${name}` : name;
		try {
			writeFileSync(within(paths.managed, rel), text, { flag: 'wx' }); // never over an existing file
			return rel;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
		}
	}
}

/**
 * A new space: its file in `folder` of data/managed, its item (indexed when the watcher sees the
 * file) and an empty canvas. In data/managed even when `folder` is one from data/unmanaged: the
 * two are shown merged. Returns the space's id.
 */
export function createSpace(name: string, folder: string, from?: { text: string; spaceId: number }): number {
	return db.transaction(() => {
		const slug = freeSlug(slugify(name));
		const text = from ? setFrontField(setFrontField(from.text, 'title', name), 'space', slug) : newSpaceText(name, slug);
		const rel = writeNewSpaceFile(folder, slug, text);
		const itemId = Number(
			db
				.prepare(`INSERT INTO items (kind, title, file_path, tree, content, preview) VALUES ('space', ?, ?, 'managed', '', '')`)
				.run(name, rel).lastInsertRowid
		);
		const view = from
			? (db.prepare(`SELECT scale, center_x, center_y FROM spaces WHERE id = ?`).get(from.spaceId) as
					| { scale: number; center_x: number; center_y: number }
					| undefined)
			: undefined;
		return Number(
			db
				.prepare(`INSERT INTO spaces (item_id, slug, scale, center_x, center_y) VALUES (?, ?, ?, ?, ?)`)
				.run(itemId, slug, view?.scale ?? 1, view?.center_x ?? 0, view?.center_y ?? 0).lastInsertRowid
		);
	})();
}

/** A space and its item, if both are there. */
export function spaceItem(spaceId: number): Item | undefined {
	return db
		.prepare(`SELECT i.* FROM spaces s JOIN items i ON i.id = s.item_id WHERE s.id = ?`)
		.get(spaceId) as Item | undefined;
}

/** A space's file's text, if it can be found. */
function spaceText(item: Item): string | null {
	const abs = locateFileSync(item);
	return abs ? readFileSync(abs, 'utf8') : null;
}

/**
 * A copy of a space, its file beside the original's (in data/managed, at the same folder, if the
 * original's is in data/unmanaged), with the same front matter and description, the same cards,
 * arrows and view, and the tags added in the app. Returns the copy's id.
 */
export function duplicateSpace(spaceId: number, name: string): number {
	const item = spaceItem(spaceId);
	if (!item) throw new Error('No such space.');
	const text = spaceText(item) ?? newSpaceText(item.title, '');
	return db.transaction(() => {
		const copy = createSpace(name, dirname(item.file_path!) === '.' ? '' : dirname(item.file_path!), { text, spaceId });
		const copyItem = spaceItem(copy)!;
		setItemTags(copyItem.id, itemTags(item.id).filter((t) => !t.fromFile).map((t) => t.tag), false);
		db.prepare(
			`INSERT INTO space_cards (space_id, item_id, x, y, z) SELECT ?, item_id, x, y, z FROM space_cards WHERE space_id = ?`
		).run(copy, spaceId);
		db.prepare(
			`INSERT INTO space_arrows (space_id, from_item, to_item, style, bend_x, bend_y)
			 SELECT ?, from_item, to_item, style, bend_x, bend_y FROM space_arrows WHERE space_id = ?`
		).run(copy, spaceId);
		return copy;
	})();
}

/** Rename a space: its title in its file and on its item. Its file keeps its name. */
export function renameSpace(spaceId: number, name: string) {
	const item = spaceItem(spaceId);
	if (!item) throw new Error('No such space.');
	if (item.tree === 'unmanaged') throw new Error('Its file is in data/unmanaged, which the library never writes to: rename it there.');
	const text = spaceText(item);
	if (text === null) throw new Error('Its file can’t be found.');
	writeFileSync(within(paths.managed, item.file_path!), setFrontField(text, 'title', name));
	db.prepare(`UPDATE items SET title = ? WHERE id = ?`).run(name, item.id);
}

/**
 * Undo making a space (it's still empty): its file, item and canvas go. The file only if it's in
 * data/managed, where the space was made.
 */
export function discardSpace(spaceId: number) {
	const item = spaceItem(spaceId);
	db.transaction(() => {
		if (item) deleteItem(item.id);
		db.prepare(`DELETE FROM spaces WHERE id = ?`).run(spaceId);
	})();
	if (item?.tree === 'managed' && item.file_path) rmSync(within(paths.managed, item.file_path), { force: true });
}

/**
 * A space's description: its file's body, without a first heading that just repeats its title
 * (the details panel shows that already). Markdown; '' if there's none.
 */
export function spaceDescription(item: Item): string {
	const text = spaceText(item);
	if (text === null) return '';
	const body = parseFrontMatter(text)?.body ?? text;
	const heading = body.match(/^\s*#\s+(.+?)\s*#*\s*(?:\r?\n|$)/);
	const rest = heading && heading[1].trim().toLowerCase() === item.title.trim().toLowerCase() ? body.slice(heading[0].length) : body;
	return rest.trim();
}

/** The slug in a space file's front matter (tidied, as slugify does), if any. */
function fileSlug(text: string): string | null {
	const raw = frontText(parseFrontMatter(text)?.data.space).trim();
	return raw ? slugify(raw) : null;
}

/**
 * Before a new .space file is indexed: if its slug is a space whose file is gone, the file is that
 * space's, moved (and changed, or its hash would have found it). Its item follows it, keeping its
 * id, cards and tags; the caller then indexes it there. True if it did.
 */
export function adoptMovedSpace(tree: Tree, rel: string, abs: string): boolean {
	const slug = fileSlug(readFileSync(abs, 'utf8'));
	if (!slug) return false;
	const item = db
		.prepare(`SELECT i.* FROM spaces s JOIN items i ON i.id = s.item_id WHERE s.slug = ? AND i.file_path IS NOT NULL`)
		.get(slug) as Item | undefined;
	if (!item || locateFileSync(item)) return false; // its file is still there: this is a copy
	db.prepare(`UPDATE items SET file_path = ?, tree = ? WHERE id = ?`).run(rel, tree, item.id);
	return true;
}

/**
 * After a .space file is indexed: tie its item to its space, making one if it has none.
 *
 * - The item has its space: if the file's slug was changed to one that's free, the space takes
 *   it; to another space's, that space isn't taken: the file gets its own slug back. A file with
 *   no slug gets its space's.
 * - It has none (a new file): the space its slug names, if that space has no item (its file was
 *   excluded and deleted); otherwise a new, empty space, with the file's slug if it's free, or a
 *   new one written into the file (a copied file doesn't take the original's space).
 *
 * Slugs are only written into files in data/managed. Returns the space's id, if any.
 */
export function syncSpaceFile(tree: Tree, rel: string, abs: string): number | null {
	const item = getItemByPath(tree, rel);
	if (!item || item.removed_at) return null;
	const text = readFileSync(abs, 'utf8');
	const slug = fileSlug(text);
	const write = (s: string) => {
		if (tree === 'managed') writeFileSync(abs, setFrontField(text, 'space', s));
	};
	const own = db.prepare(`SELECT id, slug FROM spaces WHERE item_id = ?`).get(item.id) as { id: number; slug: string | null } | undefined;
	if (own) {
		if (slug === own.slug && slug) return own.id;
		if (!slug) {
			const s = own.slug ?? freeSlug(slugify(item.title));
			if (!own.slug) db.prepare(`UPDATE spaces SET slug = ? WHERE id = ?`).run(s, own.id);
			write(s);
		} else if (slugOwner.get(slug) === undefined) {
			db.prepare(`UPDATE spaces SET slug = ? WHERE id = ?`).run(slug, own.id);
		} else if (own.slug) {
			write(own.slug); // another space's slug: not taken from it
		}
		return own.id;
	}
	const named = slug
		? (db.prepare(`SELECT id, item_id FROM spaces WHERE slug = ?`).get(slug) as { id: number; item_id: number | null } | undefined)
		: undefined;
	const orphan = named && (named.item_id === null || !db.prepare(`SELECT 1 FROM items WHERE id = ?`).get(named.item_id));
	if (named && orphan) {
		db.prepare(`UPDATE spaces SET item_id = ? WHERE id = ?`).run(item.id, named.id);
		return named.id;
	}
	const s = slug && !named ? slug : freeSlug(slugify(slug || item.title));
	const id = Number(db.prepare(`INSERT INTO spaces (item_id, slug) VALUES (?, ?)`).run(item.id, s).lastInsertRowid);
	if (s !== slug) write(s);
	return id;
}
