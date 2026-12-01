import { error, fail, redirect } from '@sveltejs/kit';
import { allFolders, cleanFolder, folderOf } from '#lib/browse.ts';
import { deleteItem, getItem, listShownItems, setItemFolder } from '#lib/server/db.ts';
import { indexFile, readItemFile } from '#lib/server/ingest.ts';
import { locateFile } from '#lib/server/paths.ts';
import { renderItem } from '#lib/server/render.ts';
import { excludeExactPath } from '#lib/server/rules.ts';
import type { FileStatus } from '#lib/types.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
	const item = getItem(Number(params.id));
	if (!item) error(404, 'Not found');
	let file: { status: FileStatus; location: string; inInbox: boolean } | null = null;
	if (item.file_path) {
		const found = await locateFile(item.file_path);
		const read = found ? await readItemFile(item.file_path, item.sha256) : null;
		file = {
			status: read ? (read.current ? 'current' : 'changed') : 'missing',
			location: found?.display ?? `data/files/${item.file_path}`,
			inInbox: !!found?.inInbox
		};
		// Text files are shown as they are now; images keep their indexed description.
		if (item.kind !== 'image') item.content = read?.text ?? '';
	}
	// Links and notes can be shown in any folder (their files, if any, stay where they are).
	const movable = !item.file_path || item.file_path.startsWith('notes/');
	return {
		item,
		rendered: await renderItem(item),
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
	 * Removes the item from the index only; its file in data/files is left alone. For files, an
	 * exact-path exclude rule is added so re-applying the rules doesn't bring it back.
	 */
	delete: async ({ params }) => {
		const item = getItem(Number(params.id));
		if (item?.file_path) {
			await excludeExactPath(item.file_path, `Removed from library ${new Date().toISOString().slice(0, 10)}`);
		}
		deleteItem(Number(params.id));
		// The page normally goes back to where you came from instead (see +page.svelte); this is
		// for when there's nowhere to go back to: the Grid view of the item's folder.
		const dir = item ? folderOf(item) : '';
		redirect(303, `/?view=grid${dir ? `&dir=${encodeURIComponent(dir)}` : ''}`);
	}
};
