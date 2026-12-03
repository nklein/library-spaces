import { error, fail, redirect } from '@sveltejs/kit';
import { allFolders, cleanFolder, folderOf, folderPathOf } from '#lib/browse.ts';
import { allItemTags, db, getItem, itemTags, listShownItems, setItemFolder, setItemTags, softRemoveItem } from '#lib/server/db.ts';
import { listSpaces } from '#lib/server/spaces.ts';
import { cleanTags } from '#lib/tags.ts';
import { indexFile, ingestLink, readItemFile } from '#lib/server/ingest.ts';
import { locateFile } from '#lib/server/paths.ts';
import { highlight, renderItem } from '#lib/server/render.ts';
import { excludeExactPath } from '#lib/server/rules.ts';
import type { FileStatus } from '#lib/types.ts';
import type { Actions, PageServerLoad } from './$types';

/**
 * Why a page can't be shown in a frame here, or null if it can (or we can't tell: the frame then
 * shows whatever the browser makes of it). Many sites forbid framing with X-Frame-Options or a
 * frame-ancestors policy, and the browser would show an empty frame or an error page.
 */
async function framingRefused(url: string): Promise<string | null> {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'follow' });
		void res.body?.cancel();
		const refused = "the site doesn't allow its pages to be shown inside other sites";
		if (/deny|sameorigin/i.test(res.headers.get('x-frame-options') ?? '')) return refused;
		const ancestors = (res.headers.get('content-security-policy') ?? '')
			.split(';')
			.map((d) => d.trim().split(/\s+/))
			.find((d) => d[0]?.toLowerCase() === 'frame-ancestors');
		if (ancestors && !ancestors.slice(1).includes('*')) return refused;
		return null;
	} catch {
		return null;
	}
}

/**
 * The page is /item/<id>/, with a slash, so relative URLs in it resolve below the item: an image
 * a Markdown file refers to as images/a.jpg is fetched from /item/<id>/images/a.jpg, which serves
 * the file beside the item's (see [...path]/+server.ts). /item/<id> redirects here.
 */
export const trailingSlash = 'always';

export const load: PageServerLoad = async ({ params, url }) => {
	const item = getItem(Number(params.id));
	if (!item) error(404, 'Not found');
	// A folder item (a folder card on a space) opens the folder.
	if (item.kind === 'folder') redirect(303, `/?view=grid&dir=${encodeURIComponent(folderPathOf(item))}`);
	let file: { status: FileStatus; location: string } | null = null;
	let svgSource: string | null = null;
	if (item.file_path) {
		const found = await locateFile(item.file_path);
		const read = found ? await readItemFile(item.file_path, item.sha256) : null;
		file = {
			status: read ? (read.current ? 'current' : 'changed') : 'missing',
			location: found?.display ?? `data/files/${item.file_path}`
		};
		// Text files are shown as they are now; images keep their indexed description, PDFs their
		// extracted text.
		if (item.kind !== 'image' && item.kind !== 'pdf') item.content = read?.text ?? '';
		// SVGs can be shown as an image or as their (highlighted) source.
		else if (item.file_path.toLowerCase().endsWith('.svg') && read) svgSource = await highlight(read.text, 'xml');
	}
	// Links and notes can be shown in any folder (their files, if any, stay where they are).
	const movable = !item.file_path || item.file_path.startsWith('notes/');
	// A link's page is shown in a frame, unless the site refuses (checked while the page streams in).
	const page = item.kind === 'link' && !item.file_path && item.source?.startsWith('http') ? item.source : null;
	return {
		item,
		page: page && {
			refused: framingRefused(page),
			// A page from this app itself mustn't run as its own origin in the frame (it could reach
			// out of the sandbox); other sites run as themselves, in their own origin.
			sandbox: `allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox${new URL(page).origin === url.origin ? '' : ' allow-same-origin'}`
		},
		rendered: await renderItem(item),
		svgSource,
		fileStatus: file?.status ?? null,
		file,
		movable,
		folders: movable ? allFolders(listShownItems()) : [],
		tags: itemTags(item.id),
		// Offered while typing a tag: those on other items and on spaces.
		tagSuggestions: [...new Set([...allItemTags(), ...listSpaces().flatMap((s) => s.tags)])].sort((a, b) =>
			a.localeCompare(b, undefined, { sensitivity: 'base' })
		)
	};
};

export const actions: Actions = {
	/** The tags added by hand (those from the file's front matter stay as the file has them). */
	tags: async ({ params, request }) => {
		const item = getItem(Number(params.id));
		if (!item) return fail(404, { error: 'Not found.' });
		try {
			setItemTags(item.id, cleanTags((await request.formData()).getAll('tag')), false);
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : String(e) });
		}
	},
	/** Show a link or note in another folder; blank puts it back in its default place. */
	folder: async ({ params, request }) => {
		const item = getItem(Number(params.id));
		if (!item) return fail(404, { error: 'Not found.' });
		if (item.file_path && !item.file_path.startsWith('notes/'))
			return fail(400, { error: 'Files appear where they are in data/files.' });
		setItemFolder(item.id, cleanFolder(String((await request.formData()).get('folder') ?? '')) || null);
	},
	/** Name a link (or anything added from a URL) something other than its page's title. */
	rename: async ({ params, request }) => {
		const item = getItem(Number(params.id));
		if (!item?.source?.startsWith('http')) return fail(400, { error: 'Only links can be renamed.' });
		const title = String((await request.formData()).get('title') ?? '').trim();
		db.prepare(`UPDATE items SET title = ? WHERE id = ?`).run(title || item.source, item.id);
	},
	/**
	 * Fetch a link's page again and re-index it into the same item. Its name is kept (unless it
	 * was never fetched and is still just the URL). An indexed link whose page can't be fetched now
	 * keeps its text.
	 */
	refetch: async ({ params }) => {
		const item = getItem(Number(params.id));
		if (item?.kind !== 'link' || item.file_path || !item.source) return fail(400, { error: 'Nothing to fetch again.' });
		try {
			await ingestLink(item.source, {
				title: item.title !== item.source ? item.title : undefined,
				replaceId: item.id,
				keep: !item.unindexed
			});
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : String(e) });
		}
	},
	reindex: async ({ params }) => {
		const item = getItem(Number(params.id));
		if (!item?.file_path) return fail(400, { error: 'This item has no file.' });
		const found = await locateFile(item.file_path);
		if (!found) return fail(404, { error: `data/files/${item.file_path} is missing.` });
		try {
			await indexFile(item.file_path, found.abs);
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : String(e) });
		}
	},
	/**
	 * Removes the item from the library: out of the index and hidden, but kept (with its places on
	 * spaces and its folder) so it can be restored from the Rules page. Its file in data/files is
	 * left alone; an exact-path exclude rule keeps re-applying the rules from bringing it back.
	 */
	delete: async ({ params }) => {
		const item = getItem(Number(params.id));
		if (item) {
			// Mark it removed first: adding the rule re-applies the rules, which would otherwise
			// delete it outright as newly excluded.
			softRemoveItem(item.id);
			if (item.file_path)
				await excludeExactPath(item.file_path, `Removed from library ${new Date().toISOString().slice(0, 10)}`);
		}
		// The page normally goes back to where you came from instead (see +page.svelte); this is
		// for when there's nowhere to go back to: the Grid view of the item's folder.
		const dir = item ? folderOf(item) : '';
		redirect(303, `/?view=grid${dir ? `&dir=${encodeURIComponent(dir)}` : ''}`);
	}
};
