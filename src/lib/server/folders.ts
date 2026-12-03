import { lstat, realpath, rm, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative } from 'node:path';
import { cleanFolder, folderOf, folderPathOf, inside } from '#lib/browse.ts';
import type { Item } from '#lib/types.ts';
import { db, deleteItem, getItem, softRemoveItem } from './db';
import { restoreRemoved } from './inbox';
import { ownedFile, paths, within } from './paths';
import {
	excludeExactPath,
	excludeFolderPath,
	forgetRemovedFolder,
	forgetRemovedPath,
	unexcludeExactPath,
	unexcludeFolderPath
} from './rules';
import { dropThumbnails } from './thumbs';

/**
 * Folders of the library. Most folders exist only because items are in them (their files'
 * folders, or links and notes shown there). A folder item (kind 'folder') stands for one
 * explicitly: made when a folder is created empty, put on a space, or removed from the library.
 * These folders are virtual: creating one makes no directory on disk, so only links and notes
 * can be put in it (files appear where they are in data/files).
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
 * folder item records the removal for the Rules page.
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

/** Removed folders, for the Rules page: each with the removed items in it. */
export function removedFolders(): { folder: Item; path: string; items: Item[] }[] {
	const folders = (db.prepare(`SELECT * FROM items WHERE kind = 'folder' AND removed_at IS NOT NULL`).all() as Item[])
		.map((f) => ({ folder: f, path: folderPathOf(f) }))
		// A folder removed along with one above it is shown as part of that one.
		.filter((f, _, all) => !all.some((o) => o !== f && f.path.startsWith(`${o.path}/`)));
	return folders.map((f) => ({ ...f, items: itemsIn(f.path, true).filter((i) => i.id !== f.folder.id) }));
}

/** Bring a removed folder back: delete its rules and restore everything removed in it. */
export async function restoreFolder(path: string): Promise<{ ok: boolean; message?: string }> {
	const items = itemsIn(path, true);
	await unexcludeFolderPath(path);
	for (const f of filesElsewhere(items, path)) await unexcludeExactPath(f);
	const failed: string[] = [];
	for (const i of items) {
		const r = await restoreRemoved(i.id);
		if (!r.ok) failed.push(`${i.title}: ${r.message}`);
	}
	return failed.length ? { ok: false, message: `Some items couldn't be restored. ${failed.join('; ')}` } : { ok: true };
}

/** The directory `path` in data/files if the library owns it (as for files, see ownedFile). */
async function ownedDir(path: string): Promise<string | null | undefined> {
	const abs = within(paths.files, path);
	const st = await lstat(abs).catch(() => null);
	if (!st) return undefined; // no such directory: the folder is only virtual
	if (!st.isDirectory()) return null;
	const [root, dir] = await Promise.all([realpath(paths.files), realpath(dirname(abs))]).catch(() => []);
	if (!root || !dir) return null;
	const back = relative(root, dir);
	return back.startsWith('..') || isAbsolute(back) ? null : abs;
}

/**
 * Whether Delete (rather than Forget) applies to a removed folder: its directory on disk, if it
 * has one, and every file of its items belong to the library, none in a linked folder.
 */
export async function folderOwned(path: string, items: Item[]): Promise<boolean> {
	if ((await ownedDir(path)) === null) return false;
	for (const i of items) if (i.file_path && !(await ownedFile(i.file_path))) return false;
	return true;
}

/**
 * Drop a removed folder for good. Delete: its items go, its directory in data/files is deleted
 * with everything in it (symlinks in it are removed, not followed), and so are its rules. Forget,
 * when anything is in a linked folder: its items go but no file is touched, and its rules stay
 * (marked forgotten) so nothing in it is indexed again.
 */
export async function dropFolder(path: string): Promise<{ deleted: boolean }> {
	const items = itemsIn(path, true);
	const deleted = await folderOwned(path, items);
	if (deleted) {
		const dir = await ownedDir(path);
		if (dir) await rm(dir, { recursive: true });
		for (const f of filesElsewhere(items, path)) {
			const abs = await ownedFile(f);
			if (abs) await unlink(abs).catch(() => {});
		}
		await unexcludeFolderPath(path);
		for (const f of filesElsewhere(items, path)) await unexcludeExactPath(f);
	} else {
		await forgetRemovedFolder(path);
		for (const f of filesElsewhere(items, path)) await forgetRemovedPath(f);
	}
	for (const i of items) {
		deleteItem(i.id);
		await dropThumbnails(i.id);
	}
	return { deleted };
}
