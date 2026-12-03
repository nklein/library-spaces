import { error, fail, redirect } from '@sveltejs/kit';
import { allFolders, cleanFolder, folderOf, folderPathOf } from '#lib/browse.ts';
import { db, getItem, listShownItems, setItemFolder, softRemoveItem } from '#lib/server/db.ts';
import { indexFile, ingestLink, readItemFile } from '#lib/server/ingest.ts';
import { locateFile } from '#lib/server/paths.ts';
import { highlight, renderItem } from '#lib/server/render.ts';
import { excludeExactPath } from '#lib/server/rules.ts';
import type { FileStatus } from '#lib/types.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
	const item = getItem(Number(params.id));
	if (!item) error(404, 'Not found');
	// A folder item (a folder card on a space) opens the folder.
	if (item.kind === 'folder') redirect(303, `/?view=grid&dir=${encodeURIComponent(folderPathOf(item))}`);
	let file: { status: FileStatus; location: string; inInbox: boolean } | null = null;
	let svgSource: string | null = null;
	if (item.file_path) {
		const found = await locateFile(item.file_path);
		const read = found ? await readItemFile(item.file_path, item.sha256) : null;
		file = {
			status: read ? (read.current ? 'current' : 'changed') : 'missing',
			location: found?.display ?? `data/files/${item.file_path}`,
			inInbox: !!found?.inInbox
		};
		// Text files are shown as they are now; images keep their indexed description, PDFs their
		// extracted text.
		if (item.kind !== 'image' && item.kind !== 'pdf') item.content = read?.text ?? '';
		// SVGs can be shown as an image or as their (highlighted) source.
		else if (item.file_path.toLowerCase().endsWith('.svg') && read) svgSource = await highlight(read.text, 'xml');
	}
	// Links and notes can be shown in any folder (their files, if any, stay where they are).
	const movable = !item.file_path || item.file_path.startsWith('notes/');
	return {
		item,
		rendered: await renderItem(item),
		svgSource,
		fileStatus: file?.status ?? null,
		file,
		movable,
		folders: movable ? allFolders(listShownItems()) : []
	};
};

export const actions: Actions = {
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
	/** Try a link that couldn't be fetched again (say the password protection is gone). */
	refetch: async ({ params }) => {
		const item = getItem(Number(params.id));
		if (!item?.unindexed || !item.source) return fail(400, { error: 'Nothing to fetch again.' });
		try {
			await ingestLink(item.source, { title: item.title !== item.source ? item.title : undefined, replaceId: item.id });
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
