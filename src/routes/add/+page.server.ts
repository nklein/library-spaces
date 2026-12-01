import { fail, redirect } from '@sveltejs/kit';
import { extname } from 'node:path';
import { ingestLink } from '#lib/server/ingest.ts';
import { inboxStatus, ingestNote, ingestUpload, type InboxEvent } from '#lib/server/inbox.ts';
import type { Actions, PageServerLoad } from './$types';

function message(e: unknown) {
	return e instanceof Error ? e.message : String(e);
}

export const load: PageServerLoad = () => ({ inbox: inboxStatus() });

export const actions: Actions = {
	/** Uploads go through data/inbox, so they follow exactly the same rules as dropped files. */
	files: async ({ request }) => {
		const form = await request.formData();
		const files = form.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
		if (!files.length) return fail(400, { form: 'files', error: 'Choose at least one file.' });

		const results: InboxEvent[] = [];
		for (const f of files) {
			try {
				results.push(await ingestUpload(f));
			} catch (e) {
				results.push({ path: f.name, status: 'failed', message: message(e), at: new Date().toISOString() });
			}
		}
		const ok = results.filter((r) => r.status === 'ingested' || r.status === 'unchanged');
		if (ok.length === results.length) redirect(303, ok.length === 1 ? `/item/${ok[0].itemId}` : '/');
		return { form: 'files', results };
	},

	link: async ({ request }) => {
		const url = String((await request.formData()).get('url') ?? '').trim();
		if (!/^https?:\/\//i.test(url)) return fail(400, { form: 'link', error: 'Enter an http(s) URL.' });
		let id: number;
		try {
			id = await ingestLink(url);
		} catch (e) {
			return fail(500, { form: 'link', error: message(e) });
		}
		redirect(303, `/item/${id}`);
	},

	/** Pasted text is saved as a file under data/files/notes/ and indexed like any other file. */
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
		let result: InboxEvent;
		try {
			result = await ingestNote(name, content);
		} catch (e) {
			return fail(500, { form: 'text', error: message(e) });
		}
		if (result.itemId) redirect(303, `/item/${result.itemId}`);
		return fail(500, {
			form: 'text',
			error: `Saved as data/files/${result.path} but not indexed: ${result.status}${result.message ? ` (${result.message})` : ''}.`
		});
	}
};
