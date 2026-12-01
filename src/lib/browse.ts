import type { Item } from '#lib/types.ts';

/** Folder browsing over item paths; used on the server (library views) and in the browser (spaces). */

export interface Folder {
	name: string;
	dir: string;
	count: number;
}

/**
 * The folder an item appears in: its virtual folder if it has one (links, notes), otherwise the
 * folder its file is in. '' is the top level.
 */
export const folderOf = (item: Pick<Item, 'folder' | 'file_path'>) =>
	item.folder ?? item.file_path?.split('/').slice(0, -1).join('/') ?? '';

/** A folder path as typed, tidied: no leading/trailing or doubled slashes, no "." or "..". */
export function cleanFolder(path: string): string {
	return path
		.split('/')
		.map((p) => p.trim())
		.filter((p) => p && p !== '.' && p !== '..')
		.join('/');
}

/** Every folder that has something in it, including the folders above those, sorted. */
export function allFolders(items: Pick<Item, 'folder' | 'file_path'>[]): string[] {
	const out = new Set<string>();
	for (const item of items) {
		const parts = folderOf(item).split('/').filter(Boolean);
		for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join('/'));
	}
	return [...out].sort((a, b) => a.localeCompare(b));
}

/** True if `folder` is `dir` or below it. */
export const inside = (folder: string, dir: string) =>
	!dir || folder === dir || folder.startsWith(`${dir}/`);

/** The subfolders of `dir` (with item counts, including nested items) and the items directly in it. */
export function browse(items: Item[], dir: string): { folders: Folder[]; items: Item[] } {
	const prefix = dir ? `${dir}/` : '';
	const folders = new Map<string, Folder>();
	const here: Item[] = [];
	for (const item of items) {
		const folder = folderOf(item);
		if (folder === dir) here.push(item);
		else if (folder.startsWith(prefix)) {
			// prefix is '' at the top level, so every folder qualifies there.
			const name = folder.slice(prefix.length).split('/')[0];
			const f = folders.get(name) ?? { name, dir: prefix + name, count: 0 };
			f.count++;
			folders.set(name, f);
		}
	}
	return {
		folders: [...folders.values()].sort((a, b) => a.name.localeCompare(b.name)),
		items: here.sort((a, b) => a.title.localeCompare(b.title))
	};
}

/** In a flat listing under `dir`, an item's folder relative to it ('' if directly in it). */
export function subfolderOf(item: Item, dir: string): string {
	const f = folderOf(item);
	return dir && f.startsWith(dir) ? f.slice(dir.length + 1) : f;
}

/** Breadcrumbs for a folder path: [{name: 'a', dir: 'a'}, {name: 'b', dir: 'a/b'}]. */
export const crumbsFor = (dir: string) =>
	dir ? dir.split('/').map((name, i, all) => ({ name, dir: all.slice(0, i + 1).join('/') })) : [];
