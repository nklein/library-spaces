import { error, fail, redirect } from '@sveltejs/kit';
import { folderOf, folderPathOf } from '#lib/browse.ts';
import { recordItemSpaces, recordItemTags, recordRemoveItem } from '#lib/server/undo.ts';
import { allItemTags, getItem, itemTags, setItemTags, softRemoveItem } from '#lib/server/db.ts';
import { defaultSpace, itemSpaces, listSpaces, setItemSpaces, spaceLabels, spaceUrl } from '#lib/server/spaces.ts';
import { cleanTags } from '#lib/tags.ts';
import { readItemFile } from '#lib/server/ingest.ts';
import { parseFrontMatter } from '#lib/server/frontmatter.ts';
import { locateFile, shownPath } from '#lib/server/paths.ts';
import { editableText, reindexItem, saveEditedFile } from '#lib/server/sync.ts';
import { highlight, renderItem } from '#lib/server/render.ts';
import { excludeExactPath } from '#lib/server/rules.ts';
import type { FileStatus } from '#lib/types.ts';
import type { Actions, PageServerLoad } from './$types';

/**
 * The Library view, Folders setting and tag filter of a Library page's query string, for the
 * breadcrumbs to go back the same way: the Grid, List or By type (the Grid instead of Spaces),
 * whether Folders was off, and the tags it was filtered by.
 */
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
		if (/^\s*attachment/i.test(res.headers.get('content-disposition') ?? ''))
			return 'the site sends it as a download, not to be shown';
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
	/** Why the file's front matter isn't valid YAML, if it isn't (it's then read line by line). */
	let frontError: string | null = null;
	if (item.file_path) {
		const found = await locateFile(item);
		// A file the library can't read isn't read here either (it may be a video of several GiB).
		const unread = item.kind === 'file';
		const read = found && !unread ? await readItemFile(item, item.sha256) : null;
		file = {
			status: unread ? (found ? 'current' : 'missing') : read ? (read.current ? 'current' : 'changed') : 'missing',
			location: found?.display ?? shownPath(item.tree, item.file_path)
		};
		// Text files are shown as they are now; images keep their indexed description, PDFs their
		// extracted text, links their page's text.
		if (item.kind !== 'image' && item.kind !== 'pdf' && item.kind !== 'link') item.content = read?.text ?? '';
		if (read && (item.kind === 'markdown' || item.kind === 'space' || item.kind === 'link'))
			frontError = parseFrontMatter(read.text)?.error ?? null;
		// SVGs can be shown as an image or as their (highlighted) source.
		else if (item.file_path.toLowerCase().endsWith('.svg') && read) svgSource = await highlight(read.text, 'xml');
	}
	// A link's page is shown in a frame, unless the site refuses (checked while the page streams in).
	// So is a PDF, in the browser's viewer; an image is just shown.
	const page = item.kind === 'link' && item.source?.startsWith('http') ? item.source : null;
	const as: 'pdf' | 'image' | 'page' =
		item.mime === 'application/pdf' ? 'pdf' : item.mime?.startsWith('image/') ? 'image' : 'page';
	return {
		item,
		page: page ? {
			as,
			refused: as === 'image' ? Promise.resolve(null) : framingRefused(page),
			// A page from this app itself mustn't run as its own origin in the frame (it could reach
			// out of the sandbox); other sites run as themselves, in their own origin.
			sandbox: `allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox${new URL(page).origin === url.origin ? '' : ' allow-same-origin'}`
		} : null,
		rendered: await renderItem(item),
		svgSource,
		frontError,
		fileStatus: file?.status ?? null,
		file,
		// The file's text, if it can be edited here (a smallish text file in data/managed).
		editable: item.removed_at ? null : await editableText(item),
		tags: itemTags(item.id),
		// Spaces it's on (with its arrows there), and every space by label for picking.
		onSpaces: itemSpaces(item.id),
		spaces: spaceLabels(),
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
		const form = await request.formData();
		// The tab's last record comes along, so a run of tag changes is undone together.
		const undo = recordItemTags(item.id, form.get('undo'));
		try {
			setItemTags(item.id, cleanTags(form.getAll('tag')), false);
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : String(e) });
		}
		return { undo };
	},
	/** New text for the file (from Edit), saved unless the file changed since editing began. */
	edit: async ({ params, request }) => {
		const item = getItem(Number(params.id));
		if (!item) return fail(404, { error: 'Not found.' });
		const form = await request.formData();
		const text = String(form.get('text') ?? '');
		try {
			await saveEditedFile(item, text, String(form.get('hash') ?? ''));
		} catch (e) {
			return fail(400, { editError: e instanceof Error ? e.message : String(e), text });
		}
	},
	/** The spaces it's on, by label; a label that's no space's makes one. */
	spaces: async ({ params, request }) => {
		const item = getItem(Number(params.id));
		if (!item) return fail(404, { error: 'Not found.' });
		const form = await request.formData();
		let undo: string;
		try {
			// The tab's last record comes along, so a run of changes is undone together.
			undo = recordItemSpaces(item.id, form.get('undo'), () => setItemSpaces(item.id, form.getAll('space').map(String)));
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : String(e) });
		}
		return { undo };
	},
	/**
	 * Fetch a link's page again and re-index its text. An indexed link whose page can't be
	 * fetched now keeps its text.
	 */
	refetch: async ({ params }) => {
		const item = getItem(Number(params.id));
		if (item?.kind !== 'link' || !item.file_path) return fail(400, { error: 'Nothing to fetch again.' });
		try {
			await reindexItem(item, true);
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : String(e) });
		}
	},
	reindex: async ({ params }) => {
		const item = getItem(Number(params.id));
		if (!item?.file_path) return fail(400, { error: 'This item has no file.' });
		try {
			await reindexItem(item);
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : String(e) });
		}
	},
	/**
	 * Removes the item from the library: out of the index and hidden, but kept (with its places on
	 * spaces and its folder) so it can be restored from the Controls page. Its file is
	 * left alone; an exact-path exclude rule keeps re-applying the rules from bringing it back.
	 */
	delete: async ({ params }) => {
		const item = getItem(Number(params.id));
		if (!item) return fail(404, { error: 'Not found.' });
		// Mark it removed first: adding the rule re-applies the rules, which would otherwise
		// delete it outright as newly excluded.
		softRemoveItem(item.id);
		if (item.file_path)
			await excludeExactPath(item.file_path, `Removed from library ${new Date().toISOString().slice(0, 10)}`);
		// The page goes back to where you came from (see +page.svelte), or if there's nowhere to go
		// back to, to `to`: the Grid view of the item's folder. Either way, ⌘Z there brings it back.
		// A space goes to another space instead (where you came from was likely the space itself,
		// gone now): the one last viewed, or the first, or a new, empty Home if it was the last.
		const dir = folderOf(item);
		return {
			removed: true,
			undo: recordRemoveItem(item),
			title: item.title,
			to: item.kind === 'space' ? spaceUrl(defaultSpace().slug) : `/?view=grid${dir ? `&dir=${encodeURIComponent(dir)}` : ''}`,
			space: item.kind === 'space'
		};
	}
};
