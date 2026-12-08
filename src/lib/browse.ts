import { cleanTags, hasAllTags, tagOptions } from '#lib/tags.ts';
import { KINDS, type Item, type ItemKind } from '#lib/types.ts';

/** Folder browsing over item paths; used on the server (library views) and in the browser (spaces). */

export interface Folder {
	name: string;
	dir: string;
	count: number;
}

/**
 * The folder an item appears in: the one its file is in, or, for an item with no file (a folder
 * item), the one recorded for it. '' is the top level.
 */
export const folderOf = (item: Pick<Item, 'folder' | 'file_path'>) =>
	item.file_path ? item.file_path.split('/').slice(0, -1).join('/') : (item.folder ?? '');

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

/**
 * The subfolders of `dir` (with item counts, including nested items) and the items directly in
 * it. `dirs` are folders on disk (see diskFolders): those below `dir` show too, even empty.
 */
export function browse(items: Item[], dir: string, dirs: string[] = []): { folders: Folder[]; items: Item[] } {
	const prefix = dir ? `${dir}/` : '';
	const folders = new Map<string, Folder>();
	for (const path of dirs) {
		if (path === dir || !path.startsWith(prefix)) continue;
		const name = path.slice(prefix.length).split('/')[0];
		if (!folders.has(name)) folders.set(name, { name, dir: prefix + name, count: 0 });
	}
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

/**
 * Where to load an item's cover from; `thumb` asks for a small copy of a file. A cover from the
 * top of the tree ("/books/cover-art/a.jpg") is asked for with `?root`.
 */
export function coverSrc(item: Pick<Item, 'id' | 'cover'>, thumb: boolean): string {
	const cover = item.cover ?? '';
	if (coverIsUrl(cover)) return cover;
	const fromTop = cover.startsWith('/');
	const path = (fromTop ? cover.slice(1) : cover).split('/').map(encodeURIComponent).join('/');
	const query = [fromTop && 'root', thumb && 'thumb'].filter(Boolean).join('&');
	return `/item/${item.id}/${path}${query ? `?${query}` : ''}`;
}

// ---- Places in the library ----

/** The library's views of its folders (the fourth view, Spaces, shows one space instead). */
export const LIBRARY_VIEWS = ['grid', 'list', 'kinds'] as const;
export type LibraryView = (typeof LIBRARY_VIEWS)[number];

/**
 * Where you are in the library, whichever view shows it: the folder, the Folders switch, the
 * tag filter, and the type filter. Grid, List, By type, and a space's 📁 panel all share it.
 */
export interface Place {
	dir: string;
	flat: boolean;
	tags: string[];
	kind: ItemKind | null;
}

export const TOP: Place = { dir: '', flat: false, tags: [], kind: null };

const isView = (v: unknown): v is LibraryView => (LIBRARY_VIEWS as readonly unknown[]).includes(v);

/** A place and view from a library page's query string (`view=grid&dir=books&tag=a`). */
export function placeFromQuery(params: URLSearchParams): { view: LibraryView; place: Place } {
	const v = params.get('view');
	const k = params.get('kind');
	return {
		view: isView(v) ? v : 'grid',
		place: {
			dir: cleanFolder(params.get('dir') ?? ''),
			flat: params.get('flat') === '1',
			tags: cleanTags(params.getAll('tag')),
			kind: (KINDS as readonly string[]).includes(k ?? '') ? (k as ItemKind) : null
		}
	};
}

/** The query string for a view at a place: `view=grid&dir=books&tag=a`. */
export function placeQuery(view: LibraryView, place: Place): string {
	const p = new URLSearchParams({ view });
	if (place.kind) p.set('kind', place.kind);
	if (place.dir) p.set('dir', place.dir);
	if (place.flat) p.set('flat', '1');
	for (const t of place.tags) p.append('tag', t);
	return p.toString();
}

/**
 * What a search is limited to: a folder (with everything below it), tags it must have, a type.
 * The library views' place without the Folders switch: a search always looks below the folder.
 */
export interface Scope {
	dir: string;
	tags: string[];
	kind: ItemKind | null;
}

/** A search's scope from its query string, which uses the views' names (`dir`, `tag`, `kind`). */
export function scopeFromQuery(params: URLSearchParams): Scope {
	const { dir, tags, kind } = placeFromQuery(params).place;
	return { dir, tags, kind };
}

/** The query string for a scope (empty for the whole library). */
export function scopeQuery(scope: Scope): string {
	const p = new URLSearchParams();
	if (scope.dir) p.set('dir', scope.dir);
	for (const t of scope.tags) p.append('tag', t);
	if (scope.kind) p.set('kind', scope.kind);
	return p.toString();
}

export const isScoped = (s: Scope) => !!(s.dir || s.tags.length || s.kind);

/** A place and view as stored (JSON), tidied; the top of the library in Grid if it won't do. */
export function parsePlace(json: string | null | undefined): { view: LibraryView; place: Place } {
	try {
		const v = JSON.parse(json ?? 'null') as { view?: unknown; place?: Partial<Place> } | null;
		const p = v?.place ?? {};
		return {
			view: isView(v?.view) ? v.view : 'grid',
			place: {
				dir: cleanFolder(typeof p.dir === 'string' ? p.dir : ''),
				flat: p.flat === true,
				tags: Array.isArray(p.tags) ? cleanTags(p.tags) : [],
				kind: (KINDS as readonly unknown[]).includes(p.kind) ? (p.kind as ItemKind) : null
			}
		};
	} catch {
		return { view: 'grid', place: { ...TOP } };
	}
}

/** How many items of each type (folder items aren't counted: they stand for folders). */
export function countKinds(items: Item[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const i of items) if (i.kind !== 'folder') counts[i.kind] = (counts[i.kind] ?? 0) + 1;
	return counts;
}

/**
 * What a view of the library shows at a place: the subfolders that lead on down and the items
 * listed, with the tags that would narrow it. `dirs` are folders on disk (empty ones show too).
 */
export function libraryView(
	items: Item[],
	dirs: string[],
	place: Place
): { folders: Folder[]; items: Item[]; tagOptions: { tag: string; count: number }[] } {
	const { dir, flat, tags, kind } = place;
	const all = kind ? items.filter((i) => i.kind === kind) : items;
	// Everything at or below the folder, by title, without folder items.
	const below = byTitle(all.filter((i) => i.kind !== 'folder' && inside(folderOf(i), dir)));
	// Folders on disk show even when empty, but not when showing one type: only folders with it.
	const { folders, items: here } = browse(all, dir, kind ? [] : dirs);
	if (tags.length) {
		// Filtering by tag looks below the folder too, as without Folders: matches are usually
		// spread over subfolders. The subfolders still all show, so the folder looks the same,
		// but each counts only its matches (0 for none).
		const matching = below.filter((i) => hasAllTags(i.tags, tags));
		const counts = new Map(browse(matching, dir).folders.map((f) => [f.name, f.count]));
		return {
			folders: folders.map((f) => ({ ...f, count: counts.get(f.name) ?? 0 })),
			items: matching,
			tagOptions: tagOptions(matching, tags)
		};
	}
	// Without Folders, everything below is listed, and the folder's subfolders still lead on down.
	return { folders, items: flat ? below : here, tagOptions: tagOptions(below, []) };
}
