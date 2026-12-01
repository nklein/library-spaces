import { browse, folderOf, inside, type Folder } from '#lib/browse.ts';
import { countKinds, listShownItems } from '#lib/server/db.ts';
import {
	defaultSpace,
	getSpace,
	lastLibraryPage,
	listSpaces,
	rememberLibraryPage,
	spaceArrows,
	spaceCards
} from '#lib/server/spaces.ts';
import { KINDS, type ItemKind, type SpaceData } from '#lib/types.ts';
import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

const VIEWS = ['spaces', 'grid', 'list', 'kinds'] as const;
type View = (typeof VIEWS)[number];

export const load: PageServerLoad = ({ url }) => {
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
		const id = url.searchParams.get('space');
		const space = id ? getSpace(Number(id)) : defaultSpace();
		if (!space) error(404, 'No such space');
		rememberLibraryPage(`space=${space.id}`, space.id);
		// Every space comes along, so the navigator can blend between them without loading.
		const spaces: SpaceData[] = listSpaces().map((s) => ({
			space: s,
			cards: spaceCards(s.id),
			arrows: spaceArrows(s.id)
		}));
		return {
			view,
			fullBleed: true, // the layout lets the canvas fill the window below the header
			space,
			spaces,
			items: shown,
			counts
		};
	}

	rememberLibraryPage(url.searchParams.toString());
	const k = url.searchParams.get('kind');
	const kind = (KINDS as readonly string[]).includes(k ?? '') ? (k as ItemKind) : undefined;
	const dir = (url.searchParams.get('dir') ?? '').replace(/^\/+|\/+$/g, '');
	const flat = url.searchParams.get('flat') === '1';
	const all = kind ? shown.filter((i) => i.kind === kind) : shown;
	if (flat) {
		// Everything at or below the current folder, newest first, without folder cards.
		const items = all.filter((i) => inside(folderOf(i), dir));
		return { view, kind, dir, flat, folders: [] as Folder[], items, counts };
	}
	const { folders, items } = browse(all, dir);
	return { view, kind, dir, flat, folders, items, counts };
};
