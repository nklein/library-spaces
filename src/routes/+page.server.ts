import { browse, byTitle, folderOf, inside } from '#lib/browse.ts';
import { countKinds, listShownItems } from '#lib/server/db.ts';
import {
	createSpace,
	defaultSpace,
	findSpace,
	lastLibraryPage,
	listSpaces,
	rememberLibraryPage,
	spaceArrows,
	spaceCards,
	spaceUrl
} from '#lib/server/spaces.ts';
import { KINDS, type ItemKind, type SpaceData } from '#lib/types.ts';
import { error, fail, redirect } from '@sveltejs/kit';
import { cleanFolder } from '#lib/browse.ts';
import { cleanTags, hasAllTags, tagOptions } from '#lib/tags.ts';
import { folderItem, managedSymlinks, removeFolder } from '#lib/server/folders.ts';
import { diskFolders, foldersChanged, saveLink, saveNote, saveUpload, type SyncEvent } from '#lib/server/sync.ts';
import { paths, within } from '#lib/server/paths.ts';
import { mkdir } from 'node:fs/promises';
import { recordRemoveFolder } from '#lib/server/undo.ts';
import { spaceDescription, spaceItem } from '#lib/server/spacefiles.ts';
import { renderMarkdown } from '#lib/server/render.ts';
import type { Actions, PageServerLoad } from './$types';

const VIEWS = ['spaces', 'grid', 'list', 'kinds'] as const;
type View = (typeof VIEWS)[number];

export const load: PageServerLoad = async ({ url }) => {
	// Plain "/" (the Library link) goes back to the Library page you were last on.
	if (!url.search) {
		const last = lastLibraryPage();
		if (last) redirect(303, `/?${last}`);
	}
	const v = url.searchParams.get('view');
	// 'folders' was a separate view before every view browsed by folder.
	const view: View = (VIEWS as readonly string[]).includes(v ?? '') ? (v as View) : 'spaces';
	// Items whose files can't be found right now aren't shown or counted (see listShownItems).
	const shown = listShownItems();
	const counts = countKinds(shown);

	if (view === 'spaces') {
		const param = url.searchParams.get('space');
		const space = param ? findSpace(param) : defaultSpace();
		if (!space) error(404, 'No such space');
		// The address names the space by its slug: `?view=spaces` (the space last viewed) and old
		// addresses by number go there.
		if (param !== space.slug) redirect(303, spaceUrl(space.slug));
		rememberLibraryPage(`space=${encodeURIComponent(space.slug)}`, space.id);
		// Every space comes along, so the navigator can blend between them without loading.
		const spaces: SpaceData[] = await Promise.all(
			listSpaces().map(async (s) => {
				const item = spaceItem(s.id);
				return {
					space: { ...s, description: item ? await renderMarkdown(spaceDescription(item)) : '' },
					cards: spaceCards(s.id),
					arrows: spaceArrows(s.id)
				};
			})
		);
		return {
			view,
			fullBleed: true, // the layout lets the canvas fill the window below the header
			space,
			spaces,
			items: shown,
			dirs: await diskFolders(),
			counts
		};
	}

	rememberLibraryPage(url.searchParams.toString());
	const k = url.searchParams.get('kind');
	const kind = (KINDS as readonly string[]).includes(k ?? '') ? (k as ItemKind) : undefined;
	const dir = (url.searchParams.get('dir') ?? '').replace(/^\/+|\/+$/g, '');
	const flat = url.searchParams.get('flat') === '1';
	const tags = cleanTags(url.searchParams.getAll('tag'));
	// Symlinks in data/managed to warn about: in the Grid, those in this folder; in the List and
	// By type, everything below it too.
	const strayLinks = managedSymlinks().filter((l) => {
		const parent = l.split('/').slice(0, -1).join('/');
		return view === 'grid' ? parent === dir : inside(parent, dir);
	});
	const all = kind ? shown.filter((i) => i.kind === kind) : shown;
	// Everything at or below the current folder, by title, without folder cards.
	const below = byTitle(all.filter((i) => i.kind !== 'folder' && inside(folderOf(i), dir)));
	if (tags.length) {
		// Filtering by tag looks below the folder too, as without Folders: matches are usually
		// spread over subfolders. The breadcrumbs widen it.
		// Subfolders with matches lead on down, counting only those.
		const items = below.filter((i) => hasAllTags(i.tags, tags));
		const { folders } = browse(items, dir);
		return { view, kind, dir, flat, tags, tagOptions: tagOptions(items, tags), folders, items, counts, strayLinks };
	}
	const options = tagOptions(below, []);
	// Folders on disk show even when empty, but not when showing one type: only folders with it.
	const { folders, items } = browse(all, dir, kind ? [] : await diskFolders());
	// Without Folders, everything below is listed, and this folder's subfolders still lead on down.
	if (flat) return { view, kind, dir, flat, tags, tagOptions: options, folders, items: below, counts, strayLinks };
	return { view, kind, dir, flat, tags, tagOptions: options, folders, items, counts, strayLinks };
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What a save that went through the index says when it didn't make an item. */
const notIndexed = (r: SyncEvent) =>
	`Saved as data/${r.path} but not indexed: ${r.status}${r.message ? ` (${r.message})` : ''}.`;

export const actions: Actions = {
	/** "+ Add here → Upload files…": files saved in this folder of data/managed and indexed, as if put there by hand. */
	upload: async ({ request }) => {
		const form = await request.formData();
		const dir = cleanFolder(String(form.get('dir') ?? ''));
		const files = form.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
		if (!files.length) return fail(400, { addError: 'Choose at least one file (empty files can’t be indexed).' });
		const problems: string[] = [];
		for (const f of files) {
			try {
				const r = await saveUpload(f, dir);
				if (!['ingested', 'unchanged', 'moved'].includes(r.status)) problems.push(`${f.name}: ${notIndexed(r)}`);
			} catch (e) {
				problems.push(`${f.name}: ${message(e)}`);
			}
		}
		if (problems.length) return fail(500, { addError: problems.join('\n') });
	},
	/** "+ Add here → Note…": a Markdown file in this folder of data/managed. */
	note: async ({ request }) => {
		const form = await request.formData();
		const dir = cleanFolder(String(form.get('dir') ?? ''));
		let r: SyncEvent;
		try {
			r = await saveNote(dir, String(form.get('name') ?? ''), String(form.get('content') ?? ''));
		} catch (e) {
			return fail(500, { addError: message(e) });
		}
		if (!r.itemId) return fail(500, { addError: notIndexed(r) });
	},
	/** "+ Add here → Link…": a .link file in this folder of data/managed, its page fetched and indexed. */
	link: async ({ request }) => {
		const form = await request.formData();
		const dir = cleanFolder(String(form.get('dir') ?? ''));
		const url = String(form.get('url') ?? '').trim();
		if (!/^https?:\/\//i.test(url)) return fail(400, { addError: 'Enter an http(s) URL.' });
		try {
			await saveLink(url, String(form.get('title') ?? '').trim() || undefined, dir);
		} catch (e) {
			return fail(500, { addError: message(e) });
		}
	},
	/** "+ Add here → Space…": a new, empty space, its .space file in this folder of data/managed. Opens it. */
	space: async ({ request }) => {
		const form = await request.formData();
		const name = String(form.get('spaceName') ?? '').trim();
		if (!name) return fail(400, { folderError: 'Give the space a name.' });
		let slug: string;
		try {
			slug = createSpace(name, cleanFolder(String(form.get('dir') ?? ''))).slug;
		} catch (e) {
			return fail(500, { folderError: message(e) });
		}
		redirect(303, spaceUrl(slug));
	},
	/**
	 * A new (empty) folder inside the one being shown: a directory in data/managed (even inside a
	 * folder from data/unmanaged, which is never written to; the two are shown merged).
	 */
	newFolder: async ({ request }) => {
		const form = await request.formData();
		const name = String(form.get('folderName') ?? '').trim();
		if (!name || name.includes('/')) return fail(400, { folderError: 'Give the folder a name without slashes.' });
		const dir = cleanFolder(String(form.get('dir') ?? ''));
		const path = dir ? `${dir}/${name}` : name;
		if (folderItem(path)?.removed_at)
			return fail(400, { folderError: `A folder named "${name}" was removed; restore it on the Controls page.` });
		try {
			await mkdir(within(paths.managed, path), { recursive: true });
		} catch (e) {
			return fail(500, { folderError: `Couldn’t make the folder: ${message(e)}` });
		}
		foldersChanged();
	},
	/**
	 * "Remove from library" for a whole folder; restorable from the Controls page, or with ⌘Z on
	 * the page the tab goes to (its parent folder), which the record brings back here.
	 */
	removeFolder: async ({ request, url }) => {
		const dir = cleanFolder(String((await request.formData()).get('dir') ?? ''));
		if (!dir) return fail(400, { folderError: 'The top level of the library can’t be removed.' });
		if (folderItem(dir)?.removed_at) return fail(400, { folderError: 'That folder was removed already.' });
		const p = new URLSearchParams(url.searchParams);
		p.delete('/removeFolder');
		p.set('dir', dir);
		const undo = recordRemoveFolder(dir, `/?${p}`);
		await removeFolder(dir);
		const parent = dir.split('/').slice(0, -1).join('/');
		if (parent) p.set('dir', parent);
		else p.delete('dir');
		return { removedFolder: dir.split('/').at(-1), undo, to: `/?${p}` };
	}
};
