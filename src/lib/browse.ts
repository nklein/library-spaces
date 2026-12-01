import type { Item } from '#lib/types.ts';

/** Folder browsing over item paths; used on the server (library views) and in the browser (spaces). */

export interface Folder {
	name: string;
	dir: string;
	count: number;
}

/** Folder of an item ('' for top level, or for items with no file such as links). */
export const folderOf = (item: Item) => item.file_path?.split('/').slice(0, -1).join('/') ?? '';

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
