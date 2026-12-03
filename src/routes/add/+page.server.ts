import { fail, redirect } from '@sveltejs/kit';
import { extname } from 'node:path';
import { allFolders, cleanFolder } from '#lib/browse.ts';
import { listShownItems, setItemFolder } from '#lib/server/db.ts';
import { saveLink, saveNote, saveUpload, syncStatus, type SyncEvent } from '#lib/server/sync.ts';
import type { Actions, PageServerLoad } from './$types';

function message(e: unknown) {
	return e instanceof Error ? e.message : String(e);
}

export const load: PageServerLoad = ({ url }) => ({
	files: syncStatus(),
	/** Folders to suggest for links and notes. */
	folders: allFolders(listShownItems()),
	/** Arriving from a folder's "+ Link here" / "+ Note here" fills in that folder. */
	folder: cleanFolder(url.searchParams.get('folder') ?? '')
});

/** The virtual folder typed on a form; blank means the default place. */
function folderField(form: FormData): string | null {
	return cleanFolder(String(form.get('folder') ?? '')) || null;
}

export const actions: Actions = {
	/** Uploads are saved in data/managed and indexed like anything put there by hand. */
	files: async ({ request }) => {
		const form = await request.formData();
		const files = form.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
		if (!files.length) return fail(400, { form: 'files', error: 'Choose at least one file.' });

		const results: SyncEvent[] = [];
		for (const f of files) {
			try {
				results.push(await saveUpload(f));
			} catch (e) {
				results.push({ path: f.name, status: 'failed', message: message(e), at: new Date().toISOString() });
			}
		}
		const ok = results.filter((r) => r.status === 'ingested' || r.status === 'unchanged' || r.status === 'moved');
		if (ok.length === results.length) redirect(303, ok.length === 1 ? `/item/${ok[0].itemId}/` : '/');
		return { form: 'files', results };
	},

	/** A link is written as a .link file in the folder (in data/managed) and indexed. */
	link: async ({ request }) => {
		const form = await request.formData();
		const url = String(form.get('url') ?? '').trim();
		if (!/^https?:\/\//i.test(url)) return fail(400, { form: 'link', error: 'Enter an http(s) URL.' });
		const title = String(form.get('title') ?? '').trim() || undefined;
		let id: number;
		try {
			id = await saveLink(url, title, folderField(form) ?? '');
		} catch (e) {
			return fail(500, { form: 'link', error: message(e) });
		}
		redirect(303, `/item/${id}/`);
	},

	/** Pasted text is saved as a file under data/managed/notes/ and indexed like any other file. */
	text: async ({ request }) => {
		const form = await request.formData();
		let name = String(form.get('name') ?? '').trim() || 'note';
		const content = String(form.get('content') ?? '');
		const type = String(form.get('type') ?? '.txt');
		if (!content.trim()) return fail(400, { form: 'text', error: 'Write something first.' });
		if (!extname(name)) {
			if (type === 'code')
				return fail(400, { form: 'text', error: 'Give code a file name with its extension, e.g. snippet.py.' });
			name += ['.txt', '.md', '.tex'].includes(type) ? type : '.txt';
		}
		let result: SyncEvent;
		try {
			result = await saveNote(name, content);
		} catch (e) {
			return fail(500, { form: 'text', error: message(e) });
		}
		if (result.itemId) {
			setItemFolder(result.itemId, folderField(form));
			redirect(303, `/item/${result.itemId}/`);
		}
		return fail(500, {
			form: 'text',
			error: `Saved as data/${result.path} but not indexed: ${result.status}${result.message ? ` (${result.message})` : ''}.`
		});
	}
};
