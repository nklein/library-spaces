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

/**
 * The folder a folder item stands for: its name inside the folder it appears in. (Folder items
 * let a folder exist while empty and go on spaces; see ItemKind.)
 */
export const folderPathOf = (item: Pick<Item, 'folder' | 'title'>) =>
	item.folder ? `${item.folder}/${item.title}` : item.title;

/** A folder path as typed, tidied: no leading/trailing or doubled slashes, no "." or "..". */
export function cleanFolder(path: string): string {
	return path
		.split('/')
		.map((p) => p.trim())
		.filter((p) => p && p !== '.' && p !== '..')
		.join('/');
}

/** Every folder that has something in it, including the folders above those, sorted. */
export function allFolders(items: Pick<Item, 'kind' | 'folder' | 'file_path' | 'title'>[]): string[] {
	const out = new Set<string>();
	for (const item of items) {
		const parts = (item.kind === 'folder' ? folderPathOf(item) : folderOf(item)).split('/').filter(Boolean);
		for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join('/'));
	}
	return [...out].sort((a, b) => a.localeCompare(b));
}

/** Names in order: ignoring case and accents, numbers by value ("Part 2" before "Part 10"). */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const compareNames = (a: string, b: string) => collator.compare(a, b);

/** A title as it's sorted: without a leading article, so "The Complete Stories" goes under C. */
export const sortTitle = (title: string) => title.trim().replace(/^(the|an?)\s+(?=\S)/i, '');

/** Items by title, A–Z: how the library lists them everywhere. */
export function byTitle<T extends Pick<Item, 'id' | 'title'>>(items: T[]): T[] {
	const key = new Map(items.map((i) => [i, sortTitle(i.title)]));
	return [...items].sort((a, b) => compareNames(key.get(a)!, key.get(b)!) || compareNames(a.title, b.title) || a.id - b.id);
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
		if (item.kind === 'folder') {
			// It makes its folder show (even empty) but isn't listed or counted as an item.
			const path = folderPathOf(item);
			if (path !== dir && path.startsWith(prefix)) {
				const name = path.slice(prefix.length).split('/')[0];
				if (!folders.has(name)) folders.set(name, { name, dir: prefix + name, count: 0 });
			}
			continue;
		}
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
		folders: [...folders.values()].sort((a, b) => compareNames(a.name, b.name)),
		items: byTitle(here)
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

/** Whether an item's cover is a URL elsewhere rather than a file beside the item's. */
export const coverIsUrl = (cover: string) => /^https?:\/\//i.test(cover);

/** Where to load an item's cover from; `thumb` asks for a small copy of a file beside the item. */
export function coverSrc(item: Pick<Item, 'id' | 'cover'>, thumb: boolean): string {
	const cover = item.cover ?? '';
	if (coverIsUrl(cover)) return cover;
	return `/item/${item.id}/${cover.split('/').map(encodeURIComponent).join('/')}${thumb ? '?thumb' : ''}`;
}
