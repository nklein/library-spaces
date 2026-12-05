import { readdirSync } from 'node:fs';
import { lstat, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanFolder, folderOf, folderPathOf, inside } from '#lib/browse.ts';
import type { Item } from '#lib/types.ts';
import { db, deleteItem, getItem, softRemoveItem } from './db';
import { restoreRemoved } from './sync';
import { locateFile, ownedFile, paths, shownPath, within } from './paths';
import {
	excludeExactPath,
	excludeFolderPath,
	explain,
	forgetRemovedFolder,
	forgetRemovedPath,
	unexcludeExactPath,
	rules,
	unexcludeFolderPath
} from './rules';
import { dropThumbnails } from './thumbs';

/**
 * Folders of the library. Most folders exist only because items are in them (their files'
 * folders, or links and notes shown there). A folder item (kind 'folder') stands for one
 * explicitly: made when a folder is created empty, put on a space, or removed from the library.
 * These folders are virtual: creating one makes no directory on disk, so only links and notes
 * can be put in it (files appear where they are in their trees).
 */

/** The folder item for `path`, removed or not, if there is one. */
export function folderItem(path: string): Item | undefined {
	const parent = path.split('/').slice(0, -1).join('/');
	const name = path.split('/').at(-1);
	return db
		.prepare(`SELECT * FROM items WHERE kind = 'folder' AND title = ? AND coalesce(folder, '') = ?`)
		.get(name, parent) as Item | undefined;
}

/** The folder item for `path`, made if there isn't one yet. */
export function ensureFolder(path: string): Item {
	path = cleanFolder(path);
	if (!path) throw new Error('Give the folder a name.');
	const found = folderItem(path);
	if (found) return found;
	const parent = path.split('/').slice(0, -1).join('/');
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO items (kind, title, content, preview, tags, folder) VALUES ('folder', ?, '', '', '', ?)`)
		.run(path.split('/').at(-1), parent);
	return getItem(Number(lastInsertRowid))!;
}

/**
 * Items in `path` or below it: shown there, with files on disk there, or (folder items) standing
 * for it or a folder below it.
 */
function itemsIn(path: string, removed: boolean): Item[] {
	const rows = db
		.prepare(`SELECT * FROM items WHERE removed_at IS ${removed ? 'NOT NULL' : 'NULL'}`)
		.all() as Item[];
	return rows.filter((i) =>
		i.kind === 'folder'
			? inside(folderPathOf(i), path)
			: inside(folderOf(i), path) || !!i.file_path?.startsWith(`${path}/`)
	);
}

/** Files of these items not on disk under `path` (a note shown there), which need rules of their own. */
const filesElsewhere = (items: Item[], path: string) =>
	items.flatMap((i) => (i.file_path && !i.file_path.startsWith(`${path}/`) ? [i.file_path] : []));

/**
 * "Remove from library" for a whole folder: everything in it is removed (kept, restorable, like a
 * single item), and one exclude rule covers its files on disk, including any added later. Its
 * folder item records the removal for the Controls page.
 */
export async function removeFolder(path: string): Promise<number> {
	ensureFolder(path);
	const items = itemsIn(path, false);
	// Mark them removed first: adding the rules re-applies them, which would otherwise delete
	// newly excluded items outright.
	for (const i of items) softRemoveItem(i.id);
	const why = `Removed from library ${new Date().toISOString().slice(0, 10)}`;
	await excludeFolderPath(path, why);
	for (const f of filesElsewhere(items, path)) await excludeExactPath(f, why);
	return items.length;
}

/** Removed folders, for the Controls page: each with the removed items in it. */
export function removedFolders(): { folder: Item; path: string; items: Item[] }[] {
	const folders = (db.prepare(`SELECT * FROM items WHERE kind = 'folder' AND removed_at IS NOT NULL`).all() as Item[])
		.map((f) => ({ folder: f, path: folderPathOf(f) }))
		// A folder removed along with one above it is shown as part of that one.
		.filter((f, _, all) => !all.some((o) => o !== f && f.path.startsWith(`${o.path}/`)));
	return folders.map((f) => ({ ...f, items: itemsIn(f.path, true).filter((i) => i.id !== f.folder.id) }));
}

/**
 * Bring a removed item back (Restore on the Controls page, or undoing its removal): drop its
 * exclude rule and index it again. Not if it's been deleted for good or its file has gone: then
 * nothing changes (its rule stays) and the message says why.
 */
export async function restoreItem(id: number): Promise<{ ok: boolean; message?: string }> {
	const item = getItem(id);
	if (!item) return { ok: false, message: 'It was deleted for good.' };
	if (!item.removed_at) return { ok: true };
	if (item.file_path) {
		if (!(await locateFile(item))) return { ok: false, message: `${shownPath(item.tree, item.file_path)} is missing.` };
		await unexcludeExactPath(item.file_path);
		const why = explain(rules(), item.file_path);
		if (!why.included)
			return {
				ok: false,
				message:
					`It's still excluded by the rule on line ${why.rule?.line} (${why.rule?.text})` +
					(why.matched && why.matched !== item.file_path ? `, which matches the folder ${why.matched}` : '') +
					'.'
			};
	}
	return restoreRemoved(id);
}

/**
 * Bring a removed folder back (Restore on the Controls page, or undoing its removal): delete its
 * rules and restore everything removed in it. Not if it's been deleted for good, or its folder
 * is gone from disk: then nothing changes and the message says why. Items whose files have gone
 * stay removed, and the message names them (`ok` with a message: the rest came back).
 */
export async function restoreFolder(path: string): Promise<{ ok: boolean; message?: string }> {
	const folder = folderItem(path);
	if (!folder) return { ok: false, message: 'It was deleted for good.' };
	if (!folder.removed_at) return { ok: true };
	const items = itemsIn(path, true);
	const files = items.filter((i) => i.file_path);
	const missing = new Set<number>();
	for (const i of files) if (!(await locateFile(i))) missing.add(i.id);
	// Every file gone: the folder itself is, unless they were all notes shown here from elsewhere.
	if (files.length && missing.size === files.length) {
		const onDisk = files.find((i) => i.file_path!.startsWith(`${path}/`));
		if (onDisk) return { ok: false, message: `${shownPath(onDisk.tree, path)} is missing.` };
	}
	await unexcludeFolderPath(path);
	for (const f of filesElsewhere(items, path)) await unexcludeExactPath(f);
	const failed: string[] = [];
	for (const i of items) {
		if (missing.has(i.id)) {
			failed.push(`${shownPath(i.tree, i.file_path!)} is missing`);
			continue;
		}
		const r = await restoreRemoved(i.id);
		if (!r.ok) failed.push(`${i.title}: ${r.message}`);
	}
	if (!failed.length) return { ok: true };
	return {
		ok: true,
		message: `${failed.length === 1 ? 'One item' : `${failed.length} items`} couldn’t be put back (${failed.join('; ')}).`
	};
}

/**
 * Whether Delete (rather than Forget) applies to a removed folder: none of it is in
 * data/unmanaged, neither a folder at its path nor a file of its items.
 */
export async function folderOwned(path: string, items: Item[]): Promise<boolean> {
	if (await lstat(within(paths.unmanaged, path)).catch(() => null)) return false;
	return items.every((i) => !i.file_path || ownedFile(i));
}

/**
 * Drop a removed folder for good: its items go. What's in data/managed is deleted: its directory
 * there with everything in it (symlinks in it are removed, not followed), and its items' files
 * elsewhere (notes shown in it). Nothing in data/unmanaged is touched; if any of it was there,
 * its rules stay (marked forgotten) so nothing in it is indexed again, otherwise they go too.
 */
export async function dropFolder(path: string): Promise<{ deleted: boolean }> {
	const items = itemsIn(path, true);
	const deleted = await folderOwned(path, items);
	await rm(within(paths.managed, path), { recursive: true, force: true });
	for (const i of items) {
		const abs = ownedFile(i);
		if (abs) await unlink(abs).catch(() => {});
	}
	const elsewhere = filesElsewhere(items, path);
	if (deleted) {
		await unexcludeFolderPath(path);
		for (const f of elsewhere) await unexcludeExactPath(f);
	} else {
		await forgetRemovedFolder(path);
		for (const f of elsewhere) await forgetRemovedPath(f);
	}
	for (const i of items) {
		deleteItem(i.id);
		await dropThumbnails(i.id);
	}
	return { deleted };
}

/**
 * Symlinks in data/managed, by path. They belong in data/unmanaged: in data/managed, the
 * library deletes what's asked of it, even inside a linked folder (another repository). The
 * library views warn about them.
 */
export function managedSymlinks(): string[] {
	const out: string[] = [];
	const visit = (dir: string, rel: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const sub = rel ? `${rel}/${e.name}` : e.name;
			if (e.isSymbolicLink()) out.push(sub);
			else if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') visit(join(dir, e.name), sub);
		}
	};
	try {
		visit(paths.managed, '');
	} catch {
		// Not there yet (before the first startup).
	}
	return out;
}
